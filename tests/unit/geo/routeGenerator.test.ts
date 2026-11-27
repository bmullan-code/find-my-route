import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearTerrainProbeCache,
  generateRoutes,
  offsetPoint,
  probeSurroundingTerrain,
} from "@/lib/geo/routeGenerator";
import {
  clearElevationCache,
  decodePolyline6,
  resetDemThrottles,
  resetProviderCooldowns,
} from "@/lib/geo/routing";
import { haversineMeters } from "@/lib/parsers/geo";
import { PROFILE_SAMPLE_COUNT } from "@/lib/matching/profile";
import { isWithinDistanceTolerance } from "@/lib/matching/similarity";
import { TargetEventProfile } from "@/lib/types";

function encodePolyline6(coords: Array<{ lat: number; lon: number }>): string {
  let prevLat = 0;
  let prevLon = 0;
  let out = "";

  const encodeValue = (v: number): void => {
    let shifted = v < 0 ? ~(v << 1) : v << 1;
    while (shifted >= 0x20) {
      out += String.fromCharCode((0x20 | (shifted & 0x1f)) + 63);
      shifted >>= 5;
    }
    out += String.fromCharCode(shifted + 63);
  };

  for (const pt of coords) {
    const latE6 = Math.round(pt.lat * 1e6);
    const lonE6 = Math.round(pt.lon * 1e6);
    encodeValue(latE6 - prevLat);
    encodeValue(lonE6 - prevLon);
    prevLat = latE6;
    prevLon = lonE6;
  }

  return out;
}

function makeTargetEvent(distanceMeters = 5000, gainMeters = 60): TargetEventProfile {
  const profile = Array.from({ length: PROFILE_SAMPLE_COUNT }, (_, i) => {
    const normDist = i / (PROFILE_SAMPLE_COUNT - 1);
    return {
      distMeters: normDist * distanceMeters,
      normDist,
      eleMeters: 100 + gainMeters * Math.sin(Math.PI * normDist),
    };
  });

  return {
    id: "target-5k",
    name: "Test 5K Rolling",
    sourceType: "gpx",
    isEstimated: false,
    distanceMeters,
    elevationGainMeters: gainMeters,
    elevationLossMeters: gainMeters,
    netElevationMeters: 0,
    minElevationMeters: 100,
    maxElevationMeters: 100 + gainMeters,
    profile,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("geo/routeGenerator", () => {
  beforeEach(() => {
    clearTerrainProbeCache();
    clearElevationCache();
    resetProviderCooldowns();
    resetDemThrottles();
  });
  it("probes surrounding terrain in 1 single Open-Meteo call (37 pts) and ranks hilly bearings higher for hilly targets", async () => {
    let openMeteoCalls = 0;
    let pointCount = 0;
    const start = { lat: 43.6242, lon: -72.5185 };

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      openMeteoCalls++;
      const parsed = new URL(String(url));
      const lats = parsed.searchParams.get("latitude")?.split(",") ?? [];
      const lons = parsed.searchParams.get("longitude")?.split(",") ?? [];
      pointCount = lats.length;

      // Make East (lon > start.lon + 0.013, i.e., bearings 60/90/120) hilly (+70m), others flat (100m)
      const elevation = lats.map((_, idx) => {
        if (idx === 0) return 100;
        const lon = Number(lons[idx]);
        return lon > start.lon + 0.013 ? 100 + (idx % 3) * 35 : 100;
      });
      return jsonResponse({ elevation });
    });

    const bearings = await probeSurroundingTerrain(
      start,
      makeTargetEvent(5000, 70),
      { fetchFn: fetchMock }
    );

    expect(openMeteoCalls).toBe(1);
    expect(pointCount).toBe(37);
    expect([60, 90, 120]).toContain(bearings[0]);

    // Graceful fallback when Open-Meteo fails
    const failingFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("down"));
    const fallbackBearings = await probeSurroundingTerrain(
      start,
      makeTargetEvent(5000, 70),
      { fetchFn: failingFetch }
    );
    expect(fallbackBearings).toHaveLength(12);
  });

  it("applies adaptive radius correction, deduplicates overlapping routes, and respects routeType & maxResults", async () => {
    const start = { lat: 42.3551, lon: -71.0656, displayName: "Boston Common" };
    const target = makeTargetEvent(5000, 50);

    // Simulate Valhalla returning 1.35x too-long routes initially (outside ±15%)
    // so adaptive radius correction scales waypoints down to ~5000m.
    const routeTortuosityMultiplier = 1.35;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("open-meteo.com")) {
        const parsed = new URL(urlStr);
        const lats = parsed.searchParams.get("latitude")?.split(",") ?? [];
        return jsonResponse({ elevation: lats.map(() => 20) });
      }
      if (urlStr.endsWith("/route")) {
        const reqBody = JSON.parse(String(init?.body)) as {
          locations: Array<{ lat: number; lon: number; type: string }>;
        };
        const locs = reqBody.locations;
        // Compute polygon perimeter and multiply by routeTortuosityMultiplier
        let rawPerimeter = 0;
        for (let i = 1; i < locs.length; i++) {
          rawPerimeter += haversineMeters(
            locs[i - 1].lat,
            locs[i - 1].lon,
            locs[i].lat,
            locs[i].lon
          );
        }
        const routedDistMeters = rawPerimeter * routeTortuosityMultiplier;
        // Expand points along legs for realistic density
        const dense: Array<{ lat: number; lon: number }> = [];
        for (let i = 0; i < locs.length - 1; i++) {
          const a = locs[i];
          const b = locs[i + 1];
          for (let s = 0; s < 5; s++) {
            const t = s / 5;
            dense.push({
              lat: a.lat + t * (b.lat - a.lat),
              lon: a.lon + t * (b.lon - a.lon),
            });
          }
        }
        dense.push(locs[locs.length - 1]);

        if (locs.length === 3) {
          // 2-leg OAB
          const half = Math.floor(dense.length / 2);
          return jsonResponse({
            trip: {
              summary: {
                length: routedDistMeters / 1000,
                time: routedDistMeters / 2.2,
              },
              legs: [
                { shape: encodePolyline6(dense.slice(0, half + 1)) },
                { shape: encodePolyline6(dense.slice(half)) },
              ],
            },
          });
        }

        return jsonResponse({
          trip: {
            summary: {
              length: routedDistMeters / 1000,
              time: routedDistMeters / 2.2,
            },
            legs: [{ shape: encodePolyline6(dense) }],
          },
        });
      }
      if (urlStr.endsWith("/height")) {
        const reqBody = JSON.parse(String(init?.body)) as {
          shape?: Array<{ lat: number; lon: number }>;
          encoded_polyline?: string;
        };
        const len = reqBody.shape
          ? reqBody.shape.length
          : reqBody.encoded_polyline
            ? decodePolyline6(reqBody.encoded_polyline).length
            : 16;
        const range_height = Array.from({ length: len }, (_, i) => [
          i * 300,
          20 + 50 * Math.sin((Math.PI * i) / Math.max(1, len - 1)),
        ]);
        return jsonResponse({ range_height });
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const response = await generateRoutes(
      {
        start,
        targetEvent: target,
        preferences: { routeType: "loop", maxResults: 3 },
      },
      { fetchFn: fetchMock, skipTerrainProbe: true }
    );

    expect(response.start.lat).toBe(start.lat);
    expect(response.warnings).toBeUndefined();
    expect(response.routes.length).toBeGreaterThanOrEqual(1);
    expect(response.routes.length).toBeLessThanOrEqual(3);

    for (const r of response.routes) {
      expect(r.strategy).toBe("loop");
      expect(isWithinDistanceTolerance(r.distanceMeters, target.distanceMeters)).toBe(
        true
      );
      expect(r.profile).toHaveLength(100);
      expect(r.comparisonSeries).toHaveLength(100);
      expect(r.similarity.overallScore).toBeGreaterThan(50);
    }

    // Sorted descending by overallScore
    for (let i = 1; i < response.routes.length; i++) {
      expect(response.routes[i - 1].similarity.overallScore).toBeGreaterThanOrEqual(
        response.routes[i].similarity.overallScore
      );
    }
  });

  it("falls back with diagnostic warning when no route is within ±15% and handles unroutable locations gracefully", async () => {
    const start = { lat: 42.3551, lon: -71.0656 };
    const target = makeTargetEvent(5000, 20);

    // Always return fixed 7500m (+50%) regardless of waypoints
    const fixedLongFetch = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/route")) {
        const pt1 = offsetPoint(start.lat, start.lon, 2500, 0);
        const pt2 = offsetPoint(start.lat, start.lon, 2500, 90);
        return jsonResponse({
          trip: {
            summary: { length: 7.5, time: 3600 },
            legs: [{ shape: encodePolyline6([start, pt1, pt2, start]) }],
          },
        });
      }
      if (urlStr.endsWith("/height")) {
        return jsonResponse({
          range_height: [
            [0, 10],
            [2500, 20],
            [5000, 15],
            [7500, 10],
          ],
        });
      }
      void init;
      throw new Error(`Unexpected: ${urlStr}`);
    });

    const fallbackRes = await generateRoutes(
      { start, targetEvent: target, preferences: { routeType: "loop", maxResults: 3 } },
      { fetchFn: fixedLongFetch, skipTerrainProbe: true }
    );

    expect(fallbackRes.routes.length).toBe(1); // deduplicated identical geometries!
    expect(fallbackRes.warnings?.[0]).toContain("±15%");

    // All providers report unroutable -> throws 422 ROUTING_UNROUTABLE
    const unroutableFetch = vi.fn<typeof fetch>(async (url) => {
      const urlStr = String(url);
      if (urlStr.includes("valhalla1.openstreetmap.de")) {
        return jsonResponse(
          { error_code: 171, error: "No suitable edges near location" },
          400
        );
      }
      if (urlStr.includes("brouter.de")) {
        return new Response("datafile E0_N0.rd5 not found", { status: 400 });
      }
      return jsonResponse({ message: "Welcome to Null Island", code: "InvalidOptions" }, 200);
    });

    await expect(
      generateRoutes(
        { start: { lat: 0, lon: 0 }, targetEvent: target },
        { fetchFn: unroutableFetch, skipTerrainProbe: true }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // Mixed unroutable across all specs (e.g. Svalbard far-snap + 1 transient failure across all specs) -> throws 422 ROUTING_UNROUTABLE
    let specCalls = 0;
    const mixedUnroutableFetch = vi.fn<typeof fetch>(async (url) => {
      const urlStr = String(url);
      if (urlStr.includes("valhalla1.openstreetmap.de")) {
        specCalls++;
        if (specCalls === 1) {
          return jsonResponse({ error: "busy" }, 503);
        }
        return jsonResponse(
          { error_code: 171, error: "No suitable edges near location" },
          400
        );
      }
      if (urlStr.includes("brouter.de")) {
        return new Response("datafile E0_N85.rd5 not found", { status: 400 });
      }
      return jsonResponse({
        code: "Ok",
        routes: [
          {
            distance: 0,
            duration: 0,
            geometry: {
              coordinates: [
                [11.477983, 78.972536],
                [11.477983, 78.972536],
              ],
            },
          },
        ],
      });
    });

    await expect(
      generateRoutes(
        { start: { lat: 89.9, lon: 0 }, targetEvent: target },
        { fetchFn: mixedUnroutableFetch, skipTerrainProbe: true }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // All providers return 503 unavailable -> throws 502 ROUTING_UNAVAILABLE
    const downFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: "service unavailable" }, 503)
    );
    await expect(
      generateRoutes(
        { start, targetEvent: target },
        { fetchFn: downFetch, skipTerrainProbe: true }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNAVAILABLE",
      status: 502,
    });
  });

  it("enforces bounded distanceMeters, valid profile axes, and guards non-string start.displayName", async () => {
    const start = { lat: 42.3551, lon: -71.0656 };
    const validTarget = makeTargetEvent(5000, 30);

    await expect(
      generateRoutes({
        start,
        targetEvent: { ...validTarget, distanceMeters: 50 },
      })
    ).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });

    await expect(
      generateRoutes({
        start,
        targetEvent: { ...validTarget, distanceMeters: 500_000 },
      })
    ).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });

    await expect(
      generateRoutes({
        start,
        targetEvent: {
          ...validTarget,
          profile: [{ eleMeters: 10 }, { eleMeters: 20 }] as unknown as TargetEventProfile["profile"],
        },
      })
    ).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });

    // Direct call with non-string displayName should not throw TypeError; falls back to formatted coordinates
    const mockLoopFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.endsWith("/route")) {
        const pt1 = offsetPoint(start.lat, start.lon, 1300, 0);
        const pt2 = offsetPoint(start.lat, start.lon, 1300, 90);
        return jsonResponse({
          trip: {
            summary: { length: 5.0, time: 2400 },
            legs: [{ shape: encodePolyline6([start, pt1, pt2, start]) }],
          },
        });
      }
      return jsonResponse({
        range_height: [
          [0, 10],
          [1700, 20],
          [3400, 15],
          [5000, 10],
        ],
      });
    });

    const res = await generateRoutes(
      {
        start: { ...start, displayName: 123 as unknown as string },
        targetEvent: validTarget,
        preferences: { routeType: "loop", maxResults: 1 },
      },
      { fetchFn: mockLoopFetch, skipTerrainProbe: true }
    );
    expect(res.start.displayName).toBe("42.35510, -71.06560");
  });

  it("throws 422 ROUTING_UNROUTABLE when timeBudgetMs truncates specs after partial ROUTING_UNROUTABLE + 502 errors", async () => {
    const start = { lat: 24.5551, lon: -81.78 };
    const target = makeTargetEvent(21100, 10);

    let specGroup = 0;
    let now = 0;
    const partialBudgetFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("valhalla1.openstreetmap.de")) {
        specGroup++;
        if (specGroup === 1) {
          // Spec 1: all 3 providers unroutable -> ROUTING_UNROUTABLE
          return jsonResponse(
            { error_code: 171, error: "No suitable edges near location" },
            400
          );
        }
        // Spec 2+: advance clock past timeBudgetMs after returning 503
        now += 30_000;
        return jsonResponse({ error: "busy" }, 503);
      }
      if (u.includes("brouter.de")) {
        if (specGroup === 1) {
          return new Response("position not mapped in existing datafile", {
            status: 500,
          });
        }
        return new Response("server overloaded", { status: 503 });
      }
      if (specGroup === 1) {
        return jsonResponse({ code: "NoRoute" }, 200);
      }
      return jsonResponse({ error: "unavailable" }, 503);
    });

    await expect(
      generateRoutes(
        { start, targetEvent: target },
        {
          fetchFn: partialBudgetFetch,
          skipTerrainProbe: true,
          concurrencyLimit: 1,
          timeBudgetMs: 22_000,
          nowFn: () => now,
        }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });
  });

  it("falls back to OpenTopoData in probeSurroundingTerrain, caches successful probes with useCache, and never caches fallback defaultBearings", async () => {
    const start = { lat: 43.6242, lon: -72.5185 };
    const target = makeTargetEvent(5000, 70);

    // 1. Failed DEM probe must NOT populate terrainProbeCache
    const failingFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("down"));
    const defaultBearings = await probeSurroundingTerrain(start, target, {
      fetchFn: failingFetch,
      useCache: true,
    });
    expect(defaultBearings[0]).toBe(0);

    // 2. Subsequent probe with Open-Meteo 429 + Terrarium 503 -> OpenTopoData 200 succeeds and populates cache
    let topoCalls = 0;
    const fallbackFetch = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.includes("api.open-meteo.com")) {
        return jsonResponse({ error: true, reason: "Daily limit" }, 429);
      }
      if (u.includes("s3.amazonaws.com/elevation-tiles-prod/terrarium")) {
        return new Response("s3 unavailable", { status: 503 });
      }
      if (u.includes("api.opentopodata.org/v1/mapzen")) {
        topoCalls++;
        const body = JSON.parse(String(init?.body)) as { locations: string };
        const pts = body.locations.split("|");
        // Make East (lon > start.lon + 0.013) hilly
        const results = pts.map((pair, idx) => {
          const [, lonStr] = pair.split(",");
          const lon = Number(lonStr);
          return {
            elevation:
              idx > 0 && lon > start.lon + 0.013 ? 100 + (idx % 3) * 40 : 100,
          };
        });
        return jsonResponse({ status: "OK", results });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const ranked1 = await probeSurroundingTerrain(start, target, {
      fetchFn: fallbackFetch,
      useCache: true,
      skipValhallaHeight: true,
    });
    expect(topoCalls).toBe(1);
    expect([60, 90, 120]).toContain(ranked1[0]);

    // 3. Cached terrain probe hits cache with 0 additional DEM calls (even for slightly shifted start within 0.002°)
    const ranked2 = await probeSurroundingTerrain(
      { lat: start.lat + 0.0003, lon: start.lon - 0.0003 },
      target,
      {
        fetchFn: fallbackFetch,
        useCache: true,
        skipValhallaHeight: true,
      }
    );
    expect(topoCalls).toBe(1);
    expect(ranked2).toEqual(ranked1);
  });

  it("propagates deadlineMs into probeSurroundingTerrain and routeAndEnrich", async () => {
    const start = { lat: 42.3551, lon: -71.0656 };
    const target = makeTargetEvent(5000, 30);
    let now = 100_000;
    let probeCalled = false;
    let routeCalled = false;

    const budgetFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("api.open-meteo.com")) {
        probeCalled = true;
        // Advance past total deadline during terrain probe
        now += 10_000;
        return jsonResponse({ error: "timeout" }, 504);
      }
      routeCalled = true;
      return jsonResponse({ error: "should not reach" }, 503);
    });

    const res = await generateRoutes(
      { start, targetEvent: target },
      {
        fetchFn: budgetFetch,
        timeBudgetMs: 8_000,
        nowFn: () => now,
      }
    );

    expect(probeCalled).toBe(true);
    expect(routeCalled).toBe(false); // deadlineMs already exhausted after probe!
    expect(res.routes).toEqual([]);
    expect(res.warnings?.[0]).toContain("time budget");
  });

  it("survives 1-2 transient 503s on brouter-m11n across multi-spec generateRoutes without lockout", async () => {
    const start = { lat: 42.3551, lon: -71.0656 };
    const target = makeTargetEvent(5000, 30);
    let m11nRequests = 0;

    const resilientFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("valhalla1.openstreetmap.de")) {
        return jsonResponse({ error: "timeout" }, 504);
      }
      if (u.includes("brouter.de")) {
        return new Response("Please, retry later!", { status: 403 });
      }
      if (u.includes("brouter.m11n.de")) {
        m11nRequests++;
        // First 2 requests transiently fail with 503; remaining succeed
        if (m11nRequests <= 2) {
          return new Response("transient busy", { status: 503 });
        }
        const pt1 = offsetPoint(start.lat, start.lon, 1300, 0);
        const pt2 = offsetPoint(start.lat, start.lon, 1300, 90);
        return jsonResponse({
          type: "FeatureCollection",
          features: [
            {
              geometry: {
                type: "LineString",
                coordinates: [
                  [start.lon, start.lat, 10],
                  [pt1.lon, pt1.lat, 20],
                  [pt2.lon, pt2.lat, 15],
                  [start.lon, start.lat, 10],
                ],
              },
              properties: { "track-length": "5000", "total-time": "2400" },
            },
          ],
        });
      }
      if (u.includes("routed-foot")) {
        return new Response("Bandwidth limit exceeded", { status: 429 });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const result = await generateRoutes(
      {
        start,
        targetEvent: target,
        preferences: { routeType: "loop", maxResults: 3 },
      },
      {
        fetchFn: resilientFetch,
        useCircuitBreaker: true,
        skipTerrainProbe: true,
      }
    );

    expect(result.routes.length).toBeGreaterThanOrEqual(1);
    expect(result.routes[0].routingProvider).toBe("brouter");
    expect(m11nRequests).toBeGreaterThanOrEqual(3);
  });

  it("executes Wave-1 primary attempt 0 -> Wave-2 closest-first retries -> Wave-3 backup specs only when needed", async () => {
    const start = { lat: 42.3551, lon: -71.0656 };
    const target = makeTargetEvent(5000, 40);

    // For maxResults = 3, routeType = "loop":
    // specs has 5 items: primary = specs[0..2] (bearings 0, 90, 180), extra = specs[3..4] (bearings 270, 45).
    // Give each primary bearing a distinct attempt-0 distance error so Wave-2 priority order is deterministic:
    //   bearing 0   -> 8500m (diff 3500, farthest)
    //   bearing 90  -> 6500m (diff 1500, middle)
    //   bearing 180 -> 5900m (diff 900, closest)
    // On retry 1, return exact 5000m so all 3 primary specs converge in Wave 2 and Wave 3 (bearings 270, 45) is skipped!
    const callOrder: number[] = [];
    const bearingAttempts = new Map<number, number>();

    const classifyBearing = (locs: Array<{ lat: number; lon: number }>): number => {
      // Diamond (5 locs) has apex at locs[2] on bearingDeg; triangle (4 locs) has midpoint of locs[1] & locs[2] on bearingDeg
      const refLat =
        locs.length === 5
          ? locs[2].lat
          : (locs[1].lat + locs[2].lat) / 2;
      const refLon =
        locs.length === 5
          ? locs[2].lon
          : (locs[1].lon + locs[2].lon) / 2;
      const dLat = refLat - start.lat;
      const dLon = refLon - start.lon;
      const angle = ((Math.atan2(dLon * Math.cos((start.lat * Math.PI) / 180), dLat) * 180) / Math.PI + 360) % 360;
      const candidates = [0, 45, 90, 180, 270];
      let best = candidates[0];
      let bestDiff = 360;
      for (const c of candidates) {
        const diff = Math.abs(((angle - c + 540) % 360) - 180);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = c;
        }
      }
      return best;
    };

    const waveFetch = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/route")) {
        const reqBody = JSON.parse(String(init?.body)) as {
          locations: Array<{ lat: number; lon: number }>;
        };
        const b = classifyBearing(reqBody.locations);
        callOrder.push(b);
        const attempt = bearingAttempts.get(b) ?? 0;
        bearingAttempts.set(b, attempt + 1);

        let distKm = 5.0;
        if (attempt === 0) {
          if (b === 0) distKm = 8.5;
          else if (b === 90) distKm = 6.5;
          else if (b === 180) distKm = 5.9;
        }

        // Build distinct non-overlapping geometry per bearing so deduplication keeps all 3
        const pt1 = offsetPoint(start.lat, start.lon, 1300, b);
        const pt2 = offsetPoint(start.lat, start.lon, 1300, (b + 45) % 360);
        return jsonResponse({
          trip: {
            summary: { length: distKm, time: distKm * 600 },
            legs: [{ shape: encodePolyline6([start, pt1, pt2, start]) }],
          },
        });
      }
      if (u.endsWith("/height")) {
        return jsonResponse({
          range_height: [
            [0, 10],
            [1700, 25],
            [3400, 20],
            [5000, 10],
          ],
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const res = await generateRoutes(
      {
        start,
        targetEvent: target,
        preferences: { routeType: "loop", maxResults: 3 },
      },
      {
        fetchFn: waveFetch,
        skipTerrainProbe: true,
        concurrencyLimit: 1,
      }
    );

    expect(res.routes).toHaveLength(3);
    // Wave 1 runs [0, 90, 180]; Wave 2 retries closest-first [180, 90, 0]; Wave 3 is skipped!
    expect(callOrder).toEqual([0, 90, 180, 180, 90, 0]);
    expect(bearingAttempts.has(270)).toBe(false);
    expect(bearingAttempts.has(45)).toBe(false);

    // Now test Wave 3 activation when primary specs produce fewer than maxResults deduplicated in-tolerance routes
    callOrder.length = 0;
    bearingAttempts.clear();
    const wave3Fetch = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/route")) {
        const reqBody = JSON.parse(String(init?.body)) as {
          locations: Array<{ lat: number; lon: number }>;
        };
        const b = classifyBearing(reqBody.locations);
        callOrder.push(b);
        const attempt = bearingAttempts.get(b) ?? 0;
        bearingAttempts.set(b, attempt + 1);

        // Primary bearing 0 is unroutable -> only 2 primary routes succeed -> Wave 3 must run backup bearing 270
        if (b === 0) {
          return jsonResponse(
            { error_code: 171, error: "No suitable edges near location" },
            400
          );
        }
        const pt1 = offsetPoint(start.lat, start.lon, 1300, b);
        const pt2 = offsetPoint(start.lat, start.lon, 1300, (b + 45) % 360);
        return jsonResponse({
          trip: {
            summary: { length: 5.0, time: 2400 },
            legs: [{ shape: encodePolyline6([start, pt1, pt2, start]) }],
          },
        });
      }
      if (u.endsWith("/height")) {
        return jsonResponse({
          range_height: [
            [0, 10],
            [1700, 25],
            [3400, 20],
            [5000, 10],
          ],
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const wave3Res = await generateRoutes(
      {
        start,
        targetEvent: target,
        preferences: { routeType: "loop", maxResults: 3 },
      },
      {
        fetchFn: wave3Fetch,
        skipTerrainProbe: true,
        concurrencyLimit: 1,
      }
    );

    expect(wave3Res.routes).toHaveLength(3);
    // Wave 1 [0 (400), 90 (ok), 180 (ok)] -> Wave 3 picks up 270 (ok) -> stops immediately once dedupInTolerance === 3!
    expect(callOrder).toEqual([0, 90, 180, 270]);
    expect(bearingAttempts.has(45)).toBe(false);
  });
});

import zlib from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearGeocoderCache,
  geocodeLocation,
  GeoServiceError,
  parseCoordinateQuery,
  resetNominatimThrottle,
} from "@/lib/geo/geocoder";
import {
  clearTerrainProbeCache,
  generateRoutes,
  offsetPoint,
  probeSurroundingTerrain,
} from "@/lib/geo/routeGenerator";
import {
  clearElevationCache,
  decodePolyline6,
  decodeTerrariumPng,
  fetchOpenMeteoElevations,
  resetDemThrottles,
  resetProviderCooldowns,
  routeAndEnrich,
  routeWithBRouter,
  routeWithFossgisOsrm,
  routeWithValhalla,
} from "@/lib/geo/routing";
import { PROFILE_SAMPLE_COUNT } from "@/lib/matching/profile";
import { TargetEventProfile } from "@/lib/types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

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

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeTargetEvent(
  distanceMeters = 5000,
  gainMeters = 50,
  lossMeters = 50,
  netElevationMeters = 0
): TargetEventProfile {
  const profile = Array.from({ length: PROFILE_SAMPLE_COUNT }, (_, i) => {
    const normDist = i / (PROFILE_SAMPLE_COUNT - 1);
    return {
      distMeters: normDist * distanceMeters,
      normDist,
      eleMeters:
        100 +
        netElevationMeters * normDist +
        gainMeters * Math.sin(Math.PI * normDist),
    };
  });

  return {
    id: "t5-event",
    name: "Tier 5 Target",
    sourceType: "gpx",
    isEstimated: false,
    distanceMeters,
    elevationGainMeters: gainMeters,
    elevationLossMeters: lossMeters,
    netElevationMeters,
    minElevationMeters: 100,
    maxElevationMeters: 100 + gainMeters,
    profile,
  };
}

describe("Tier 5 Adversarial Geo Coverage (Gaps 7-9)", () => {
  beforeEach(() => {
    clearGeocoderCache();
    resetNominatimThrottle();
    clearTerrainProbeCache();
    clearElevationCache();
    resetProviderCooldowns();
    resetDemThrottles();
  });

  // Gap 7: geocoder.ts
  describe("geocoder.ts gaps & stall budget", () => {
    it("parses semicolon coordinates and rejects non-string queries with 400 INVALID_INPUT", async () => {
      const semi = parseCoordinateQuery("43.6242; -72.5185");
      expect(semi).toHaveLength(1);
      expect(semi?.[0].lat).toBe(43.6242);
      expect(semi?.[0].lon).toBe(-72.5185);
      expect(semi?.[0].provider).toBe("coordinates");

      await expect(
        geocodeLocation(12345 as unknown as string)
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        status: 400,
      });
    });

    it("evicts oldest cache entry at >200 entries and expires entries past TTL", async () => {
      let clock = 100_000;
      const fetchMock = vi.fn<typeof fetch>(async (url) => {
        const q = new URL(String(url)).searchParams.get("q") ?? "Place";
        return jsonResponse({
          type: "FeatureCollection",
          features: [
            {
              geometry: { coordinates: [-71.06, 42.35] },
              properties: { name: q },
            },
          ],
        });
      });

      for (let i = 0; i < 201; i++) {
        await geocodeLocation(`Town-${i}`, {
          fetchFn: fetchMock,
          nowFn: () => clock,
        });
      }
      expect(fetchMock).toHaveBeenCalledTimes(201);

      // Town-1 should still be cached
      await geocodeLocation("Town-1", {
        fetchFn: fetchMock,
        nowFn: () => clock,
      });
      expect(fetchMock).toHaveBeenCalledTimes(201);

      // Town-0 was evicted (>200) -> triggers fetch
      await geocodeLocation("Town-0", {
        fetchFn: fetchMock,
        nowFn: () => clock,
      });
      expect(fetchMock).toHaveBeenCalledTimes(202);

      // Advance clock past 10-minute TTL -> Town-1 expires
      clock += 10 * 60_000 + 1;
      await geocodeLocation("Town-1", {
        fetchFn: fetchMock,
        nowFn: () => clock,
      });
      expect(fetchMock).toHaveBeenCalledTimes(203);
    });

    it("throws 502 GEOCODER_UNAVAILABLE when Photon or Nominatim returns malformed payloads", async () => {
      const malformedFetch = vi.fn<typeof fetch>(async (url) => {
        if (String(url).includes("photon.komoot.io")) {
          return jsonResponse({ notFeatures: true });
        }
        return jsonResponse({ notAnArray: true });
      });

      await expect(
        geocodeLocation("Malformed Payload City", {
          fetchFn: malformedFetch,
          bypassCache: true,
          sleepFn: async () => {},
        })
      ).rejects.toMatchObject({
        code: "GEOCODER_UNAVAILABLE",
        status: 502,
      });
    });

    it("bounds default simultaneous Photon + Nominatim timeout stall to <= 13s while honoring explicit timeoutMs", async () => {
      vi.useFakeTimers();
      try {
        const hangingFetch = vi.fn<typeof fetch>((_url, init) => {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        });

        const startMs = Date.now();
        let finishedAtMs = -1;
        let caughtErr: unknown = null;
        const promise = geocodeLocation("Stall Test Town", {
          fetchFn: hangingFetch,
          bypassCache: true,
        }).catch((err) => {
          finishedAtMs = Date.now();
          caughtErr = err;
        });

        await vi.advanceTimersByTimeAsync(13_500);
        await promise;
        const elapsedMs = finishedAtMs - startMs;

        expect(caughtErr).toBeInstanceOf(GeoServiceError);
        expect((caughtErr as GeoServiceError).code).toBe("GEOCODER_UNAVAILABLE");
        expect(elapsedMs).toBeLessThanOrEqual(13_000);

        // Explicit deps.timeoutMs is preserved without default cap
        const explicitStart = Date.now();
        let explicitFinished = -1;
        let explicitErr: unknown = null;
        const explicitPromise = geocodeLocation("Explicit Timeout Town", {
          fetchFn: hangingFetch,
          bypassCache: true,
          timeoutMs: 9_000,
          sleepFn: async () => {},
        }).catch((err) => {
          explicitFinished = Date.now();
          explicitErr = err;
        });
        await vi.advanceTimersByTimeAsync(30_000);
        await explicitPromise;
        expect(explicitErr).toBeInstanceOf(GeoServiceError);
        // 9000 (Photon) + 9000 (Nom 1) + 9000 (Nom 2) = 27000
        expect(explicitFinished - explicitStart).toBeGreaterThanOrEqual(27_000);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // Gap 8: routing.ts
  describe("routing.ts adversarial & provider consensus coverage", () => {
    it("rejects invalid polyline6 characters and out-of-bounds coordinates", () => {
      expect(() => decodePolyline6("!!invalid")).toThrowError(GeoServiceError);
      // Encode out-of-bounds lat = 95.0, lon = 0
      const outOfBounds = encodePolyline6([{ lat: 95, lon: 0 }]);
      expect(() => decodePolyline6(outOfBounds)).toThrowError(GeoServiceError);
    });

    it("classifies >200-char prefix error bodies as 422 ROUTING_UNROUTABLE across Valhalla, BRouter, and OSRM", async () => {
      const wps = [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.365, lon: -71.055 },
      ];
      const padding = "x".repeat(220);

      const valhallaFetch = vi.fn<typeof fetch>(async () =>
        jsonResponse({ error: padding, error_code: 171 }, 400)
      );
      await expect(
        routeWithValhalla(wps, undefined, { fetchFn: valhallaFetch })
      ).rejects.toMatchObject({
        code: "ROUTING_UNROUTABLE",
        status: 422,
      });

      const brouterFetch = vi.fn<typeof fetch>(async () =>
        new Response(`${padding} target island detected`, { status: 400 })
      );
      await expect(
        routeWithBRouter(wps, undefined, { fetchFn: brouterFetch })
      ).rejects.toMatchObject({
        code: "ROUTING_UNROUTABLE",
        status: 422,
      });

      const osrmFetch = vi.fn<typeof fetch>(async () =>
        jsonResponse({ message: padding, code: "NoRoute" }, 400)
      );
      await expect(
        routeWithFossgisOsrm(wps, { fetchFn: osrmFetch })
      ).rejects.toMatchObject({
        code: "ROUTING_UNROUTABLE",
        status: 422,
      });
    });

    it("treats [422, 422, 429] consensus as 422 ROUTING_UNROUTABLE and [422, 503, 503] as 502 ROUTING_UNAVAILABLE", async () => {
      const wps = [
        { lat: 0, lon: 0 },
        { lat: 0.01, lon: 0.01 },
      ];

      const consensus422Fetch = vi.fn<typeof fetch>(async (url) => {
        const u = String(url);
        if (u.includes("valhalla1.openstreetmap.de")) {
          return jsonResponse({ error_code: 171, error: "No suitable edges" }, 400);
        }
        if (u.includes("brouter.de") || u.includes("brouter.m11n.de")) {
          return new Response("datafile not found", { status: 400 });
        }
        return jsonResponse({ message: "Too Many Requests" }, 429);
      });

      await expect(
        routeAndEnrich(wps, undefined, { fetchFn: consensus422Fetch })
      ).rejects.toMatchObject({
        code: "ROUTING_UNROUTABLE",
        status: 422,
      });

      const single422Two503Fetch = vi.fn<typeof fetch>(async (url) => {
        const u = String(url);
        if (u.includes("valhalla1.openstreetmap.de")) {
          return jsonResponse({ error_code: 171, error: "No suitable edges" }, 400);
        }
        return jsonResponse({ error: "unavailable" }, 503);
      });

      await expect(
        routeAndEnrich(wps, undefined, { fetchFn: single422Two503Fetch })
      ).rejects.toMatchObject({
        code: "ROUTING_UNAVAILABLE",
        status: 502,
      });
    });

    it("catches 550m collapsed islet route on 21.1km span as 422 while preserving 3,114m Key West and 1km short target", async () => {
      // 1) 21.1 km target (~16,480m waypoint span) returning a collapsed 550m route -> 422
      const start = { lat: 24.5551, lon: -81.78 };
      const far1 = offsetPoint(start.lat, start.lon, 5500, 60);
      const far2 = offsetPoint(start.lat, start.lon, 5500, 120);
      const longWps = [start, far1, far2, start];

      const collapsedEnd = offsetPoint(start.lat, start.lon, 275, 45);
      const collapsedShape = encodePolyline6([start, collapsedEnd, start]);

      const collapsed550Fetch = vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/route")) {
          return jsonResponse({
            trip: {
              summary: { length: 0.55, time: 400 },
              legs: [{ shape: collapsedShape }],
            },
          });
        }
        return jsonResponse({
          range_height: [
            [0, 2],
            [275, 3],
            [550, 2],
          ],
        });
      });

      await expect(
        routeWithValhalla(longWps, undefined, { fetchFn: collapsed550Fetch })
      ).rejects.toMatchObject({
        code: "ROUTING_UNROUTABLE",
        status: 422,
      });

      // 2) Key West shoreline 3,114m on same 16km waypoint span (ratio ~0.19 >= 0.08, 3114 >= 1000) -> accepted
      const kwEnd = offsetPoint(start.lat, start.lon, 1557, 90);
      const kwShape = encodePolyline6([start, kwEnd, start]);
      const kwFetch = vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/route")) {
          return jsonResponse({
            trip: {
              summary: { length: 3.114, time: 2300 },
              legs: [{ shape: kwShape }],
            },
          });
        }
        return jsonResponse({
          range_height: [
            [0, 1],
            [1557, 2],
            [3114, 1],
          ],
        });
      });

      const kwRes = await routeWithValhalla(longWps, undefined, {
        fetchFn: kwFetch,
      });
      expect(kwRes.distanceMeters).toBeCloseTo(3114, 0);

      // 3) 1 km short target (waypointSpan < 1000m) returning 700m -> accepted
      const shortEnd = offsetPoint(start.lat, start.lon, 350, 0);
      const shortWps = [start, shortEnd, start];
      const shortShape = encodePolyline6([start, shortEnd, start]);
      const shortFetch = vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/route")) {
          return jsonResponse({
            trip: {
              summary: { length: 0.7, time: 520 },
              legs: [{ shape: shortShape }],
            },
          });
        }
        return jsonResponse({
          range_height: [
            [0, 5],
            [350, 7],
            [700, 5],
          ],
        });
      });

      const shortRes = await routeWithValhalla(shortWps, undefined, {
        fetchFn: shortFetch,
      });
      expect(shortRes.distanceMeters).toBeCloseTo(700, 0);
    });

    it("rejects bathymetric median elevations (-600m) with 422 while allowing Dead Sea (-430m)", async () => {
      const start = { lat: 31.5, lon: 35.4 };
      const end = offsetPoint(start.lat, start.lon, 500, 0);
      const wps = [start, end, start];
      const shape = encodePolyline6(wps);

      const oceanFetch = vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/route")) {
          return jsonResponse({
            trip: { summary: { length: 1.0, time: 740 }, legs: [{ shape }] },
          });
        }
        return jsonResponse({
          range_height: [
            [0, -600],
            [500, -610],
            [1000, -600],
          ],
        });
      });
      await expect(
        routeWithValhalla(wps, undefined, { fetchFn: oceanFetch })
      ).rejects.toMatchObject({ code: "ROUTING_UNROUTABLE", status: 422 });

      const deadSeaFetch = vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/route")) {
          return jsonResponse({
            trip: { summary: { length: 1.0, time: 740 }, legs: [{ shape }] },
          });
        }
        return jsonResponse({
          range_height: [
            [0, -430],
            [500, -425],
            [1000, -430],
          ],
        });
      });
      const deadSeaRes = await routeWithValhalla(wps, undefined, {
        fetchFn: deadSeaFetch,
      });
      expect(deadSeaRes.coordinates[0].ele).toBe(-430);
    });

    it("rejects corrupt, truncated, and unsupported filter-5 Terrarium PNGs", () => {
      expect(() =>
        decodeTerrariumPng(Buffer.from("not-a-png-at-all-bytes-000000000"))
      ).toThrowError(GeoServiceError);

      // Valid PNG signature + IHDR but truncated chunk
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(256, 0);
      ihdr.writeUInt32BE(256, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const ihdrChunk = makePngChunk("IHDR", ihdr);
      const truncated = Buffer.concat([sig, ihdrChunk, Buffer.from([0, 0, 0, 50, 73, 68, 65, 84])]);
      expect(() => decodeTerrariumPng(truncated)).toThrowError(GeoServiceError);

      // Valid IHDR + IDAT with unsupported scanline filter byte = 5
      const row = Buffer.alloc(1 + 256 * 3);
      row[0] = 5;
      const scanlines = Buffer.concat(Array.from({ length: 256 }, () => row));
      const filter5Png = Buffer.concat([
        sig,
        ihdrChunk,
        makePngChunk("IDAT", zlib.deflateSync(scanlines)),
        makePngChunk("IEND", Buffer.alloc(0)),
      ]);
      expect(() => decodeTerrariumPng(filter5Png)).toThrowError(GeoServiceError);
    });

    it("rejects Open-Meteo bad payload length and all-null elevations, and falls back pedestrian speed when <0.8 or >4.5 m/s", async () => {
      const badLenFetch = vi.fn<typeof fetch>(async () =>
        jsonResponse({ elevation: [10] })
      );
      await expect(
        fetchOpenMeteoElevations(
          [
            { lat: 42.35, lon: -71.06 },
            { lat: 42.36, lon: -71.06 },
          ],
          { fetchFn: badLenFetch }
        )
      ).rejects.toMatchObject({ code: "ELEVATION_UNAVAILABLE", status: 502 });

      const allNullFetch = vi.fn<typeof fetch>(async () =>
        jsonResponse({ elevation: [null, null] })
      );
      await expect(
        fetchOpenMeteoElevations(
          [
            { lat: 42.35, lon: -71.06 },
            { lat: 42.36, lon: -71.06 },
          ],
          { fetchFn: allNullFetch }
        )
      ).rejects.toMatchObject({ code: "ELEVATION_UNAVAILABLE", status: 502 });

      // Car-speed (> 4.5 m/s) and crawl-speed (< 0.8 m/s) fallback to distanceMeters / 1.35
      const start = { lat: 42.355, lon: -71.065 };
      const end = offsetPoint(start.lat, start.lon, 500, 0);
      const wps = [start, end, start];
      const shape = encodePolyline6(wps);

      for (const badTime of [50, 5000]) {
        const speedFetch = vi.fn<typeof fetch>(async (url) => {
          if (String(url).endsWith("/route")) {
            return jsonResponse({
              trip: {
                summary: { length: 1.0, time: badTime },
                legs: [{ shape }],
              },
            });
          }
          return jsonResponse({
            range_height: [
              [0, 10],
              [500, 15],
              [1000, 10],
            ],
          });
        });
        const routed = await routeWithValhalla(wps, undefined, {
          fetchFn: speedFetch,
        });
        expect(routed.durationSeconds).toBeCloseTo(1000 / 1.35, 1);
      }
    });
  });

  // Gap 9: routeGenerator.ts
  describe("routeGenerator.ts coastal flat scoring, strategies, and NaN/omitted guards", () => {
    it("ranks land bearings ahead of flat ocean (0m) and bathymetry (< -10m) bearings for flat targets", async () => {
      const start = { lat: 25.7907, lon: -80.13 };
      const flatTarget = makeTargetEvent(5000, 5, 5, 0);

      const fetchMock = vi.fn<typeof fetch>(async (url) => {
        const parsed = new URL(String(url));
        const lats = parsed.searchParams.get("latitude")?.split(",") ?? [];
        const lons = parsed.searchParams.get("longitude")?.split(",") ?? [];
        // 1 center + 12 bearings * 3 radii = 37 points
        // East (lon > start.lon + 0.001) is ocean (0m or -15m); West (lon < start.lon - 0.001) is land (1..4m)
        const elevation = lats.map((_, idx) => {
          if (idx === 0) return 2;
          const lon = Number(lons[idx]);
          if (lon >= start.lon) {
            return idx % 2 === 0 ? 0 : -15;
          }
          return 2 + (idx % 3);
        });
        return jsonResponse({ elevation });
      });

      const bearings = await probeSurroundingTerrain(start, flatTarget, {
        fetchFn: fetchMock,
      });

      // Top 3 bearings should all be westward land bearings (180..330)
      for (const topBearing of bearings.slice(0, 3)) {
        expect(topBearing).toBeGreaterThanOrEqual(180);
        expect(topBearing).toBeLessThanOrEqual(330);
      }
    });

    it("supports out-and-back directional strategy, 'any' mixed strategy, and rejects invalid start coords", async () => {
      await expect(
        generateRoutes({
          start: { lat: 95, lon: 0 },
          targetEvent: makeTargetEvent(5000, 20, 20, 0),
        })
      ).rejects.toMatchObject({
        code: "INVALID_COORDINATES",
        status: 400,
      });

      const start = { lat: 42.3551, lon: -71.0656 };
      const directionalTarget = makeTargetEvent(5000, 80, 20, 60);

      const routingFetch = vi.fn<typeof fetch>(async (url, init) => {
        const u = String(url);
        if (u.endsWith("/route")) {
          const body = JSON.parse(String(init?.body)) as {
            locations: Array<{ lat: number; lon: number }>;
          };
          const locs = body.locations;
          const legs =
            locs.length === 3
              ? [
                  { shape: encodePolyline6(locs.slice(0, 2)) },
                  { shape: encodePolyline6(locs.slice(1)) },
                ]
              : [{ shape: encodePolyline6(locs) }];
          return jsonResponse({
            trip: { summary: { length: 5.0, time: 3700 }, legs },
          });
        }
        const reqBody = JSON.parse(String(init?.body)) as {
          shape?: Array<{ lat: number; lon: number }>;
          encoded_polyline?: string;
        };
        const len = reqBody.shape
          ? reqBody.shape.length
          : reqBody.encoded_polyline
            ? decodePolyline6(reqBody.encoded_polyline).length
            : 3;
        return jsonResponse({
          range_height: Array.from({ length: len }, (_, i) => [
            i * 1000,
            50 + i * 10,
          ]),
        });
      });

      const oabRes = await generateRoutes(
        {
          start,
          targetEvent: directionalTarget,
          preferences: { routeType: "out-and-back", maxResults: 3 },
        },
        { fetchFn: routingFetch, skipTerrainProbe: true }
      );
      expect(oabRes.routes.some((r) => r.strategy === "directional")).toBe(true);

      const anyRes = await generateRoutes(
        {
          start,
          targetEvent: directionalTarget,
          preferences: { routeType: "any", maxResults: 4 },
        },
        { fetchFn: routingFetch, skipTerrainProbe: true }
      );
      expect(anyRes.routes.some((r) => r.strategy === "loop")).toBe(true);
      expect(
        anyRes.routes.some(
          (r) => r.strategy === "out-and-back" || r.strategy === "directional"
        )
      ).toBe(true);
    });

    it("guards NaN maxResults, NaN elevationGainMeters, omitted netElevationMeters, and mixed [422,422,429] -> 422", async () => {
      const start = { lat: 42.3551, lon: -71.0656 };
      const nanTarget = {
        ...makeTargetEvent(5000, 0, 0, 0),
        elevationGainMeters: Number.NaN,
        elevationLossMeters: Number.NaN,
        netElevationMeters: undefined as unknown as number,
      };

      let capturedUseHills: unknown;
      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const u = String(url);
        if (u.includes("open-meteo.com")) {
          const parsed = new URL(u);
          const lats = parsed.searchParams.get("latitude")?.split(",") ?? [];
          return jsonResponse({ elevation: lats.map(() => 15) });
        }
        if (u.endsWith("/route")) {
          const body = JSON.parse(String(init?.body)) as {
            locations: Array<{ lat: number; lon: number }>;
            costing_options: { pedestrian: { use_hills: unknown } };
          };
          capturedUseHills = body.costing_options.pedestrian.use_hills;
          return jsonResponse({
            trip: {
              summary: { length: 5.0, time: 3700 },
              legs: [{ shape: encodePolyline6(body.locations) }],
            },
          });
        }
        return jsonResponse({
          range_height: [
            [0, 15],
            [1500, 15],
            [3500, 15],
            [5000, 15],
          ],
        });
      });

      const res = await generateRoutes(
        {
          start,
          targetEvent: nanTarget,
          preferences: { routeType: "loop", maxResults: Number.NaN },
        },
        { fetchFn: fetchMock }
      );
      expect(res.routes.length).toBeGreaterThanOrEqual(1);
      expect(typeof capturedUseHills).toBe("number");
      expect(Number.isFinite(capturedUseHills as number)).toBe(true);

      // All specs hit [422, 422, 429] -> 422 ROUTING_UNROUTABLE
      const consensusUnroutableFetch = vi.fn<typeof fetch>(async (url) => {
        const u = String(url);
        if (u.includes("valhalla1.openstreetmap.de")) {
          return jsonResponse({ error_code: 171, error: "No suitable edges" }, 400);
        }
        if (u.includes("brouter.de") || u.includes("brouter.m11n.de")) {
          return new Response("datafile not found", { status: 400 });
        }
        return jsonResponse({ message: "Too Many Requests" }, 429);
      });

      await expect(
        generateRoutes(
          { start: { lat: 0, lon: 0 }, targetEvent: makeTargetEvent(5000, 20) },
          { fetchFn: consensusUnroutableFetch, skipTerrainProbe: true }
        )
      ).rejects.toMatchObject({
        code: "ROUTING_UNROUTABLE",
        status: 422,
      });
    });
  });
});

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { geocodeLocation, GeoServiceError } from "@/lib/geo/geocoder";
import { generateRoutes } from "@/lib/geo/routeGenerator";
import { routeWithBRouter, routeWithValhalla } from "@/lib/geo/routing";
import { exportToGpx } from "@/lib/matching/profile";
import { isWithinDistanceTolerance } from "@/lib/matching/similarity";
import { parseGpx } from "@/lib/parsers/gpx";
import { TargetEventProfile } from "@/lib/types";

const fixturesDir = path.resolve(process.cwd(), "tests/fixtures");

function isTransientNetworkError(err: unknown): boolean {
  if (err instanceof GeoServiceError) {
    return [
      "GEOCODER_UNAVAILABLE",
      "ROUTING_UNAVAILABLE",
      "ELEVATION_UNAVAILABLE",
    ].includes(err.code);
  }
  return false;
}

describe("live geocoding, pedestrian routing, and route generation integration", () => {
  it("geocodes a real place query via live Photon/Nominatim", async () => {
    try {
      const results = await geocodeLocation("Woodstock, VT", {
        bypassCache: true,
        timeoutMs: 10_000,
      });
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(["photon", "nominatim"]).toContain(results[0].provider);
      expect(results[0].lat).toBeGreaterThan(43.4);
      expect(results[0].lat).toBeLessThan(43.8);
      expect(results[0].lon).toBeGreaterThan(-72.7);
      expect(results[0].lon).toBeLessThan(-72.3);
    } catch (err) {
      if (isTransientNetworkError(err)) {
        return;
      }
      throw err;
    }
  });

  it("routes a real pedestrian loop on Valhalla + /height and BRouter hiking-mountain", async () => {
    const waypoints = [
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.36, lon: -71.06 },
      { lat: 42.36, lon: -71.07 },
      { lat: 42.3551, lon: -71.0656 },
    ];

    try {
      const valhalla = await routeWithValhalla(
        waypoints,
        { isOutAndBack: false, useHills: 0.5 },
        { timeoutMs: 12_000 }
      );
      expect(valhalla.routingProvider).toBe("valhalla");
      expect(valhalla.coordinates.length).toBeGreaterThan(20);
      expect(valhalla.distanceMeters).toBeGreaterThan(1500);
      expect(
        valhalla.coordinates.every(
          (c) => typeof c.ele === "number" && Number.isFinite(c.ele)
        )
      ).toBe(true);
    } catch (err) {
      if (!isTransientNetworkError(err)) {
        throw err;
      }
    }

    try {
      const brouter = await routeWithBRouter(
        waypoints,
        { bRouterProfile: "hiking-mountain" },
        { timeoutMs: 12_000 }
      );
      expect(brouter.routingProvider).toBe("brouter");
      expect(brouter.coordinates.length).toBeGreaterThan(20);
      expect(brouter.distanceMeters).toBeGreaterThan(1500);
      expect(
        brouter.coordinates.every(
          (c) => typeof c.ele === "number" && Number.isFinite(c.ele)
        )
      ).toBe(true);
    } catch (err) {
      if (!isTransientNetworkError(err)) {
        throw err;
      }
    }
  });

  it("generates ±15% distance routes with valid elevation & similarity for a 5K GPX target", async () => {
    const gpx = fs.readFileSync(path.join(fixturesDir, "sample-loop.gpx"), "utf8");
    const target = parseGpx(gpx);

    try {
      const result = await generateRoutes(
        {
          start: {
            lat: 42.3551,
            lon: -71.0656,
            displayName: "Boston Common, MA",
          },
          targetEvent: target,
          preferences: { routeType: "any", maxResults: 3 },
        },
        { timeBudgetMs: 22_000, timeoutMs: 10_000 }
      );

      expect(result.routes.length).toBeGreaterThanOrEqual(1);
      const top = result.routes[0];
      expect(isWithinDistanceTolerance(top.distanceMeters, target.distanceMeters)).toBe(
        true
      );
      expect(top.profile).toHaveLength(100);
      expect(top.comparisonSeries).toHaveLength(100);
      expect(top.similarity.overallScore).toBeGreaterThanOrEqual(0);
      expect(top.similarity.overallScore).toBeLessThanOrEqual(100);

      // Verify GPX export round-trips cleanly
      const exported = exportToGpx(top);
      const reparsed = parseGpx(exported);
      expect(reparsed.profile).toHaveLength(100);
      expect(reparsed.rawPoints?.length).toBeGreaterThan(10);
    } catch (err) {
      if (isTransientNetworkError(err)) {
        return;
      }
      throw err;
    }
  });

  it("generates ±15% distance routes for a 10K rolling target in Woodstock, VT", async () => {
    const profile = Array.from({ length: 100 }, (_, i) => {
      const normDist = i / 99;
      return {
        distMeters: normDist * 10_000,
        normDist,
        eleMeters: 215 + 45 * Math.sin(Math.PI * normDist),
      };
    });
    const target10k: TargetEventProfile = {
      id: "live-10k-target",
      name: "Woodstock 10K Rolling",
      sourceType: "synthetic",
      isEstimated: true,
      distanceMeters: 10_000,
      elevationGainMeters: 45,
      elevationLossMeters: 45,
      netElevationMeters: 0,
      minElevationMeters: 215,
      maxElevationMeters: 260,
      profile,
    };

    try {
      const result = await generateRoutes(
        {
          start: {
            lat: 43.6247,
            lon: -72.5189,
            displayName: "Woodstock, VT",
          },
          targetEvent: target10k,
          preferences: { routeType: "any", maxResults: 3 },
        },
        { timeBudgetMs: 16_000, timeoutMs: 7_000 }
      );

      expect(result.routes.length).toBeGreaterThanOrEqual(1);
      const best = result.routes[0];
      expect(
        isWithinDistanceTolerance(best.distanceMeters, target10k.distanceMeters)
      ).toBe(true);
      expect(best.profile).toHaveLength(100);
      expect(best.comparisonSeries).toHaveLength(100);
      expect(Number.isFinite(best.elevationGainMeters)).toBe(true);
      expect(Number.isFinite(best.similarity.overallScore)).toBe(true);
    } catch (err) {
      if (isTransientNetworkError(err)) {
        return;
      }
      throw err;
    }
  });
});

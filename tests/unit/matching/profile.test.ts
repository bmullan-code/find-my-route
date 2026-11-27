import { describe, expect, it } from "vitest";
import {
  alignComparisonSeries,
  buildCandidateProfileData,
  computeCumulativeDistances,
  DEM_DEADBAND_METERS,
  exportToGpx,
  normalizeProfileToCount,
  PROFILE_SAMPLE_COUNT,
  smoothElevationSamples,
} from "@/lib/matching/profile";
import { parseGpx } from "@/lib/parsers/gpx";
import {
  ElevationSample,
  EventImportError,
  GeoPoint,
  RouteCandidate,
} from "@/lib/types";

function makeFlatSamples(ele = 100, distMeters = 5000): ElevationSample[] {
  return Array.from({ length: PROFILE_SAMPLE_COUNT }, (_, i) => ({
    distMeters: (i / (PROFILE_SAMPLE_COUNT - 1)) * distMeters,
    normDist: i / (PROFILE_SAMPLE_COUNT - 1),
    eleMeters: ele,
  }));
}

describe("matching/profile", () => {
  it("computes cumulative distances starting at 0 and rejects invalid coordinates", () => {
    expect(computeCumulativeDistances([])).toEqual([]);

    const pts: GeoPoint[] = [
      { lat: 42.355, lon: -71.065, ele: 10 },
      { lat: 42.364, lon: -71.065, ele: 15 }, // ~1000m north
    ];
    const withDist = computeCumulativeDistances(pts);
    expect(withDist[0].distMeters).toBe(0);
    expect(withDist[1].distMeters).toBeGreaterThan(990);
    expect(withDist[1].distMeters).toBeLessThan(1015);

    expect(() =>
      computeCumulativeDistances([{ lat: 95, lon: 0 }])
    ).toThrow(EventImportError);
  });

  it("smoothElevationSamples preserves endpoints and reduces interior spikes", () => {
    const raw = [
      { distMeters: 0, eleMeters: 100 },
      { distMeters: 100, eleMeters: 120 },
      { distMeters: 200, eleMeters: 100 },
    ];
    const smoothed = smoothElevationSamples(raw, 1);
    expect(smoothed[0].eleMeters).toBe(100);
    expect(smoothed[2].eleMeters).toBe(100);
    expect(smoothed[1].eleMeters).toBe(110);

    // Zero passes or <3 points is a no-op
    expect(smoothElevationSamples(raw, 0)).toEqual(raw);
    expect(smoothElevationSamples(raw.slice(0, 2), 2)).toEqual(raw.slice(0, 2));
  });

  it("buildCandidateProfileData applies 2.5m DEM deadband on coarse or jittery DEM points while preserving real climbs", () => {
    // 60 points spaced ~100m apart with +/-1.5m DEM noise (total ~6km)
    // Note: parsers/geo auto-deadband would be 0m here because medianStep >= 25m,
    // so explicit DEM_DEADBAND_METERS = 2.5m is critical to suppress DEM noise.
    const noisyFlatTrack: GeoPoint[] = Array.from({ length: 60 }, (_, i) => ({
      lat: 42.35 + i * 0.0009,
      lon: -71.06,
      ele: 100 + (i % 2 === 0 ? 1.0 : -1.0),
    }));
    const flatData = buildCandidateProfileData(noisyFlatTrack);
    expect(DEM_DEADBAND_METERS).toBe(2.5);
    expect(flatData.profile).toHaveLength(100);
    expect(flatData.elevationGainMeters).toBe(0);
    expect(flatData.elevationLossMeters).toBe(0);

    // Real 40m hill with partial missing elevation values
    const hillTrack: GeoPoint[] = Array.from({ length: 41 }, (_, i) => {
      const ele =
        i === 10 || i === 30
          ? undefined
          : i <= 20
            ? 100 + i * 2
            : 140 - (i - 20) * 2;
      return {
        lat: 42.35 + i * 0.001,
        lon: -71.06,
        ele,
      };
    });
    const hillData = buildCandidateProfileData(hillTrack);
    expect(hillData.elevationGainMeters).toBeCloseTo(40, 1);
    expect(hillData.elevationLossMeters).toBeCloseTo(40, 1);
    expect(hillData.netElevationMeters).toBeCloseTo(0, 1);
    expect(hillData.profile).toHaveLength(100);
  });

  it("alignComparisonSeries aligns non-100-pt inputs, relative heights from e0, and independent distances", () => {
    const targetNonUniform: ElevationSample[] = [
      { distMeters: 0, normDist: 0, eleMeters: 200 },
      { distMeters: 2500, normDist: 0.5, eleMeters: 260 },
      { distMeters: 5000, normDist: 1, eleMeters: 220 },
    ];
    const candidateNonUniform: ElevationSample[] = [
      { distMeters: 0, normDist: 0, eleMeters: 20 },
      { distMeters: 2750, normDist: 0.5, eleMeters: 80 },
      { distMeters: 5500, normDist: 1, eleMeters: 40 },
    ];

    const series = alignComparisonSeries(
      targetNonUniform,
      candidateNonUniform,
      5000,
      5500
    );

    expect(series).toHaveLength(100);
    expect(series[0].normDistPercent).toBe(0);
    expect(series[99].normDistPercent).toBe(100);
    expect(series[0].targetRelEleMeters).toBe(0);
    expect(series[0].candidateRelEleMeters).toBe(0);
    expect(series[99].targetDistMeters).toBe(5000);
    expect(series[99].candidateDistMeters).toBe(5500);
    expect(series[99].targetRelEleMeters).toBeCloseTo(20, 4);
    expect(series[99].candidateRelEleMeters).toBeCloseTo(20, 4);
  });

  it("exportToGpx escapes XML special characters, handles missing <ele>, and round-trips through parseGpx", () => {
    const coords: GeoPoint[] = [
      { lat: 43.624, lon: -72.518, ele: 210.5 },
      { lat: 43.628, lon: -72.512, ele: undefined },
      { lat: 43.632, lon: -72.506, ele: Number.NaN },
      { lat: 43.636, lon: -72.5, ele: 235.25 },
    ];
    const profileData = buildCandidateProfileData([
      coords[0],
      { lat: coords[1].lat, lon: coords[1].lon, ele: 218.75 },
      { lat: coords[2].lat, lon: coords[2].lon, ele: 227.0 },
      coords[3],
    ]);

    const candidate: RouteCandidate = {
      id: "cand-1",
      name: `North & South <"Trail"> '5K'`,
      strategy: "loop",
      routingProvider: "valhalla",
      elevationProvider: "valhalla-height",
      distanceMeters: profileData.distanceMeters,
      durationSeconds: 1800,
      elevationGainMeters: profileData.elevationGainMeters,
      elevationLossMeters: profileData.elevationLossMeters,
      netElevationMeters: profileData.netElevationMeters,
      coordinates: coords,
      profile: makeFlatSamples(210, profileData.distanceMeters),
      comparisonSeries: [],
      similarity: {
        overallScore: 95,
        distanceScore: 98,
        elevationGainScore: 92,
        elevationLossScore: 92,
        shapeScore: 95,
        distanceDiffPercent: 1.2,
        gainDiffMeters: 3,
        lossDiffMeters: -2,
        rmseMeters: 1.5,
        correlation: 0.98,
      },
    };

    const gpxXml = exportToGpx(candidate);
    expect(gpxXml).toContain("&amp;");
    expect(gpxXml).toContain("&lt;");
    expect(gpxXml).toContain("&gt;");
    expect(gpxXml).toContain("&quot;");
    expect(gpxXml).toContain("&apos;");
    expect(gpxXml).toContain("<ele>210.50</ele>");
    expect(gpxXml).toContain("<ele>235.25</ele>");
    expect(gpxXml).not.toContain("NaN");

    // Must round-trip cleanly through M1 parseGpx()
    const reparsed = parseGpx(gpxXml);
    expect(reparsed.name).toBe(`North & South <"Trail"> '5K'`);
    expect(reparsed.rawPoints).toHaveLength(4);
    expect(reparsed.profile).toHaveLength(100);
    expect(reparsed.distanceMeters).toBeCloseTo(profileData.distanceMeters, 1);
    expect(reparsed.warnings?.some((w) => w.includes("Interpolated 2"))).toBe(
      true
    );
  });

  it("normalizeProfileToCount handles normDist-only, distMeters-only, and mixed valid samples without NaN", () => {
    const normOnly = [
      { normDist: 0, eleMeters: 10 },
      { normDist: 1, eleMeters: 30 },
    ] as unknown as ElevationSample[];
    const resNorm = normalizeProfileToCount(normOnly, 100);
    expect(resNorm).toHaveLength(100);
    expect(resNorm.every((p) => Number.isFinite(p.distMeters) && Number.isFinite(p.eleMeters))).toBe(
      true
    );
    expect(resNorm[0].eleMeters).toBeCloseTo(10, 4);
    expect(resNorm[99].eleMeters).toBeCloseTo(30, 4);

    const mixed = [
      { distMeters: 0, eleMeters: 10 },
      { normDist: 0.5, eleMeters: 50 },
      { distMeters: 5000, eleMeters: 10 },
    ] as unknown as ElevationSample[];
    const resMixed = normalizeProfileToCount(mixed, 100);
    expect(resMixed).toHaveLength(100);
    expect(resMixed.every((p) => Number.isFinite(p.distMeters) && Number.isFinite(p.eleMeters))).toBe(
      true
    );
    expect(resMixed[50].eleMeters).toBeGreaterThan(45);
  });
});

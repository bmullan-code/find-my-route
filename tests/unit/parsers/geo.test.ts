import { describe, expect, it } from "vitest";
import {
  buildTargetEventProfile,
  computeElevationMetrics,
  extractXmlText,
  haversineMeters,
  interpolateMissingElevations,
  isValidLatLon,
  resampleProfile,
  stripBom,
} from "@/lib/parsers/geo";
import { EventImportError } from "@/lib/types";

describe("geo helpers", () => {
  it("strips UTF-8 BOM only when present", () => {
    expect(stripBom("\uFEFFdistance,ele")).toBe("distance,ele");
    expect(stripBom("distance,ele")).toBe("distance,ele");
  });

  it("computes accurate haversine distance", () => {
    expect(haversineMeters(43.62, -72.52, 43.62, -72.52)).toBe(0);
    // 0.01 deg latitude near 43.62N is ~1111.95 m
    const d = haversineMeters(43.62, -72.52, 43.63, -72.52);
    expect(d).toBeGreaterThan(1105);
    expect(d).toBeLessThan(1120);
  });

  it("validates latitude and longitude bounds", () => {
    expect(isValidLatLon(43.62, -72.52)).toBe(true);
    expect(isValidLatLon(-90, 180)).toBe(true);
    expect(isValidLatLon(90.001, 0)).toBe(false);
    expect(isValidLatLon(0, -180.001)).toBe(false);
    expect(isValidLatLon(Number.NaN, 0)).toBe(false);
  });

  it("interpolates partial missing elevations and rejects all-missing", () => {
    const res = interpolateMissingElevations([
      undefined,
      100,
      undefined,
      undefined,
      130,
      undefined,
    ]);
    expect(res.missingCount).toBe(4);
    expect(res.elevations).toEqual([100, 100, 110, 120, 130, 130]);

    expect(() =>
      interpolateMissingElevations([undefined, undefined])
    ).toThrow(EventImportError);
  });

  it("resamples elevation profile to 100 uniform points from 0..1", () => {
    const profile = resampleProfile([
      { distMeters: 0, eleMeters: 100 },
      { distMeters: 500, eleMeters: 150 },
      { distMeters: 1000, eleMeters: 120 },
    ]);
    expect(profile).toHaveLength(100);
    expect(profile[0]).toEqual({ distMeters: 0, normDist: 0, eleMeters: 100 });
    expect(profile[99].normDist).toBe(1);
    expect(profile[99].distMeters).toBe(1000);
    expect(profile[99].eleMeters).toBe(120);
    // Monotonic distances
    for (let i = 1; i < profile.length; i++) {
      expect(profile[i].distMeters).toBeGreaterThan(profile[i - 1].distMeters);
    }
  });

  it("uses adaptive deadband: 0m for >=25m spaced profiles and 2.5m hysteresis for dense noisy GPS", () => {
    // 50m spaced pre-sampled profile (>50 points, median step 50m -> 0m deadband)
    const spaced = Array.from({ length: 60 }, (_, i) => ({
      distMeters: i * 50,
      eleMeters: i % 2 === 0 ? 100 : 101.5,
    }));
    const spacedMetrics = computeElevationMetrics(spaced);
    expect(spacedMetrics.elevationGainMeters).toBeGreaterThan(40);

    // Dense 10m spaced jittery GPS track (>50 points, median step 10m -> 2.5m hysteresis)
    const denseJitter = Array.from({ length: 80 }, (_, i) => ({
      distMeters: i * 10,
      eleMeters: 100 + (i % 2 === 0 ? 0.8 : -0.8),
    }));
    const denseMetrics = computeElevationMetrics(denseJitter);
    expect(denseMetrics.elevationGainMeters).toBe(0);
    expect(denseMetrics.elevationLossMeters).toBe(0);

    // Dense track with real 20m hill plus +/-0.9m noise (symmetric 0..80 -> 100..120..100)
    const denseHill = Array.from({ length: 81 }, (_, i) => {
      const base = i <= 40 ? 100 + i * 0.5 : 120 - (i - 40) * 0.5;
      const noise = i === 0 || i === 40 || i === 80 ? 0 : i % 2 === 0 ? 0.9 : -0.9;
      return { distMeters: i * 10, eleMeters: base + noise };
    });
    const hillMetrics = computeElevationMetrics(denseHill);
    expect(hillMetrics.elevationGainMeters).toBeCloseTo(20, 0);
    expect(hillMetrics.elevationLossMeters).toBeCloseTo(20, 0);
  });

  it("extracts text from XML scalar, attribute-wrapped, and array nodes", () => {
    expect(extractXmlText("  My Track  ")).toBe("My Track");
    expect(extractXmlText(125)).toBe("125");
    expect(extractXmlText("")).toBeUndefined();
    expect(extractXmlText("   ")).toBeUndefined();
    expect(extractXmlText({ "#text": "100", "@_unit": "m" })).toBe("100");
    expect(extractXmlText({ "@_unit": "m" })).toBeUndefined();
    expect(extractXmlText(["", { "#text": "Nested" }])).toBe("Nested");
  });

  it("interpolates across sample indices when totalDist <= 0 and samples.length > 1", () => {
    const profile = resampleProfile([
      { distMeters: 0, eleMeters: 100 },
      { distMeters: 0, eleMeters: 250 },
    ]);
    expect(profile).toHaveLength(100);
    expect(profile[0].eleMeters).toBe(100);
    expect(profile[0].distMeters).toBe(0);
    expect(profile[99].eleMeters).toBe(250);
    expect(profile[99].distMeters).toBe(0);
    for (let i = 1; i < profile.length; i++) {
      expect(profile[i].eleMeters).toBeGreaterThan(profile[i - 1].eleMeters);
      expect(profile[i].distMeters).toBe(0);
    }
  });

  it("rejects zero-distance or non-finite samples in buildTargetEventProfile with 422 EventImportError", () => {
    expect(() =>
      buildTargetEventProfile({
        name: "Zero Distance",
        sourceType: "gpx",
        isEstimated: false,
        samples: [
          { distMeters: 0, eleMeters: 100 },
          { distMeters: 0, eleMeters: 110 },
        ],
      })
    ).toThrowError(EventImportError);

    try {
      buildTargetEventProfile({
        name: "Zero Distance",
        sourceType: "gpx",
        isEstimated: false,
        samples: [
          { distMeters: 0, eleMeters: 100 },
          { distMeters: 0, eleMeters: 110 },
        ],
      });
      expect.unreachable("Should have thrown 422 EventImportError");
    } catch (err) {
      expect(err).toBeInstanceOf(EventImportError);
      const importErr = err as EventImportError;
      expect(importErr.status).toBe(422);
      expect(importErr.code).toBe("NO_TRACK_POINTS");
      expect(importErr.fallbackHint).toBeTruthy();
    }
  });
});

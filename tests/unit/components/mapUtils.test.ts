import { describe, expect, it } from "vitest";
import {
  computeRouteBounds,
  interpolateCoordAtNormDist,
  isValidCoordinate,
} from "@/components/mapUtils";
import type { GeoPoint } from "@/lib/types";

describe("mapUtils", () => {
  it("validates coordinate ranges", () => {
    expect(isValidCoordinate(42.36, -71.06)).toBe(true);
    expect(isValidCoordinate(90, 180)).toBe(true);
    expect(isValidCoordinate(-90, -180)).toBe(true);
    expect(isValidCoordinate(91, 0)).toBe(false);
    expect(isValidCoordinate(0, 181)).toBe(false);
    expect(isValidCoordinate(Number.NaN, 0)).toBe(false);
  });

  it("computes bounding box across start and candidate routes", () => {
    const start = { lat: 42.35, lon: -71.06 };
    const routes = [
      {
        coordinates: [
          { lat: 42.34, lon: -71.08 },
          { lat: 42.37, lon: -71.03 },
        ],
      },
      {
        coordinates: [{ lat: 42.36, lon: -71.1 }],
      },
    ];

    expect(computeRouteBounds(start, routes)).toEqual([
      [42.34, -71.1],
      [42.37, -71.03],
    ]);
  });

  it("returns null bounds when no valid coordinates exist", () => {
    expect(computeRouteBounds(null, [])).toBeNull();
    expect(
      computeRouteBounds({ lat: Number.NaN, lon: 0 }, [{ coordinates: [] }])
    ).toBeNull();
  });

  it("interpolates coordinate and elevation at normalized distance percent", () => {
    const coords: GeoPoint[] = [
      { lat: 42.0, lon: -71.0, ele: 10 },
      { lat: 42.0, lon: -70.98, ele: 30 },
    ];

    const startPt = interpolateCoordAtNormDist(coords, 0);
    expect(startPt?.lat).toBeCloseTo(42.0, 6);
    expect(startPt?.lon).toBeCloseTo(-71.0, 6);
    expect(startPt?.ele).toBeCloseTo(10, 4);

    const midPt = interpolateCoordAtNormDist(coords, 50);
    expect(midPt?.lat).toBeCloseTo(42.0, 6);
    expect(midPt?.lon).toBeCloseTo(-70.99, 4);
    expect(midPt?.ele).toBeCloseTo(20, 4);

    const endPt = interpolateCoordAtNormDist(coords, 150);
    expect(endPt?.lon).toBeCloseTo(-70.98, 6);
    expect(endPt?.ele).toBeCloseTo(30, 4);
  });

  it("handles empty, single-point, and zero-distance coordinates", () => {
    expect(interpolateCoordAtNormDist([], 50)).toBeNull();

    const single = interpolateCoordAtNormDist(
      [{ lat: 43.1, lon: -72.5, ele: 100 }],
      50
    );
    expect(single).toEqual({ lat: 43.1, lon: -72.5, ele: 100 });

    const duplicatePts = interpolateCoordAtNormDist(
      [
        { lat: 43.1, lon: -72.5, ele: 100 },
        { lat: 43.1, lon: -72.5, ele: 120 },
      ],
      50
    );
    expect(duplicatePts?.lat).toBe(43.1);
    expect(duplicatePts?.ele).toBeCloseTo(110, 4);
  });
});

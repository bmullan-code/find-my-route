import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseGpx } from "@/lib/parsers/gpx";
import { EventImportError } from "@/lib/types";

const fixturesDir = path.resolve(process.cwd(), "tests/fixtures");

describe("parseGpx", () => {
  it("parses GPX 1.1 track loop accurately", () => {
    const gpx = fs.readFileSync(path.join(fixturesDir, "sample-loop.gpx"), "utf8");
    const event = parseGpx(gpx);

    expect(event.sourceType).toBe("gpx");
    expect(event.name).toBe("Woodstock 5K Rolling Loop");
    expect(event.isEstimated).toBe(false);
    expect(event.distanceMeters).toBeGreaterThan(3800);
    expect(event.distanceMeters).toBeLessThan(4300);
    expect(event.elevationGainMeters).toBeCloseTo(46, 1);
    expect(event.elevationLossMeters).toBeCloseTo(46, 1);
    expect(event.netElevationMeters).toBeCloseTo(0, 1);
    expect(event.minElevationMeters).toBe(210);
    expect(event.maxElevationMeters).toBe(250);
    expect(event.profile).toHaveLength(100);
    expect(event.profile[0].normDist).toBe(0);
    expect(event.profile[99].normDist).toBe(1);
    expect(event.rawPoints).toHaveLength(9);
  });

  it("falls back to <rtept> when <trk> is absent", () => {
    const gpx = fs.readFileSync(path.join(fixturesDir, "sample-route.gpx"), "utf8");
    const event = parseGpx(gpx);

    expect(event.name).toBe("River Valley Out-and-Back");
    expect(event.distanceMeters).toBeGreaterThan(1200);
    expect(event.elevationGainMeters).toBeCloseTo(15, 1);
    expect(event.elevationLossMeters).toBeCloseTo(10, 1);
    expect(event.warnings).toContain("Parsed GPX route (<rtept>) points");
  });

  it("falls back to <wpt> when <trk> and <rte> are absent", () => {
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>
      <gpx version="1.1">
        <wpt lat="43.62" lon="-72.52"><ele>200</ele></wpt>
        <wpt lat="43.63" lon="-72.52"><ele>230</ele></wpt>
      </gpx>`;
    const event = parseGpx(gpx);
    expect(event.distanceMeters).toBeGreaterThan(1100);
    expect(event.elevationGainMeters).toBe(30);
    expect(event.warnings).toContain("Parsed GPX waypoints (<wpt>) points");
  });

  it("excludes inter-segment teleport gaps and interpolates partial missing <ele>", () => {
    const gpx = fs.readFileSync(path.join(fixturesDir, "sample-multiseg.gpx"), "utf8");
    const event = parseGpx(gpx);

    // Each segment is 0.0045 deg lat (~500m), total ~1000m (NOT ~2700m across gap)
    expect(event.distanceMeters).toBeGreaterThan(950);
    expect(event.distanceMeters).toBeLessThan(1050);
    expect(event.elevationGainMeters).toBeCloseTo(24, 1);
    expect(event.warnings).toContain(
      "Multiple track segments detected; inter-segment gaps excluded from total distance"
    );
    expect(event.warnings).toContain("Interpolated 1 missing <ele> values");
  });

  it("rejects malformed XML, invalid coordinates, and missing all elevation", () => {
    expect(() => parseGpx("<gpx><trk></gpx>")).toThrow(EventImportError);

    try {
      parseGpx(
        `<gpx version="1.1"><trk><trkseg>
          <trkpt lat="95" lon="-72.5"><ele>100</ele></trkpt>
          <trkpt lat="43.6" lon="-72.5"><ele>110</ele></trkpt>
        </trkseg></trk></gpx>`
      );
      expect.unreachable("Should have thrown INVALID_COORDINATES");
    } catch (err) {
      expect(err).toBeInstanceOf(EventImportError);
      expect((err as EventImportError).code).toBe("INVALID_COORDINATES");
    }

    try {
      parseGpx(
        `<gpx version="1.1"><trk><trkseg>
          <trkpt lat="43.60" lon="-72.50" />
          <trkpt lat="43.61" lon="-72.50" />
        </trkseg></trk></gpx>`
      );
      expect.unreachable("Should have thrown NO_ELEVATION_DATA");
    } catch (err) {
      expect(err).toBeInstanceOf(EventImportError);
      expect((err as EventImportError).code).toBe("NO_ELEVATION_DATA");
    }
  });

  it("extracts XML attributes on <ele> and <name>, skips empty metadata name, and prioritizes options.name", () => {
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>
      <gpx version="1.1">
        <metadata><name></name></metadata>
        <trk>
          <name xml:lang="en">My Track</name>
          <trkseg>
            <trkpt lat="43.60" lon="-72.50"><ele unit="m">100</ele></trkpt>
            <trkpt lat="43.61" lon="-72.50"><ele unit="m">140</ele></trkpt>
          </trkseg>
        </trk>
      </gpx>`;
    const event = parseGpx(gpx);
    expect(event.name).toBe("My Track");
    expect(event.elevationGainMeters).toBe(40);
    expect(event.distanceMeters).toBeGreaterThan(1100);

    const overridden = parseGpx(gpx, { name: "  Override Track  " });
    expect(overridden.name).toBe("Override Track");

    const rteGpx = `<?xml version="1.0" encoding="UTF-8"?>
      <gpx version="1.1">
        <metadata><name>   </name></metadata>
        <rte>
          <name xml:lang="en">Fallback Route Name</name>
          <rtept lat="43.60" lon="-72.50"><ele>100</ele></rtept>
          <rtept lat="43.61" lon="-72.50"><ele>110</ele></rtept>
        </rte>
      </gpx>`;
    expect(parseGpx(rteGpx).name).toBe("Fallback Route Name");
  });

  it("applies 2.5m DEM deadband on >50-point GPX tracks at ~50m spacing while honoring explicit override", () => {
    // 101 points spaced ~50m apart (~0.00045 deg lat per step) alternating 10m and 11m
    const pts = Array.from({ length: 101 }, (_, i) => {
      const lat = (43.6 + i * 0.00045).toFixed(6);
      const ele = i % 2 === 0 ? 10 : 11;
      return `<trkpt lat="${lat}" lon="-72.500000"><ele>${ele}</ele></trkpt>`;
    }).join("\n");
    const noisyGpx = `<?xml version="1.0" encoding="UTF-8"?>
      <gpx version="1.1"><trk><name>Noisy DEM</name><trkseg>${pts}</trkseg></trk></gpx>`;

    const smoothed = parseGpx(noisyGpx);
    expect(smoothed.distanceMeters).toBeGreaterThan(4800);
    expect(smoothed.elevationGainMeters).toBe(0);
    expect(smoothed.elevationLossMeters).toBe(0);

    const raw = parseGpx(noisyGpx, { deadbandMeters: 0 });
    expect(raw.elevationGainMeters).toBe(50);
    expect(raw.elevationLossMeters).toBe(50);
  });

  it("rejects zero-distance GPX tracks with duplicate coordinates with 422 EventImportError", () => {
    const duplicatePts = Array.from(
      { length: 5 },
      () => `<trkpt lat="42.3600" lon="-71.0600"><ele>10</ele></trkpt>`
    ).join("\n");
    const zeroDistGpx = `<?xml version="1.0" encoding="UTF-8"?>
      <gpx version="1.1"><trk><name>Zero Dist</name><trkseg>${duplicatePts}</trkseg></trk></gpx>`;

    try {
      parseGpx(zeroDistGpx);
      expect.unreachable("Expected 422 EventImportError for zero-distance GPX");
    } catch (err) {
      expect(err).toBeInstanceOf(EventImportError);
      expect((err as EventImportError).status).toBe(422);
    }
  });
});

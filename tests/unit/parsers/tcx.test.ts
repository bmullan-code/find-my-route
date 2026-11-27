import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseTcx } from "@/lib/parsers/tcx";
import { EventImportError } from "@/lib/types";

const fixturesDir = path.resolve(process.cwd(), "tests/fixtures");

describe("parseTcx", () => {
  it("parses TCX <Course> trackpoints", () => {
    const tcx = fs.readFileSync(path.join(fixturesDir, "sample-course.tcx"), "utf8");
    const event = parseTcx(tcx);

    expect(event.sourceType).toBe("tcx");
    expect(event.name).toBe("Quechee Ridge Course");
    expect(event.distanceMeters).toBeGreaterThan(1100);
    expect(event.distanceMeters).toBeLessThan(1125);
    expect(event.elevationGainMeters).toBeCloseTo(30, 1);
    expect(event.elevationLossMeters).toBeCloseTo(15, 1);
    expect(event.netElevationMeters).toBeCloseTo(15, 1);
    expect(event.profile).toHaveLength(100);
    expect(event.rawPoints).toHaveLength(3);
  });

  it("accumulates monotonic distance across multi-lap <DistanceMeters> resets and handles missing <Position>", () => {
    const tcx = fs.readFileSync(
      path.join(fixturesDir, "sample-activity-laps.tcx"),
      "utf8"
    );
    const event = parseTcx(tcx);

    expect(event.distanceMeters).toBeCloseTo(2001.5, 0);
    expect(event.elevationGainMeters).toBeCloseTo(25, 1);
    expect(event.elevationLossMeters).toBeCloseTo(15, 1);
    expect(event.rawPoints).toHaveLength(3);
    expect(event.warnings).toContain(
      "Detected <DistanceMeters> lap reset; accumulated continuous total distance"
    );
  });

  it("throws NO_ELEVATION_DATA when all <AltitudeMeters> are absent", () => {
    const tcx = `<?xml version="1.0" encoding="UTF-8"?>
      <TrainingCenterDatabase>
        <Courses><Course><Name>NoEle</Name><Track>
          <Trackpoint><DistanceMeters>0</DistanceMeters></Trackpoint>
          <Trackpoint><DistanceMeters>500</DistanceMeters></Trackpoint>
        </Track></Course></Courses>
      </TrainingCenterDatabase>`;
    try {
      parseTcx(tcx);
      expect.unreachable("Expected NO_ELEVATION_DATA");
    } catch (err) {
      expect(err).toBeInstanceOf(EventImportError);
      expect((err as EventImportError).code).toBe("NO_ELEVATION_DATA");
    }
  });

  it("preserves prevPos across paused <Trackpoint>s without double-counting tunnel <DistanceMeters>", () => {
    const pausedTcx = `<?xml version="1.0" encoding="UTF-8"?>
      <TrainingCenterDatabase>
        <Courses><Course><Name>Paused Course</Name><Track>
          <Trackpoint>
            <Position><LatitudeDegrees>43.600</LatitudeDegrees><LongitudeDegrees>-72.500</LongitudeDegrees></Position>
            <AltitudeMeters>100</AltitudeMeters>
          </Trackpoint>
          <Trackpoint>
            <AltitudeMeters>105</AltitudeMeters>
          </Trackpoint>
          <Trackpoint>
            <Position><LatitudeDegrees>43.610</LatitudeDegrees><LongitudeDegrees>-72.500</LongitudeDegrees></Position>
            <AltitudeMeters>110</AltitudeMeters>
          </Trackpoint>
        </Track></Course></Courses>
      </TrainingCenterDatabase>`;
    const pausedEvent = parseTcx(pausedTcx);
    expect(pausedEvent.distanceMeters).toBeGreaterThan(1100);
    expect(pausedEvent.distanceMeters).toBeLessThan(1125);

    const tunnelTcx = `<?xml version="1.0" encoding="UTF-8"?>
      <TrainingCenterDatabase>
        <Activities><Activity><Id>Tunnel Run</Id><Lap><Track>
          <Trackpoint>
            <Position><LatitudeDegrees>43.600</LatitudeDegrees><LongitudeDegrees>-72.500</LongitudeDegrees></Position>
            <DistanceMeters>0</DistanceMeters>
            <AltitudeMeters>100</AltitudeMeters>
          </Trackpoint>
          <Trackpoint>
            <DistanceMeters>500</DistanceMeters>
            <AltitudeMeters>105</AltitudeMeters>
          </Trackpoint>
          <Trackpoint>
            <Position><LatitudeDegrees>43.610</LatitudeDegrees><LongitudeDegrees>-72.500</LongitudeDegrees></Position>
            <DistanceMeters>1112</DistanceMeters>
            <AltitudeMeters>110</AltitudeMeters>
          </Trackpoint>
        </Track></Lap></Activity></Activities>
      </TrainingCenterDatabase>`;
    const tunnelEvent = parseTcx(tunnelTcx);
    expect(tunnelEvent.distanceMeters).toBeCloseTo(1112, 0);
  });

  it("extracts XML attributes, skips empty <Course><Name>, and respects options.name override", () => {
    const tcx = `<?xml version="1.0" encoding="UTF-8"?>
      <TrainingCenterDatabase>
        <Courses><Course><Name xml:lang="en">My Course</Name><Track>
          <Trackpoint>
            <DistanceMeters unit="m">0</DistanceMeters>
            <AltitudeMeters unit="m">100</AltitudeMeters>
          </Trackpoint>
          <Trackpoint>
            <DistanceMeters unit="m">1000</DistanceMeters>
            <AltitudeMeters unit="m">130</AltitudeMeters>
          </Trackpoint>
        </Track></Course></Courses>
      </TrainingCenterDatabase>`;
    const parsed = parseTcx(tcx);
    expect(parsed.name).toBe("My Course");
    expect(parsed.distanceMeters).toBe(1000);
    expect(parsed.elevationGainMeters).toBe(30);

    const overridden = parseTcx(tcx, { name: "  Custom TCX  " });
    expect(overridden.name).toBe("Custom TCX");

    const emptyNameTcx = `<?xml version="1.0" encoding="UTF-8"?>
      <TrainingCenterDatabase>
        <Courses><Course><Name></Name><Track>
          <Trackpoint><DistanceMeters>0</DistanceMeters><AltitudeMeters>100</AltitudeMeters></Trackpoint>
          <Trackpoint><DistanceMeters>500</DistanceMeters><AltitudeMeters>120</AltitudeMeters></Trackpoint>
        </Track></Course></Courses>
      </TrainingCenterDatabase>`;
    expect(parseTcx(emptyNameTcx).name).toBe("TCX Route");
  });

  it("applies 2.5m DEM deadband on >50-point TCX tracks at 50m spacing", () => {
    const tps = Array.from({ length: 101 }, (_, i) => {
      const dist = i * 50;
      const ele = i % 2 === 0 ? 10 : 11;
      return `<Trackpoint><DistanceMeters>${dist}</DistanceMeters><AltitudeMeters>${ele}</AltitudeMeters></Trackpoint>`;
    }).join("\n");
    const noisyTcx = `<?xml version="1.0" encoding="UTF-8"?>
      <TrainingCenterDatabase>
        <Courses><Course><Name>Noisy TCX</Name><Track>${tps}</Track></Course></Courses>
      </TrainingCenterDatabase>`;

    const smoothed = parseTcx(noisyTcx);
    expect(smoothed.distanceMeters).toBe(5000);
    expect(smoothed.elevationGainMeters).toBe(0);
    expect(smoothed.elevationLossMeters).toBe(0);
  });

  it("rejects TCX trackpoints missing both <Position> and <DistanceMeters> with 422 EventImportError", () => {
    const noDistTcx = `<?xml version="1.0" encoding="UTF-8"?>
      <TrainingCenterDatabase>
        <Activities><Activity><Id>NoDist</Id><Lap><Track>
          <Trackpoint><AltitudeMeters>100</AltitudeMeters></Trackpoint>
          <Trackpoint><AltitudeMeters>110</AltitudeMeters></Trackpoint>
        </Track></Lap></Activity></Activities>
      </TrainingCenterDatabase>`;

    try {
      parseTcx(noDistTcx);
      expect.unreachable("Expected 422 EventImportError for zero-distance TCX");
    } catch (err) {
      expect(err).toBeInstanceOf(EventImportError);
      const importErr = err as EventImportError;
      expect(importErr.status).toBe(422);
      expect(importErr.code).toBe("NO_TRACK_POINTS");
    }
  });
});

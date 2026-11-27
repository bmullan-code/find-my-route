import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseCsv } from "@/lib/parsers/csv";
import { EventImportError } from "@/lib/types";

const fixturesDir = path.resolve(process.cwd(), "tests/fixtures");

describe("parseCsv", () => {
  it("parses distance_mi,elevation_ft with UTF-8 BOM, CRLF, and comments", () => {
    const raw = fs.readFileSync(
      path.join(fixturesDir, "sample-dist-ele.csv"),
      "utf8"
    );
    const withBomAndCrLf = "\uFEFF" + raw.replace(/\n/g, "\r\n");
    const event = parseCsv(withBomAndCrLf);

    expect(event.sourceType).toBe("csv");
    expect(event.distanceMeters).toBeCloseTo(3 * 1609.344, 1);
    // +20ft, -40ft, +30ft => +50ft gain, -40ft loss, +10ft net
    expect(event.elevationGainMeters).toBeCloseTo(50 * 0.3048, 2);
    expect(event.elevationLossMeters).toBeCloseTo(40 * 0.3048, 2);
    expect(event.netElevationMeters).toBeCloseTo(10 * 0.3048, 2);
    expect(event.profile).toHaveLength(100);
  });

  it("parses semicolon-delimited lat;lon;elevation_m CSV and populates rawPoints", () => {
    const csv = fs.readFileSync(path.join(fixturesDir, "sample-gps.csv"), "utf8");
    const event = parseCsv(csv);

    expect(event.rawPoints).toHaveLength(3);
    expect(event.distanceMeters).toBeGreaterThan(980);
    expect(event.distanceMeters).toBeLessThan(1020);
    expect(event.elevationGainMeters).toBeCloseTo(15, 1);
    expect(event.elevationLossMeters).toBeCloseTo(10, 1);
  });

  it("parses headerless 2-column CSV with unit assumption warning and explicit overrides", () => {
    const csv = "0,100\n1,120\n2,110";
    const autoEvent = parseCsv(csv);
    expect(autoEvent.distanceMeters).toBe(2000);
    expect(autoEvent.warnings?.[0]).toContain("assumed km");

    const overrideEvent = parseCsv(csv, {
      distanceUnit: "mi",
      elevationUnit: "ft",
    });
    expect(overrideEvent.distanceMeters).toBeCloseTo(2 * 1609.344, 1);
    expect(overrideEvent.elevationGainMeters).toBeCloseTo(20 * 0.3048, 2);
  });

  it("handles quoted fields, unsorted rows, and NULL cells", () => {
    const csv = `distance_m,elevation_m
"1,000",220
0,200
500,NULL`;
    const event = parseCsv(csv);
    expect(event.distanceMeters).toBe(1000);
    expect(event.elevationGainMeters).toBe(20);
    expect(event.warnings).toContain("Unsorted CSV rows were sorted by distance");
    expect(event.warnings).toContain("Interpolated 1 missing elevation values");
  });

  it("rejects negative distances and fewer than 2 valid rows", () => {
    expect(() => parseCsv("distance_m,elevation_m\n-10,100\n100,110")).toThrow(
      EventImportError
    );
    expect(() => parseCsv("distance_m,elevation_m\n0,100")).toThrow(
      EventImportError
    );
  });

  it("detects camelCase and concatenated unit headers without false-matching distanceMin", () => {
    const miFt = parseCsv("distanceMi,eleFt\n0,100\n2,200");
    expect(miFt.distanceMeters).toBeCloseTo(2 * 1609.344, 2);
    expect(miFt.elevationGainMeters).toBeCloseTo(100 * 0.3048, 2);

    const kmFt = parseCsv("distanceKm,elevationFt\n0,0\n5,100");
    expect(kmFt.distanceMeters).toBeCloseTo(5000, 2);
    expect(kmFt.elevationGainMeters).toBeCloseTo(100 * 0.3048, 2);

    const distMiEleFeet = parseCsv("distMi,elevationFeet\n0,0\n1,50");
    expect(distMiEleFeet.distanceMeters).toBeCloseTo(1609.344, 2);
    expect(distMiEleFeet.elevationGainMeters).toBeCloseTo(50 * 0.3048, 2);

    const distKmAltFt = parseCsv("distKm,altFt\n0,10\n3,110");
    expect(distKmAltFt.distanceMeters).toBeCloseTo(3000, 2);
    expect(distKmAltFt.elevationGainMeters).toBeCloseTo(100 * 0.3048, 2);

    const distMin = parseCsv("distanceMin,elevation_m\n0,100\n500,150");
    expect(distMin.distanceMeters).toBe(500);
    expect(distMin.elevationGainMeters).toBe(50);
  });

  it("prevents prefix hijacking on district/element/alt_id headers", () => {
    const event1 = parseCsv(
      "district,distance_m,element,elevation_m\n1,0,99,100\n1,1000,99,150"
    );
    expect(event1.distanceMeters).toBe(1000);
    expect(event1.elevationGainMeters).toBe(50);

    const event2 = parseCsv(
      "alt_id,ele_notes,elevation_m,dist_id,distance_km\n7,flat,100,1,0\n8,climb,180,2,4"
    );
    expect(event2.distanceMeters).toBe(4000);
    expect(event2.elevationGainMeters).toBe(80);
  });

  it("parses headerless 3-column (dist_km, ele_m, hr) with zero and non-zero starts", () => {
    const zeroStart = parseCsv("0,100,140\n5,150,155\n10,120,160");
    expect(zeroStart.distanceMeters).toBe(10000);
    expect(zeroStart.rawPoints).toBeUndefined();
    expect(zeroStart.warnings?.some((w) => w.includes("assumed km"))).toBe(true);

    const nonZeroStart = parseCsv("0.5,100,140\n5.0,150,155\n10.0,120,160");
    expect(nonZeroStart.distanceMeters).toBe(9500);
    expect(nonZeroStart.rawPoints).toBeUndefined();
    expect(nonZeroStart.warnings?.some((w) => w.includes("assumed km"))).toBe(true);
  });

  it("handles headerless row-0 N/A and NULL values without forcing header mode", () => {
    const event = parseCsv("0,N/A\n500,120\n1000,150");
    expect(event.distanceMeters).toBe(1000);
    expect(event.elevationGainMeters).toBe(30);
    expect(event.warnings).toContain("Interpolated 1 missing elevation values");
  });
});

import { describe, expect, it } from "vitest";
import {
  distanceToUnit,
  elevationToUnit,
  formatDistance,
  formatDuration,
  formatElevation,
  formatLocationProvider,
  formatSignedElevation,
  formatSignedPercent,
  formatStrategyLabel,
  isSafeHttpUrl,
  sanitizeFilename,
} from "@/components/formatUtils";

describe("formatUtils", () => {
  it("converts and formats distances in km and mi", () => {
    expect(distanceToUnit(10000, "km")).toBeCloseTo(10, 5);
    expect(distanceToUnit(1609.344, "mi")).toBeCloseTo(1, 5);
    expect(distanceToUnit(Number.NaN, "km")).toBe(0);

    expect(formatDistance(21097.5, "km")).toBe("21.10 km");
    expect(formatDistance(21097.5, "mi")).toBe("13.11 mi");
  });

  it("converts and formats elevations in m and ft", () => {
    expect(elevationToUnit(304.8, "mi")).toBeCloseTo(1000, 3);
    expect(elevationToUnit(500, "km")).toBe(500);
    expect(elevationToUnit(Number.POSITIVE_INFINITY, "mi")).toBe(0);

    expect(formatElevation(350.4, "km")).toBe("350 m");
    expect(formatElevation(304.8, "mi")).toBe("1000 ft");
    expect(formatElevation(-0.1, "km")).toBe("0 m");
  });

  it("formats signed elevations and percentages", () => {
    expect(formatSignedElevation(120, "km")).toBe("+120 m");
    expect(formatSignedElevation(-45, "km")).toBe("-45 m");
    expect(formatSignedElevation(0, "mi")).toBe("0 ft");

    expect(formatSignedPercent(4.26)).toBe("+4.3%");
    expect(formatSignedPercent(-8.12)).toBe("-8.1%");
    expect(formatSignedPercent(-0.01)).toBe("+0.0%");
    expect(formatSignedPercent(Number.NaN)).toBe("0.0%");
  });

  it("formats durations cleanly", () => {
    expect(formatDuration(0)).toBe("0m");
    expect(formatDuration(-30)).toBe("0m");
    expect(formatDuration(1500)).toBe("25m");
    expect(formatDuration(5400)).toBe("1h 30m");
    expect(formatDuration(7200)).toBe("2h 0m");
  });

  it("sanitizes GPX filenames safely", () => {
    expect(sanitizeFilename("Covered Bridges Half Marathon!")).toBe(
      "covered-bridges-half-marathon.gpx"
    );
    expect(sanitizeFilename("../../etc/passwd")).toBe("etc-passwd.gpx");
    expect(sanitizeFilename("   ---   ")).toBe("route.gpx");
    expect(sanitizeFilename("a".repeat(120))).toHaveLength(84); // 80 + ".gpx"
  });

  it("validates http/https URLs strictly to prevent javascript/data XSS", () => {
    expect(isSafeHttpUrl("https://www.halfmarathons.net/races/test")).toBe(
      true
    );
    expect(isSafeHttpUrl("http://example.com/course")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("data:text/html,<script>alert(1)</script>")).toBe(
      false
    );
    expect(isSafeHttpUrl("ftp://example.com/file.gpx")).toBe(false);
    expect(isSafeHttpUrl("")).toBe(false);
    expect(isSafeHttpUrl(undefined)).toBe(false);
  });

  it("formats strategy and location provider labels", () => {
    expect(formatStrategyLabel("loop")).toBe("Loop");
    expect(formatStrategyLabel("out-and-back")).toBe("Out & Back");
    expect(formatStrategyLabel("directional")).toBe("Directional");

    expect(formatLocationProvider("coordinates")).toBe("Direct Coordinates");
    expect(formatLocationProvider("photon")).toBe("Photon");
    expect(formatLocationProvider("nominatim")).toBe("Nominatim");
  });
});

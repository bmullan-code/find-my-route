import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  importEventFromHtml,
  importEventFromUrl,
  UrlImportError,
} from "@/lib/parsers/urlImporter";

const fixturesDir = path.resolve(process.cwd(), "tests/fixtures");

describe("live URL import integration", () => {
  it("imports live RunningAHEAD Covered Bridges map URL with exact gain/loss", async () => {
    try {
      const event = await importEventFromUrl(
        "https://www.runningahead.com/scripts/maps/f61f036d74ee45f1867d04b5298f4e6d?unit=mi&map=roadmap"
      );
      expect(event.distanceMeters).toBe(21200);
      expect(event.elevationGainMeters).toBeCloseTo(194.97, 1);
      expect(event.elevationLossMeters).toBeCloseTo(253.2, 1);
      expect(event.netElevationMeters).toBeCloseTo(-58.23, 1);
      expect(event.rawPoints).toHaveLength(148);
      expect(event.profile).toHaveLength(100);
      expect(event.isEstimated).toBe(false);
    } catch (err) {
      if (err instanceof UrlImportError && err.code === "UNREACHABLE") {
        // Offline/transient network environment fallback check
        const raHtml = fs.readFileSync(
          path.join(fixturesDir, "runningahead-covered-bridges.html"),
          "utf8"
        );
        const fallbackEvent = await importEventFromHtml(raHtml);
        expect(fallbackEvent.distanceMeters).toBe(21200);
        expect(fallbackEvent.elevationGainMeters).toBeCloseTo(194.97, 1);
        return;
      }
      throw err;
    }
  });

  it("imports Covered Bridges Half Marathon page or returns structured fallbackHint on Cloudflare block", async () => {
    try {
      const event = await importEventFromUrl(
        "https://www.halfmarathons.net/races/covered-bridges-half-marathon/"
      );
      expect(event.name).toContain("Covered Bridges");
      expect(event.distanceMeters).toBe(21200);
      expect(event.elevationGainMeters).toBeCloseTo(194.97, 1);
      expect(event.elevationLossMeters).toBeCloseTo(253.2, 1);
      expect(event.rawPoints).toHaveLength(148);
      expect(event.isEstimated).toBe(false);
    } catch (err) {
      expect(err).toBeInstanceOf(UrlImportError);
      const uErr = err as UrlImportError;
      expect(["HTTP_ERROR", "UNREACHABLE"]).toContain(uErr.code);
      expect(uErr.fallbackHint).toBeTruthy();
    }
  });

  it("returns NO_ROUTE_DATA_FOUND for Google Drive viewer URL", async () => {
    try {
      await importEventFromUrl(
        "https://drive.google.com/file/d/1U5CxO_0769VPGFKg4IOdtECtpqrTzxDB/view"
      );
      expect.unreachable("Google Drive /view HTML should not yield route data");
    } catch (err) {
      expect(err).toBeInstanceOf(UrlImportError);
      const uErr = err as UrlImportError;
      expect(["NO_ROUTE_DATA_FOUND", "HTTP_ERROR", "UNREACHABLE"]).toContain(
        uErr.code
      );
      expect(uErr.fallbackHint).toBeTruthy();
    }
  });
});

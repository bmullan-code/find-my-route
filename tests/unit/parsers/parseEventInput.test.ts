import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseEventInput } from "@/lib/parsers";
import { EventImportError } from "@/lib/types";

const fixturesDir = path.resolve(process.cwd(), "tests/fixtures");

describe("parseEventInput", () => {
  it("auto-detects GPX, TCX, and CSV without filename or format hint", () => {
    const gpx = fs.readFileSync(path.join(fixturesDir, "sample-loop.gpx"), "utf8");
    const tcx = fs.readFileSync(path.join(fixturesDir, "sample-course.tcx"), "utf8");
    const csv = fs.readFileSync(path.join(fixturesDir, "sample-gps.csv"), "utf8");

    expect(parseEventInput(gpx).sourceType).toBe("gpx");
    expect(parseEventInput(tcx).sourceType).toBe("tcx");
    expect(parseEventInput(csv).sourceType).toBe("csv");
  });

  it("rejects empty or unrecognized text with EventImportError", () => {
    expect(() => parseEventInput("   ")).toThrow(EventImportError);
    expect(() => parseEventInput("just some plain text without delimiters")).toThrow(
      EventImportError
    );
  });
});

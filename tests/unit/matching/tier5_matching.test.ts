import { describe, expect, it } from "vitest";
import {
  buildCandidateProfileData,
  normalizeProfileToCount,
  PROFILE_SAMPLE_COUNT,
} from "@/lib/matching/profile";
import {
  isWithinDistanceTolerance,
  scoreRouteSimilarity,
} from "@/lib/matching/similarity";
import { ElevationSample, EventImportError, TargetEventProfile } from "@/lib/types";

function makeTarget(
  distanceMeters = 5000,
  profileOverride?: ElevationSample[]
): TargetEventProfile {
  const profile: ElevationSample[] =
    profileOverride ??
    Array.from({ length: PROFILE_SAMPLE_COUNT }, (_, i) => {
      const normDist = i / (PROFILE_SAMPLE_COUNT - 1);
      return {
        distMeters: normDist * distanceMeters,
        normDist,
        eleMeters: 100 + 20 * Math.sin(Math.PI * normDist),
      };
    });

  return {
    id: "t5-target",
    name: "Tier 5 Target",
    sourceType: "gpx",
    isEstimated: false,
    distanceMeters,
    elevationGainMeters: 20,
    elevationLossMeters: 20,
    netElevationMeters: 0,
    minElevationMeters: 100,
    maxElevationMeters: 120,
    profile,
  };
}

describe("Tier 5 Adversarial Matching Coverage (Gap 6)", () => {
  it("throws 422 NO_TRACK_POINTS for empty input in buildCandidateProfileData and normalizeProfileToCount", () => {
    try {
      buildCandidateProfileData([]);
      expect.unreachable("Expected 422 NO_TRACK_POINTS");
    } catch (err) {
      expect(err).toBeInstanceOf(EventImportError);
      expect((err as EventImportError).status).toBe(422);
      expect((err as EventImportError).code).toBe("NO_TRACK_POINTS");
    }

    try {
      normalizeProfileToCount([]);
      expect.unreachable("Expected 422 NO_TRACK_POINTS");
    } catch (err) {
      expect(err).toBeInstanceOf(EventImportError);
      expect((err as EventImportError).status).toBe(422);
      expect((err as EventImportError).code).toBe("NO_TRACK_POINTS");
    }
  });

  it("handles distanceMeters <= 0 in scoreRouteSimilarity without NaN", () => {
    const target = makeTarget(0);
    const sameZero = scoreRouteSimilarity(target, target.profile, 0, 20, 20);
    expect(sameZero.distanceScore).toBe(100);
    expect(sameZero.distanceDiffPercent).toBe(0);
    expect(Number.isFinite(sameZero.overallScore)).toBe(true);

    const nonZeroCand = scoreRouteSimilarity(target, target.profile, 500, 20, 20);
    expect(nonZeroCand.distanceScore).toBe(0);
    expect(nonZeroCand.distanceDiffPercent).toBe(100);
    expect(Number.isFinite(nonZeroCand.overallScore)).toBe(true);
  });

  it("guards NaN and Infinity elevation samples in scoreRouteSimilarity so rmseMeters and correlation never become NaN", () => {
    const target = makeTarget(5000);
    const corruptProfile = target.profile.map((pt, idx) =>
      idx === 42
        ? { ...pt, eleMeters: Number.NaN }
        : idx === 77
          ? { ...pt, eleMeters: Number.POSITIVE_INFINITY }
          : pt
    );

    const result = scoreRouteSimilarity(
      target,
      corruptProfile,
      5000,
      20,
      20
    );

    expect(Number.isFinite(result.overallScore)).toBe(true);
    expect(Number.isFinite(result.shapeScore)).toBe(true);
    expect(Number.isFinite(result.rmseMeters)).toBe(true);
    expect(Number.isFinite(result.correlation)).toBe(true);
    expect(result.correlation).toBeGreaterThanOrEqual(-1);
    expect(result.correlation).toBeLessThanOrEqual(1);
    expect(result.overallScore).toBeGreaterThan(80);
  });

  it("rejects negative and NaN toleranceRatio in isWithinDistanceTolerance", () => {
    expect(isWithinDistanceTolerance(5000, 5000, -0.1)).toBe(false);
    expect(isWithinDistanceTolerance(5000, 5000, Number.NaN)).toBe(false);
    expect(isWithinDistanceTolerance(5000, 5000, Number.POSITIVE_INFINITY)).toBe(
      false
    );
  });
});

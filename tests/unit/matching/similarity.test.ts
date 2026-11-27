import { describe, expect, it } from "vitest";
import { PROFILE_SAMPLE_COUNT } from "@/lib/matching/profile";
import {
  isWithinDistanceTolerance,
  scoreRouteSimilarity,
} from "@/lib/matching/similarity";
import { computeElevationMetrics } from "@/lib/parsers/geo";
import { ElevationSample, TargetEventProfile } from "@/lib/types";

function makeProfile(
  distanceMeters: number,
  eleAtNorm: (t: number) => number,
  name = "Test Profile"
): TargetEventProfile {
  const profile: ElevationSample[] = Array.from(
    { length: PROFILE_SAMPLE_COUNT },
    (_, i) => {
      const normDist = i / (PROFILE_SAMPLE_COUNT - 1);
      return {
        distMeters: normDist * distanceMeters,
        normDist,
        eleMeters: eleAtNorm(normDist),
      };
    }
  );
  const metrics = computeElevationMetrics(
    profile.map((p) => ({ distMeters: p.distMeters, eleMeters: p.eleMeters })),
    0
  );

  return {
    id: "target-1",
    name,
    sourceType: "gpx",
    isEstimated: false,
    distanceMeters,
    elevationGainMeters: metrics.elevationGainMeters,
    elevationLossMeters: metrics.elevationLossMeters,
    netElevationMeters: metrics.netElevationMeters,
    minElevationMeters: metrics.minElevationMeters,
    maxElevationMeters: metrics.maxElevationMeters,
    profile,
  };
}

describe("matching/similarity", () => {
  it("enforces ±15% distance tolerance boundaries and rejects invalid values", () => {
    const D = 10_000;
    expect(isWithinDistanceTolerance(8_500, D)).toBe(true);
    expect(isWithinDistanceTolerance(11_500, D)).toBe(true);
    expect(isWithinDistanceTolerance(10_000, D)).toBe(true);
    expect(isWithinDistanceTolerance(8_499, D)).toBe(false);
    expect(isWithinDistanceTolerance(11_501, D)).toBe(false);
    expect(isWithinDistanceTolerance(-100, D)).toBe(false);
    expect(isWithinDistanceTolerance(5000, 0)).toBe(false);
    expect(isWithinDistanceTolerance(Number.NaN, D)).toBe(false);
  });

  it("returns exact 100 across all scores for an identical profile", () => {
    const target = makeProfile(
      10_000,
      (t) => 100 + 80 * Math.sin(Math.PI * t) + 15 * Math.sin(4 * Math.PI * t)
    );

    const score = scoreRouteSimilarity(
      target,
      target.profile,
      target.distanceMeters,
      target.elevationGainMeters,
      target.elevationLossMeters
    );

    expect(score.overallScore).toBe(100);
    expect(score.distanceScore).toBe(100);
    expect(score.elevationGainScore).toBe(100);
    expect(score.elevationLossScore).toBe(100);
    expect(score.shapeScore).toBe(100);
    expect(score.distanceDiffPercent).toBe(0);
    expect(score.gainDiffMeters).toBe(0);
    expect(score.lossDiffMeters).toBe(0);
    expect(score.rmseMeters).toBe(0);
    expect(score.correlation).toBe(1);
  });

  it("handles flat-to-flat profiles without NaN (elev_range < 2m -> correlation = 1.0)", () => {
    const flatTarget = makeProfile(5_000, () => 100);
    const flatCandidate = makeProfile(
      5_100,
      (t) => 100 + 0.8 * Math.sin(2 * Math.PI * t)
    );

    const score = scoreRouteSimilarity(
      flatTarget,
      flatCandidate.profile,
      flatCandidate.distanceMeters,
      flatCandidate.elevationGainMeters,
      flatCandidate.elevationLossMeters
    );

    expect(Number.isNaN(score.correlation)).toBe(false);
    expect(Number.isNaN(score.overallScore)).toBe(false);
    expect(score.correlation).toBe(1);
    expect(score.overallScore).toBeGreaterThanOrEqual(90);
  });

  it("handles flat-to-hilly profiles without NaN (correlation = 0.0, lower score)", () => {
    const flatTarget = makeProfile(10_000, () => 50);
    const hillyCandidate = makeProfile(
      10_000,
      (t) => 50 + 80 * Math.sin(Math.PI * t)
    );

    const score = scoreRouteSimilarity(
      flatTarget,
      hillyCandidate.profile,
      hillyCandidate.distanceMeters,
      hillyCandidate.elevationGainMeters,
      hillyCandidate.elevationLossMeters
    );

    expect(Number.isNaN(score.correlation)).toBe(false);
    expect(score.correlation).toBe(0);
    expect(score.shapeScore).toBeLessThan(40);
    expect(score.overallScore).toBeLessThan(65);
  });

  it("is amplitude-sensitive even when Pearson correlation is 1.0 (5m hill vs 200m hill)", () => {
    const smallHill = makeProfile(10_000, (t) => 100 + 5 * Math.sin(Math.PI * t));
    const bigHill = makeProfile(10_000, (t) => 100 + 200 * Math.sin(Math.PI * t));

    const score = scoreRouteSimilarity(
      smallHill,
      bigHill.profile,
      bigHill.distanceMeters,
      bigHill.elevationGainMeters,
      bigHill.elevationLossMeters
    );

    expect(score.correlation).toBe(1);
    expect(score.elevationGainScore).toBeLessThan(5);
    expect(score.rmseMeters).toBeGreaterThan(50);
    expect(score.overallScore).toBeLessThan(60);
  });

  it("penalizes inverted profiles (climb vs descent -> correlation = -1.0)", () => {
    const climb = makeProfile(10_000, (t) => 100 + 100 * t);
    const descent = makeProfile(10_000, (t) => 200 - 100 * t);

    const score = scoreRouteSimilarity(
      climb,
      descent.profile,
      descent.distanceMeters,
      descent.elevationGainMeters,
      descent.elevationLossMeters
    );

    expect(score.correlation).toBe(-1);
    expect(score.shapeScore).toBeLessThan(25);
    expect(score.overallScore).toBeLessThan(45);
  });

  it("assigns distanceScore = 0 outside ±15% and uses 20m floor for gain/loss", () => {
    const target = makeProfile(10_000, () => 100);
    const score = scoreRouteSimilarity(
      target,
      target.profile,
      12_000, // +20%
      5, // +5m over 0m target -> 1 - 5/20 = 75
      0
    );

    expect(score.distanceDiffPercent).toBeCloseTo(20, 2);
    expect(score.distanceScore).toBe(0);
    expect(score.elevationGainScore).toBe(75);
    expect(score.gainDiffMeters).toBe(5);
  });
});

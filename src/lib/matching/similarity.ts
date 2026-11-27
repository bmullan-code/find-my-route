import {
  ElevationSample,
  SimilarityBreakdown,
  TargetEventProfile,
} from "@/lib/types";
import { normalizeProfileToCount, PROFILE_SAMPLE_COUNT } from "./profile";

export const DEFAULT_DISTANCE_TOLERANCE_RATIO = 0.15;
export const ELEVATION_DIFF_FLOOR_METERS = 20;
export const FLAT_ELEVATION_RANGE_METERS = 2;

const W_DIST = 0.3;
const W_GAIN = 0.2;
const W_LOSS = 0.15;
const W_SHAPE = 0.35;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function clamp0to100(value: number): number {
  return clamp(value, 0, 100);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function isWithinDistanceTolerance(
  candidateDistMeters: number,
  targetDistMeters: number,
  toleranceRatio = DEFAULT_DISTANCE_TOLERANCE_RATIO
): boolean {
  if (
    !Number.isFinite(candidateDistMeters) ||
    !Number.isFinite(targetDistMeters) ||
    !Number.isFinite(toleranceRatio) ||
    targetDistMeters <= 0 ||
    candidateDistMeters < 0 ||
    toleranceRatio < 0
  ) {
    return false;
  }

  return (
    Math.abs(candidateDistMeters - targetDistMeters) <=
    targetDistMeters * toleranceRatio + 1e-9
  );
}

function sanitizeFiniteElevations(
  samples: ElevationSample[]
): ElevationSample[] {
  if (samples.every((s) => Number.isFinite(s.eleMeters))) {
    return samples;
  }
  const firstFinite = samples.find((s) => Number.isFinite(s.eleMeters));
  const fallback = firstFinite ? firstFinite.eleMeters : 0;
  return samples.map((sample, idx) => {
    if (Number.isFinite(sample.eleMeters)) {
      return sample;
    }
    let replacement = fallback;
    for (let offset = 1; offset < samples.length; offset++) {
      if (
        idx - offset >= 0 &&
        Number.isFinite(samples[idx - offset].eleMeters)
      ) {
        replacement = samples[idx - offset].eleMeters;
        break;
      }
      if (
        idx + offset < samples.length &&
        Number.isFinite(samples[idx + offset].eleMeters)
      ) {
        replacement = samples[idx + offset].eleMeters;
        break;
      }
    }
    return {
      ...sample,
      eleMeters: replacement,
    };
  });
}

export function scoreRouteSimilarity(
  target: TargetEventProfile,
  candidateProfile: ElevationSample[],
  candidateDistMeters: number,
  candidateGainMeters: number,
  candidateLossMeters: number
): SimilarityBreakdown {
  const tProf = sanitizeFiniteElevations(
    normalizeProfileToCount(target.profile, PROFILE_SAMPLE_COUNT)
  );
  const cProf = sanitizeFiniteElevations(
    normalizeProfileToCount(candidateProfile, PROFILE_SAMPLE_COUNT)
  );
  const n = PROFILE_SAMPLE_COUNT;

  let distanceDiffPercent: number;
  let distanceScore: number;

  if (!Number.isFinite(target.distanceMeters) || target.distanceMeters <= 0) {
    distanceDiffPercent = candidateDistMeters === 0 ? 0 : 100;
    distanceScore = candidateDistMeters === 0 ? 100 : 0;
  } else {
    const safeCandDist = Number.isFinite(candidateDistMeters)
      ? Math.max(0, candidateDistMeters)
      : 0;
    const relDiff = (safeCandDist - target.distanceMeters) / target.distanceMeters;
    distanceDiffPercent = relDiff * 100;
    distanceScore = clamp0to100(
      100 * (1 - Math.abs(relDiff) / DEFAULT_DISTANCE_TOLERANCE_RATIO)
    );
  }

  const tGain = Number.isFinite(target.elevationGainMeters)
    ? Math.max(0, target.elevationGainMeters)
    : 0;
  const cGain = Number.isFinite(candidateGainMeters)
    ? Math.max(0, candidateGainMeters)
    : 0;
  const gainDiffMeters = cGain - tGain;
  const elevationGainScore = clamp0to100(
    100 *
      (1 -
        Math.abs(gainDiffMeters) /
          Math.max(tGain, cGain, ELEVATION_DIFF_FLOOR_METERS))
  );

  const tLoss = Number.isFinite(target.elevationLossMeters)
    ? Math.max(0, target.elevationLossMeters)
    : 0;
  const cLoss = Number.isFinite(candidateLossMeters)
    ? Math.max(0, candidateLossMeters)
    : 0;
  const lossDiffMeters = cLoss - tLoss;
  const elevationLossScore = clamp0to100(
    100 *
      (1 -
        Math.abs(lossDiffMeters) /
          Math.max(tLoss, cLoss, ELEVATION_DIFF_FLOOR_METERS))
  );

  let sumT = 0;
  let sumC = 0;
  let minT = Infinity;
  let maxT = -Infinity;
  let minC = Infinity;
  let maxC = -Infinity;

  for (let i = 0; i < n; i++) {
    const te = tProf[i].eleMeters;
    const ce = cProf[i].eleMeters;
    sumT += te;
    sumC += ce;
    if (te < minT) minT = te;
    if (te > maxT) maxT = te;
    if (ce < minC) minC = ce;
    if (ce > maxC) maxC = ce;
  }

  const meanT = sumT / n;
  const meanC = sumC / n;

  let sqDiffSum = 0;
  let sTT = 0;
  let sCC = 0;
  let sTC = 0;

  for (let i = 0; i < n; i++) {
    const dt = tProf[i].eleMeters - meanT;
    const dc = cProf[i].eleMeters - meanC;
    const diff = dc - dt;
    sqDiffSum += diff * diff;
    sTT += dt * dt;
    sCC += dc * dc;
    sTC += dt * dc;
  }

  const rmseMeters = Math.sqrt(sqDiffSum / n);
  const tRange = maxT - minT;
  const cRange = maxC - minC;

  let correlation: number;
  if (
    (tRange < FLAT_ELEVATION_RANGE_METERS &&
      cRange < FLAT_ELEVATION_RANGE_METERS) ||
    (sTT <= 1e-9 && sCC <= 1e-9)
  ) {
    correlation = 1.0;
  } else if (
    tRange < FLAT_ELEVATION_RANGE_METERS ||
    cRange < FLAT_ELEVATION_RANGE_METERS ||
    sTT <= 1e-9 ||
    sCC <= 1e-9
  ) {
    correlation = 0.0;
  } else {
    const rawCorr = sTC / Math.sqrt(sTT * sCC);
    if (Math.abs(1 - rawCorr) < 1e-12) {
      correlation = 1.0;
    } else if (Math.abs(-1 - rawCorr) < 1e-12) {
      correlation = -1.0;
    } else {
      correlation = clamp(rawCorr, -1, 1);
    }
  }

  const maxRange = Math.max(tRange, cRange);
  const rmseScale = Math.max(ELEVATION_DIFF_FLOOR_METERS, 0.25 * maxRange);
  const rmseScore = clamp0to100(100 * Math.exp(-rmseMeters / rmseScale));
  const corrScore = clamp0to100(((correlation + 1) / 2) * 100);
  const shapeScore = clamp0to100(0.6 * rmseScore + 0.4 * corrScore);

  const overallScore = clamp0to100(
    W_DIST * distanceScore +
      W_GAIN * elevationGainScore +
      W_LOSS * elevationLossScore +
      W_SHAPE * shapeScore
  );

  return {
    overallScore: round2(overallScore),
    distanceScore: round2(distanceScore),
    elevationGainScore: round2(elevationGainScore),
    elevationLossScore: round2(elevationLossScore),
    shapeScore: round2(shapeScore),
    distanceDiffPercent: round2(distanceDiffPercent),
    gainDiffMeters: round2(gainDiffMeters),
    lossDiffMeters: round2(lossDiffMeters),
    rmseMeters: round2(rmseMeters),
    correlation: Math.round(correlation * 10000) / 10000,
  };
}

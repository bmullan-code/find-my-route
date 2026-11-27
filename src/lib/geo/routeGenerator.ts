import crypto from "node:crypto";
import {
  alignComparisonSeries,
  buildCandidateProfileData,
  DEM_DEADBAND_METERS,
} from "@/lib/matching/profile";
import {
  isWithinDistanceTolerance,
  scoreRouteSimilarity,
} from "@/lib/matching/similarity";
import { haversineMeters, isValidLatLon } from "@/lib/parsers/geo";
import {
  GenerateRoutesRequest,
  GenerateRoutesResponse,
  GeoPoint,
  LocationResult,
  RouteCandidate,
  TargetEventProfile,
} from "@/lib/types";
import { GeoServiceError } from "./geocoder";
import {
  fetchDemElevations,
  routeAndEnrich,
  RoutedPathResult,
  RoutingDeps,
  RoutingWaypoint,
} from "./routing";

const EARTH_RADIUS_METERS = 6_371_000;
export const MIN_TARGET_DISTANCE_METERS = 100;
export const MAX_TARGET_DISTANCE_METERS = 200_000;
const INITIAL_TORTUOSITY = 1.28;
const DEFAULT_CONCURRENCY_LIMIT = 2;
const DEFAULT_TIME_BUDGET_MS = 26_000;
const MAX_ADAPTIVE_RETRIES = 2;
const TERRAIN_PROBE_CACHE_TTL_MS = 15 * 60_000;
const TERRAIN_PROBE_CACHE_MAX_ENTRIES = 500;
const TERRAIN_PROBE_TIMEOUT_MS = 4_000;
const DEDUP_SAMPLE_COUNT = 20;
const DEDUP_REF_SAMPLE_COUNT = 100;
const DEDUP_DISTANCE_THRESHOLD_METERS = 50;
const DEDUP_OVERLAP_RATIO = 0.8;
const DEDUP_LENGTH_DIFF_RATIO = 0.05;

const terrainProbeCache = new Map<
  string,
  { bearings: number[]; expiresAt: number }
>();

export function clearTerrainProbeCache(): void {
  terrainProbeCache.clear();
}

export interface RouteGeneratorDeps extends RoutingDeps {
  timeBudgetMs?: number;
  concurrencyLimit?: number;
  nowFn?: () => number;
  skipTerrainProbe?: boolean;
}

type TemplateKind = "triangle" | "diamond" | "out-and-back";

interface CandidateSpec {
  kind: TemplateKind;
  bearingDeg: number;
  strategy: RouteCandidate["strategy"];
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function offsetPoint(
  lat: number,
  lon: number,
  distanceMeters: number,
  bearingDeg: number
): { lat: number; lon: number } {
  const bearingRad = (bearingDeg * Math.PI) / 180;
  const dNorth = distanceMeters * Math.cos(bearingRad);
  const dEast = distanceMeters * Math.sin(bearingRad);

  const dLat = (dNorth / EARTH_RADIUS_METERS) * (180 / Math.PI);
  const cosLat = Math.max(1e-6, Math.cos((lat * Math.PI) / 180));
  const dLon = (dEast / (EARTH_RADIUS_METERS * cosLat)) * (180 / Math.PI);

  const newLat = clamp(lat + dLat, -89.999, 89.999);
  const rawLon = lon + dLon;
  const newLon = ((((rawLon + 180) % 360) + 360) % 360) - 180;

  return { lat: newLat, lon: newLon };
}

function compassLabel(bearingDeg: number): string {
  const dirs = [
    "North",
    "Northeast",
    "East",
    "Southeast",
    "South",
    "Southwest",
    "West",
    "Northwest",
  ];
  const normalized = ((bearingDeg % 360) + 360) % 360;
  const idx = Math.round(normalized / 45) % 8;
  return dirs[idx];
}

function angularDistanceDeg(a: number, b: number): number {
  const diff = Math.abs(((a - b + 540) % 360) - 180);
  return diff;
}

function terrainProbeCacheKey(
  start: { lat: number; lon: number },
  targetEvent: TargetEventProfile,
  expectedRelief: number,
  isFlatTarget: boolean
): string {
  const qLat = (Math.round(start.lat / 0.002) * 0.002).toFixed(3);
  const qLon = (Math.round(start.lon / 0.002) * 0.002).toFixed(3);
  const distanceBucket =
    Math.round(
      clamp(
        targetEvent.distanceMeters,
        MIN_TARGET_DISTANCE_METERS,
        MAX_TARGET_DISTANCE_METERS
      ) / 500
    ) * 500;
  const reliefBucket = isFlatTarget
    ? "flat"
    : String(Math.round(expectedRelief / 25) * 25);
  return `${qLat},${qLon}|${distanceBucket}|${reliefBucket}`;
}

export async function probeSurroundingTerrain(
  start: { lat: number; lon: number },
  targetEvent: TargetEventProfile,
  deps?: RouteGeneratorDeps
): Promise<number[]> {
  const defaultBearings = [0, 90, 180, 270, 45, 135, 225, 315, 30, 150, 210, 330];
  if (deps?.skipTerrainProbe) {
    return defaultBearings;
  }

  const safeGain = Number.isFinite(targetEvent.elevationGainMeters)
    ? Math.max(0, targetEvent.elevationGainMeters)
    : 0;
  const safeLoss = Number.isFinite(targetEvent.elevationLossMeters)
    ? Math.max(0, targetEvent.elevationLossMeters)
    : 0;
  const safeNet = Number.isFinite(targetEvent.netElevationMeters)
    ? targetEvent.netElevationMeters
    : safeGain - safeLoss;
  const expectedRelief = Math.max(0, safeGain, safeLoss);
  const isFlatTarget = expectedRelief < 25 && Math.abs(safeNet) < 15;

  const useCache = deps?.useCache ?? deps?.fetchFn === undefined;
  const now = (deps?.nowFn ?? Date.now)();
  const cacheKey = terrainProbeCacheKey(
    start,
    targetEvent,
    expectedRelief,
    isFlatTarget
  );

  if (useCache) {
    const cached = terrainProbeCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        terrainProbeCache.delete(cacheKey);
        terrainProbeCache.set(cacheKey, cached);
        return [...cached.bearings];
      }
      terrainProbeCache.delete(cacheKey);
    }
  }

  const bearings = Array.from({ length: 12 }, (_, i) => i * 30);
  const radii = [0.12, 0.25, 0.4].map((frac) =>
    clamp(targetEvent.distanceMeters * frac, 100, 25_000)
  );

  // 1 center + 12 * 3 = 37 points (well within 100-coord batch limits)
  const probePoints: Array<{ lat: number; lon: number }> = [
    { lat: start.lat, lon: start.lon },
  ];
  for (const b of bearings) {
    for (const r of radii) {
      probePoints.push(offsetPoint(start.lat, start.lon, r, b));
    }
  }

  let elevations: number[];
  try {
    const dem = await fetchDemElevations(probePoints, deps);
    elevations = dem.elevations;
  } catch {
    return defaultBearings;
  }

  if (elevations.length !== probePoints.length) {
    return defaultBearings;
  }

  const centerEle = elevations[0];

  const scoredBearings = bearings.map((bearing, idx) => {
    const ray = [
      centerEle,
      elevations[1 + idx * 3],
      elevations[1 + idx * 3 + 1],
      elevations[1 + idx * 3 + 2],
    ];
    let minE = ray[0];
    let maxE = ray[0];
    let rayGain = 0;
    let rayLoss = 0;
    for (let k = 1; k < ray.length; k++) {
      if (ray[k] < minE) minE = ray[k];
      if (ray[k] > maxE) maxE = ray[k];
      const delta = ray[k] - ray[k - 1];
      if (delta > 0) rayGain += delta;
      else rayLoss += -delta;
    }
    const rayRange = maxE - minE;
    const rayRelief = rayGain + rayLoss;

    let score: number;
    if (isFlatTarget) {
      score = -rayRange - 0.5 * rayRelief;
      if (rayRange === 0 && rayRelief === 0) {
        score -= 25;
      }
      if (minE < -10) {
        score -= 100;
      }
    } else {
      const idealRange = expectedRelief * 0.8;
      if (rayRange < idealRange) {
        score = -1.5 * (idealRange - rayRange);
      } else {
        score = -0.5 * (rayRange - idealRange);
      }
      if (rayRelief === 0) {
        score -= 25;
      }
    }

    return { bearing, score };
  });

  scoredBearings.sort((a, b) => b.score - a.score);

  // Select angularly diverse bearings first (>= 45 deg separation)
  const selected: number[] = [];
  for (const item of scoredBearings) {
    if (selected.every((b) => angularDistanceDeg(b, item.bearing) >= 45)) {
      selected.push(item.bearing);
    }
  }
  for (const item of scoredBearings) {
    if (!selected.includes(item.bearing)) {
      selected.push(item.bearing);
    }
  }

  if (useCache) {
    const writeNow = (deps?.nowFn ?? Date.now)();
    if (terrainProbeCache.has(cacheKey)) {
      terrainProbeCache.delete(cacheKey);
    } else if (terrainProbeCache.size >= TERRAIN_PROBE_CACHE_MAX_ENTRIES) {
      const oldestKey = terrainProbeCache.keys().next().value;
      if (oldestKey !== undefined) {
        terrainProbeCache.delete(oldestKey);
      }
    }
    terrainProbeCache.set(cacheKey, {
      bearings: [...selected],
      expiresAt: writeNow + TERRAIN_PROBE_CACHE_TTL_MS,
    });
  }

  return selected;
}

function buildWaypointsForSpec(
  start: { lat: number; lon: number },
  targetDistanceMeters: number,
  spec: CandidateSpec,
  scaleFactor = 1
): RoutingWaypoint[] {
  const b = spec.bearingDeg;

  if (spec.kind === "triangle") {
    const side = (targetDistanceMeters / (3 * INITIAL_TORTUOSITY)) * scaleFactor;
    const wp1 = offsetPoint(start.lat, start.lon, side, b - 30);
    const wp2 = offsetPoint(start.lat, start.lon, side, b + 30);
    return [start, wp1, wp2, start];
  }

  if (spec.kind === "diamond") {
    const leg = (targetDistanceMeters / (4 * INITIAL_TORTUOSITY)) * scaleFactor;
    const wp1 = offsetPoint(start.lat, start.lon, leg, b - 35);
    const wp2 = offsetPoint(start.lat, start.lon, leg * 1.414, b);
    const wp3 = offsetPoint(start.lat, start.lon, leg, b + 35);
    return [start, wp1, wp2, wp3, start];
  }

  const outDist = (targetDistanceMeters / (2 * INITIAL_TORTUOSITY)) * scaleFactor;
  const turnaround = offsetPoint(start.lat, start.lon, outDist, b);
  return [start, turnaround, start];
}

function buildCandidateSpecs(
  rankedBearings: number[],
  routeType: "any" | "loop" | "out-and-back",
  maxResults: number,
  targetEvent: TargetEventProfile
): CandidateSpec[] {
  const getBearing = (i: number) => rankedBearings[i % rankedBearings.length];
  const specs: CandidateSpec[] = [];
  const desiredCount = Math.max(5, Math.min(8, maxResults + 2));
  const safeGain = Number.isFinite(targetEvent.elevationGainMeters)
    ? Math.max(0, targetEvent.elevationGainMeters)
    : 0;
  const safeLoss = Number.isFinite(targetEvent.elevationLossMeters)
    ? Math.max(0, targetEvent.elevationLossMeters)
    : 0;
  const safeNet = Number.isFinite(targetEvent.netElevationMeters)
    ? targetEvent.netElevationMeters
    : safeGain - safeLoss;
  const isDirectionalTarget = Math.abs(safeNet) >= 30;

  if (routeType === "loop") {
    for (let i = 0; i < desiredCount; i++) {
      specs.push({
        kind: i % 2 === 0 ? "triangle" : "diamond",
        bearingDeg: getBearing(i),
        strategy: "loop",
      });
    }
    return specs;
  }

  if (routeType === "out-and-back") {
    for (let i = 0; i < desiredCount; i++) {
      specs.push({
        kind: "out-and-back",
        bearingDeg: getBearing(i),
        strategy: isDirectionalTarget && i === 0 ? "directional" : "out-and-back",
      });
    }
    return specs;
  }

  // "any": diverse mix of loops (primary) and out-and-backs
  const loopTemplates: TemplateKind[] = ["triangle", "diamond"];
  let loopIdx = 0;
  for (let i = 0; i < desiredCount; i++) {
    if (i % 3 === 2) {
      specs.push({
        kind: "out-and-back",
        bearingDeg: getBearing(i),
        strategy:
          isDirectionalTarget && i === 2
            ? "directional"
            : "out-and-back",
      });
    } else {
      specs.push({
        kind: loopTemplates[loopIdx % loopTemplates.length],
        bearingDeg: getBearing(i),
        strategy: "loop",
      });
      loopIdx++;
    }
  }

  return specs;
}

function samplePointsEvenly(coords: GeoPoint[], count: number): GeoPoint[] {
  if (coords.length <= count) {
    return coords;
  }
  const sampled: GeoPoint[] = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.round((i * (coords.length - 1)) / (count - 1));
    sampled.push(coords[idx]);
  }
  return sampled;
}

function areRoutesNearDuplicates(a: RouteCandidate, b: RouteCandidate): boolean {
  const maxLen = Math.max(a.distanceMeters, b.distanceMeters, 1);
  if (Math.abs(a.distanceMeters - b.distanceMeters) / maxLen >= DEDUP_LENGTH_DIFF_RATIO) {
    return false;
  }

  const refPoints = samplePointsEvenly(a.coordinates, DEDUP_REF_SAMPLE_COUNT);
  const probePoints = samplePointsEvenly(b.coordinates, DEDUP_SAMPLE_COUNT);
  if (probePoints.length === 0 || refPoints.length === 0) {
    return false;
  }

  let matchedCount = 0;
  for (const pt of probePoints) {
    let close = false;
    for (const ref of refPoints) {
      if (
        haversineMeters(pt.lat, pt.lon, ref.lat, ref.lon) <=
        DEDUP_DISTANCE_THRESHOLD_METERS
      ) {
        close = true;
        break;
      }
    }
    if (close) {
      matchedCount++;
    }
  }

  return matchedCount / probePoints.length >= DEDUP_OVERLAP_RATIO;
}

async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  limit: number,
  staggerMs = 0
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let nextIdx = 0;

  async function worker(workerIdx: number): Promise<void> {
    if (staggerMs > 0 && workerIdx > 0) {
      await new Promise((resolve) => setTimeout(resolve, staggerMs * workerIdx));
    }
    while (nextIdx < tasks.length) {
      const idx = nextIdx++;
      results[idx] = await tasks[idx]();
    }
  }

  const workerCount = Math.max(1, Math.min(limit, tasks.length));
  await Promise.all(
    Array.from({ length: workerCount }, (_, workerIdx) => worker(workerIdx))
  );
  return results;
}

export function isValidProfileSample(s: unknown): boolean {
  if (!s || typeof s !== "object" || Array.isArray(s)) {
    return false;
  }
  const sample = s as {
    eleMeters?: unknown;
    distMeters?: unknown;
    normDist?: unknown;
  };
  if (
    typeof sample.eleMeters !== "number" ||
    !Number.isFinite(sample.eleMeters)
  ) {
    return false;
  }
  const hasDist =
    typeof sample.distMeters === "number" && Number.isFinite(sample.distMeters);
  const hasNormDist =
    typeof sample.normDist === "number" && Number.isFinite(sample.normDist);
  return hasDist || hasNormDist;
}

export async function generateRoutes(
  request: GenerateRoutesRequest,
  deps?: RouteGeneratorDeps
): Promise<GenerateRoutesResponse> {
  const { start, targetEvent, preferences } = request;

  if (!start || !isValidLatLon(start.lat, start.lon)) {
    throw new GeoServiceError(
      "INVALID_COORDINATES",
      "Starting location must provide valid latitude and longitude.",
      400
    );
  }

  if (
    !targetEvent ||
    typeof targetEvent.distanceMeters !== "number" ||
    !Number.isFinite(targetEvent.distanceMeters) ||
    targetEvent.distanceMeters < MIN_TARGET_DISTANCE_METERS ||
    targetEvent.distanceMeters > MAX_TARGET_DISTANCE_METERS ||
    !Array.isArray(targetEvent.profile) ||
    targetEvent.profile.length < 2 ||
    targetEvent.profile.some((s) => !isValidProfileSample(s))
  ) {
    throw new GeoServiceError(
      "INVALID_INPUT",
      `Target event must include distanceMeters between ${MIN_TARGET_DISTANCE_METERS} and ${MAX_TARGET_DISTANCE_METERS} and a valid elevation profile.`,
      400
    );
  }

  const nowFn = deps?.nowFn ?? Date.now;
  const startTimeMs = nowFn();
  const timeBudgetMs = deps?.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
  const deadlineMs = deps?.deadlineMs ?? startTimeMs + timeBudgetMs;
  const concurrencyLimit =
    deps?.concurrencyLimit ?? DEFAULT_CONCURRENCY_LIMIT;

  const routeType = preferences?.routeType ?? "any";
  const rawMaxResults = preferences?.maxResults;
  const maxResults =
    typeof rawMaxResults === "number" && Number.isFinite(rawMaxResults)
      ? clamp(Math.round(rawMaxResults), 1, 5)
      : 5;

  const safeDisplayName =
    typeof start.displayName === "string" ? start.displayName.trim() : "";

  const normalizedStart: LocationResult = {
    lat: start.lat,
    lon: start.lon,
    displayName:
      safeDisplayName || `${start.lat.toFixed(5)}, ${start.lon.toFixed(5)}`,
    provider: "coordinates",
  };

  const probeBudgetMs = Math.min(
    TERRAIN_PROBE_TIMEOUT_MS,
    Math.max(500, Math.floor(timeBudgetMs * 0.25))
  );
  const probeDeps: RouteGeneratorDeps = {
    ...deps,
    timeoutMs:
      deps?.timeoutMs !== undefined
        ? Math.min(deps.timeoutMs, probeBudgetMs)
        : probeBudgetMs,
    deadlineMs: Math.min(deadlineMs, startTimeMs + probeBudgetMs),
  };

  const rankedBearings = await probeSurroundingTerrain(
    { lat: start.lat, lon: start.lon },
    targetEvent,
    probeDeps
  );

  const specs = buildCandidateSpecs(
    rankedBearings,
    routeType,
    maxResults,
    targetEvent
  );

  const kmDist = Math.max(targetEvent.distanceMeters / 1000, 0.5);
  const safeGain = Number.isFinite(targetEvent.elevationGainMeters)
    ? Math.max(0, targetEvent.elevationGainMeters)
    : 0;
  const gainPerKm = safeGain / kmDist;
  const useHills = clamp(gainPerKm / 30, 0.1, 1.0);

  const routedErrors: GeoServiceError[] = [];

  interface SpecExecutionState {
    spec: CandidateSpec;
    isOutAndBack: boolean;
    scale: number;
    attemptsDone: number;
    done: boolean;
    bestRouted: RoutedPathResult | null;
    bestDistDiff: number;
    candidate: RouteCandidate | null;
  }

  const buildCandidateFromRouted = (
    spec: CandidateSpec,
    bestRouted: RoutedPathResult
  ): RouteCandidate => {
    const profileData = buildCandidateProfileData(bestRouted.coordinates, {
      deadbandMeters: DEM_DEADBAND_METERS,
    });

    const distanceMeters =
      bestRouted.distanceMeters > 0
        ? bestRouted.distanceMeters
        : profileData.distanceMeters;

    const comparisonSeries = alignComparisonSeries(
      targetEvent.profile,
      profileData.profile,
      targetEvent.distanceMeters,
      distanceMeters
    );

    const similarity = scoreRouteSimilarity(
      targetEvent,
      profileData.profile,
      distanceMeters,
      profileData.elevationGainMeters,
      profileData.elevationLossMeters
    );

    const dir = compassLabel(spec.bearingDeg);
    const kindLabel = spec.kind === "out-and-back" ? "Out & Back" : "Loop";
    const kmLabel = (distanceMeters / 1000).toFixed(1);

    return {
      id: crypto.randomUUID(),
      name: `${dir} ${kmLabel} km ${kindLabel}`,
      strategy: spec.strategy,
      routingProvider: bestRouted.routingProvider,
      elevationProvider: bestRouted.elevationProvider,
      distanceMeters,
      durationSeconds: bestRouted.durationSeconds,
      elevationGainMeters: profileData.elevationGainMeters,
      elevationLossMeters: profileData.elevationLossMeters,
      netElevationMeters: profileData.netElevationMeters,
      coordinates: profileData.coordinates,
      profile: profileData.profile,
      comparisonSeries,
      similarity,
    };
  };

  const states: SpecExecutionState[] = specs.map((spec) => ({
    spec,
    isOutAndBack: spec.kind === "out-and-back",
    scale: 1,
    attemptsDone: 0,
    done: false,
    bestRouted: null,
    bestDistDiff: Infinity,
    candidate: null,
  }));

  const countDeduplicatedInTolerance = (): number => {
    const inTol = states
      .map((s) => s.candidate)
      .filter(
        (c): c is RouteCandidate =>
          c !== null &&
          isWithinDistanceTolerance(
            c.distanceMeters,
            targetEvent.distanceMeters
          )
      )
      .sort((a, b) => b.similarity.overallScore - a.similarity.overallScore);
    const kept: RouteCandidate[] = [];
    for (const candidate of inTol) {
      if (!kept.some((k) => areRoutesNearDuplicates(k, candidate))) {
        kept.push(candidate);
      }
    }
    return kept.length;
  };

  const runSingleAttempt = async (
    state: SpecExecutionState,
    minRemainingMs: number
  ): Promise<void> => {
    if (state.done || state.attemptsDone > MAX_ADAPTIVE_RETRIES) {
      return;
    }
    const remaining = deadlineMs - nowFn();
    if (remaining <= 0 || remaining < minRemainingMs) {
      return;
    }

    const waypoints = buildWaypointsForSpec(
      { lat: start.lat, lon: start.lon },
      targetEvent.distanceMeters,
      state.spec,
      state.scale
    );
    state.attemptsDone++;

    try {
      const routed = await routeAndEnrich(
        waypoints,
        { isOutAndBack: state.isOutAndBack, useHills },
        { ...deps, deadlineMs }
      );

      const diff = Math.abs(routed.distanceMeters - targetEvent.distanceMeters);
      if (diff < state.bestDistDiff) {
        state.bestDistDiff = diff;
        state.bestRouted = routed;
        state.candidate = buildCandidateFromRouted(state.spec, routed);
      }

      if (
        isWithinDistanceTolerance(
          routed.distanceMeters,
          targetEvent.distanceMeters
        ) ||
        routed.distanceMeters <= 0 ||
        state.attemptsDone > MAX_ADAPTIVE_RETRIES
      ) {
        state.done = true;
        return;
      }

      const ratio = clamp(
        targetEvent.distanceMeters / routed.distanceMeters,
        0.45,
        2.2
      );
      state.scale = clamp(state.scale * ratio, 0.35, 3.0);
    } catch (err) {
      routedErrors.push(
        err instanceof GeoServiceError
          ? err
          : new GeoServiceError(
              "ROUTING_UNAVAILABLE",
              err instanceof Error ? err.message : "Routing attempt failed.",
              502
            )
      );
      state.done = true;
    }
  };

  const primaryCount = Math.min(specs.length, Math.max(3, maxResults));
  const primaryStates = states.slice(0, primaryCount);
  const extraStates = states.slice(primaryCount);

  const staggerMs =
    deps?.fetchFn === undefined && deps?.sleepFn === undefined ? 150 : 0;

  // Wave 1: attempt = 0 across primary specs
  await runWithConcurrency(
    primaryStates.map((state) => () => runSingleAttempt(state, 0)),
    concurrencyLimit,
    staggerMs
  );

  // Wave 2: closest-first adaptive retries on primary specs with valid routes
  if (deadlineMs - nowFn() >= 1_500) {
    const wave2InFlight = new Set<SpecExecutionState>();
    const wave2Worker = async (): Promise<void> => {
      while (deadlineMs - nowFn() >= 1_500) {
        const next = primaryStates
          .filter(
            (s) =>
              !s.done &&
              !wave2InFlight.has(s) &&
              s.bestRouted !== null &&
              s.attemptsDone <= MAX_ADAPTIVE_RETRIES
          )
          .sort((a, b) => a.bestDistDiff - b.bestDistDiff)[0];
        if (!next) {
          break;
        }
        wave2InFlight.add(next);
        try {
          await runSingleAttempt(next, 1_500);
        } finally {
          wave2InFlight.delete(next);
        }
      }
    };
    const wave2Workers = Math.max(
      1,
      Math.min(concurrencyLimit, primaryStates.length)
    );
    await Promise.all(Array.from({ length: wave2Workers }, () => wave2Worker()));
  }

  // Wave 3: backup specs only while < maxResults deduplicated in-tolerance routes
  if (
    extraStates.length > 0 &&
    deadlineMs - nowFn() >= 1_500 &&
    countDeduplicatedInTolerance() < maxResults
  ) {
    const wave3InFlight = new Set<SpecExecutionState>();
    const wave3Worker = async (): Promise<void> => {
      while (
        deadlineMs - nowFn() >= 1_500 &&
        countDeduplicatedInTolerance() < maxResults
      ) {
        const next = extraStates
          .filter(
            (s) =>
              !s.done &&
              !wave3InFlight.has(s) &&
              s.attemptsDone <= MAX_ADAPTIVE_RETRIES &&
              (s.attemptsDone === 0 || s.bestRouted !== null)
          )
          .sort(
            (a, b) =>
              (a.attemptsDone === 0 ? 0 : 1) - (b.attemptsDone === 0 ? 0 : 1) ||
              a.bestDistDiff - b.bestDistDiff
          )[0];
        if (!next) {
          break;
        }
        wave3InFlight.add(next);
        try {
          await runSingleAttempt(next, 1_500);
        } finally {
          wave3InFlight.delete(next);
        }
      }
    };
    const wave3Workers = Math.max(
      1,
      Math.min(concurrencyLimit, extraStates.length)
    );
    await Promise.all(Array.from({ length: wave3Workers }, () => wave3Worker()));
  }

  const candidates = states
    .map((s) => s.candidate)
    .filter((r): r is RouteCandidate => r !== null);

  if (candidates.length === 0) {
    const anyUnroutable = routedErrors.some(
      (e) => e.code === "ROUTING_UNROUTABLE"
    );

    if (anyUnroutable) {
      throw new GeoServiceError(
        "ROUTING_UNROUTABLE",
        "No walkable roads or trails were found near the starting location.",
        422,
        "Try a starting location near a city, town, park, or road network."
      );
    }

    if (routedErrors.length > 0) {
      throw new GeoServiceError(
        "ROUTING_UNAVAILABLE",
        "Routing providers are temporarily unavailable. Please try again shortly.",
        502
      );
    }

    return {
      start: normalizedStart,
      routes: [],
      warnings: ["No matching routes could be generated within the time budget."],
    };
  }

  const warnings: string[] = [];
  const inTolerance = candidates.filter((c) =>
    isWithinDistanceTolerance(c.distanceMeters, targetEvent.distanceMeters)
  );

  let pool: RouteCandidate[];
  if (inTolerance.length > 0) {
    pool = [...inTolerance].sort(
      (a, b) => b.similarity.overallScore - a.similarity.overallScore
    );
  } else {
    pool = [...candidates].sort((a, b) => {
      const diffDelta =
        Math.abs(a.similarity.distanceDiffPercent) -
        Math.abs(b.similarity.distanceDiffPercent);
      if (Math.abs(diffDelta) > 0.1) return diffDelta;
      return b.similarity.overallScore - a.similarity.overallScore;
    });
    warnings.push(
      "No generated routes fell within ±15% of the target distance; returning closest best-effort routes."
    );
  }

  const deduplicated: RouteCandidate[] = [];
  for (const candidate of pool) {
    const duplicate = deduplicated.some((kept) =>
      areRoutesNearDuplicates(kept, candidate)
    );
    if (!duplicate) {
      deduplicated.push(candidate);
    }
    if (deduplicated.length >= maxResults) {
      break;
    }
  }

  return {
    start: normalizedStart,
    routes: deduplicated,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

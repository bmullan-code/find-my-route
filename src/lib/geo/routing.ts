import zlib from "node:zlib";
import {
  haversineMeters,
  interpolateMissingElevations,
  isValidLatLon,
} from "@/lib/parsers/geo";
import { GeoPoint, RouteCandidate } from "@/lib/types";
import { GeoServiceError } from "./geocoder";

export const VALHALLA_ROUTE_URL = "https://valhalla1.openstreetmap.de/route";
export const VALHALLA_HEIGHT_URL = "https://valhalla1.openstreetmap.de/height";
export const BROUTER_URL = "https://brouter.de/brouter";
export const BROUTER_MIRROR_URL = "https://brouter.m11n.de/brouter-engine/brouter";
export const FOSSGIS_OSRM_FOOT_URL =
  "https://routing.openstreetmap.de/routed-foot/route/v1/foot";
export const OPEN_METEO_ELEVATION_URL =
  "https://api.open-meteo.com/v1/elevation";
export const AWS_TERRARIUM_TILE_URL =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium";
export const OPENTOPODATA_MAPZEN_URL = "https://api.opentopodata.org/v1/mapzen";

export const OPEN_METEO_MAX_COORDS = 100;
export const OPENTOPODATA_MAX_COORDS = 100;
export const OPENTOPODATA_MIN_INTERVAL_MS = 1_050;
export const FOSSGIS_OSRM_MIN_INTERVAL_MS = 300;
export const TERRARIUM_DEFAULT_ZOOM = 13;
export const TERRARIUM_TILE_SIZE = 256;
export const TERRARIUM_TILE_CACHE_MAX_ENTRIES = 128;
export const TERRARIUM_TILE_CACHE_TTL_MS = 30 * 60_000;
export const ELEVATION_GRID_STEP_DEG = 0.0004;
export const ELEVATION_CACHE_TTL_MS = 30 * 60_000;
export const ELEVATION_CACHE_MAX_ENTRIES = 10_000;
export const MIN_ROUTED_DISTANCE_METERS = 10;
export const MAX_START_SNAP_DISTANCE_METERS = 2_000;
export const MIN_WAYPOINT_SPAN_FOR_COLLAPSE_CHECK_METERS = 1_000;
export const MIN_COLLAPSED_ROUTED_DISTANCE_METERS = 500;
export const MIN_ROUTED_TO_WAYPOINT_SPAN_RATIO = 0.08;
export const MIN_ROUTABLE_MEDIAN_ELEVATION_METERS = -500;
const DEFAULT_ROUTING_TIMEOUT_MS = 10_000;
const DEFAULT_ROUTING_CALL_TIMEOUT_MS = 8_000;
const PROVIDER_COOLDOWN_TRANSIENT_MS = 45_000;
const PROVIDER_COOLDOWN_RATE_LIMIT_MS = 60_000;
const FALLBACK_COOLDOWN_MS = 15_000;
const OPEN_METEO_DAILY_COOLDOWN_MS = 15 * 60_000;
const OPEN_METEO_MAX_RETRY_AFTER_MS = 60 * 60_000;
const MAX_WEB_MERCATOR_LAT = 85.05112878;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const ALLOWED_BROUTER_PROFILES = new Set([
  "hiking-mountain",
  "hiking-beta",
  "shortest",
]);

export interface RoutingWaypoint {
  lat: number;
  lon: number;
}

export type BRouterFootProfile =
  | "hiking-mountain"
  | "hiking-beta"
  | "shortest";

export interface RoutePathOptions {
  isOutAndBack?: boolean;
  useHills?: number;
  bRouterProfile?: BRouterFootProfile;
  alternativeIdx?: number;
}

export interface RoutingDeps {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  useCache?: boolean;
  useCircuitBreaker?: boolean;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  deadlineMs?: number;
  skipValhallaHeight?: boolean;
  terrariumZoom?: number;
  halfOpenProbeProvider?: RoutingProviderKey;
}

export interface RoutedPathResult {
  routingProvider: RouteCandidate["routingProvider"];
  elevationProvider: RouteCandidate["elevationProvider"];
  distanceMeters: number;
  durationSeconds: number;
  coordinates: GeoPoint[];
}

export type DemElevationProvider =
  | "open-meteo"
  | "valhalla-height"
  | "aws-terrarium"
  | "opentopodata";

export type RoutingProviderKey =
  | "valhalla"
  | "valhalla-height"
  | "brouter"
  | "brouter-m11n"
  | "fossgis-osrm"
  | "open-meteo"
  | "aws-terrarium"
  | "opentopodata";

export interface DecodedTerrariumTile {
  width: number;
  height: number;
  channels: 3 | 4;
  pixels: Uint8Array;
}

const providerCooldownUntil = new Map<RoutingProviderKey, number>();
const providerFailureStreak = new Map<RoutingProviderKey, number>();
const elevationGridCache = new Map<
  string,
  { ele: number; provider: DemElevationProvider; expiresAt: number }
>();
const terrariumTileCache = new Map<
  string,
  { tile: DecodedTerrariumTile; expiresAt: number }
>();
const terrariumInFlight = new Map<string, Promise<DecodedTerrariumTile>>();

let lastOpenTopoDataRequestAt = 0;
let openTopoDataQueue: Promise<void> = Promise.resolve();
let lastFossgisOsrmRequestAt = 0;
let fossgisOsrmQueue: Promise<void> = Promise.resolve();

const errorRetryAfterMs = new WeakMap<GeoServiceError, number>();
const errorResponsePayloads = new WeakMap<
  GeoServiceError,
  { parsed: unknown; rawText: string }
>();
const timedOutErrors = new WeakSet<GeoServiceError>();
const budgetExhaustedErrors = new WeakSet<GeoServiceError>();

export function resetProviderCooldowns(): void {
  providerCooldownUntil.clear();
  providerFailureStreak.clear();
  lastFossgisOsrmRequestAt = 0;
  fossgisOsrmQueue = Promise.resolve();
}

export function clearElevationCache(): void {
  elevationGridCache.clear();
  terrariumTileCache.clear();
}

export function resetDemThrottles(): void {
  lastOpenTopoDataRequestAt = 0;
  openTopoDataQueue = Promise.resolve();
}

function getNow(deps?: RoutingDeps): number {
  return (deps?.nowFn ?? Date.now)();
}

function shouldUseCache(deps?: RoutingDeps): boolean {
  return deps?.useCache ?? deps?.fetchFn === undefined;
}

function shouldUseCircuitBreaker(deps?: RoutingDeps): boolean {
  return deps?.useCircuitBreaker ?? deps?.fetchFn === undefined;
}

interface TimeoutResolution {
  timeoutMs: number;
  clampedByDeadline: boolean;
}

function resolveTimeoutInfo(
  deps?: RoutingDeps,
  defaultMs = DEFAULT_ROUTING_TIMEOUT_MS
): TimeoutResolution {
  const base = deps?.timeoutMs ?? defaultMs;
  if (deps?.deadlineMs === undefined) {
    return { timeoutMs: base, clampedByDeadline: false };
  }
  const remaining = deps.deadlineMs - getNow(deps);
  if (remaining <= 0) {
    return { timeoutMs: 0, clampedByDeadline: true };
  }
  return {
    timeoutMs: Math.min(base, remaining),
    clampedByDeadline: remaining < base,
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(
  headerVal: string | null,
  nowMs: number
): number | undefined {
  if (!headerVal) {
    return undefined;
  }
  const trimmed = headerVal.trim();
  if (!trimmed) {
    return undefined;
  }
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(OPEN_METEO_MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs) && targetMs > nowMs) {
    return Math.min(OPEN_METEO_MAX_RETRY_AFTER_MS, targetMs - nowMs);
  }
  return undefined;
}

function getProviderFailureThreshold(provider: RoutingProviderKey): number {
  if (provider === "brouter-m11n" || provider === "fossgis-osrm") {
    return 3;
  }
  return 1;
}

function recordProviderSuccess(
  provider: RoutingProviderKey,
  deps?: RoutingDeps
): void {
  if (!shouldUseCircuitBreaker(deps)) {
    return;
  }
  providerFailureStreak.delete(provider);
  providerCooldownUntil.delete(provider);
}

function isProviderInCooldown(
  provider: RoutingProviderKey,
  deps?: RoutingDeps
): boolean {
  if (!shouldUseCircuitBreaker(deps)) {
    return false;
  }
  if (deps?.halfOpenProbeProvider === provider) {
    return false;
  }
  const until = providerCooldownUntil.get(provider);
  if (until === undefined) {
    return false;
  }
  const now = getNow(deps);
  if (until > now) {
    return true;
  }
  providerCooldownUntil.delete(provider);
  return false;
}

function tripProviderCooldown(
  provider: RoutingProviderKey,
  err: unknown,
  deps?: RoutingDeps
): void {
  if (!shouldUseCircuitBreaker(deps)) {
    return;
  }
  if (err instanceof GeoServiceError) {
    if (err.code === "ROUTING_UNROUTABLE" || err.code === "INVALID_INPUT") {
      return;
    }
    if (budgetExhaustedErrors.has(err)) {
      return;
    }
  }

  const threshold = getProviderFailureThreshold(provider);
  const isHalfOpenProbe = deps?.halfOpenProbeProvider === provider;
  if (!isHalfOpenProbe && threshold > 1) {
    const nextStreak = (providerFailureStreak.get(provider) ?? 0) + 1;
    if (nextStreak < threshold) {
      providerFailureStreak.set(provider, nextStreak);
      return;
    }
  }
  providerFailureStreak.delete(provider);

  const now = getNow(deps);
  if (provider === "brouter-m11n" || provider === "fossgis-osrm") {
    providerCooldownUntil.set(provider, now + FALLBACK_COOLDOWN_MS);
    return;
  }

  if (err instanceof GeoServiceError) {
    if (provider === "open-meteo" && err.status === 429) {
      const retryAfter = errorRetryAfterMs.get(err);
      if (/daily/i.test(err.message)) {
        const duration =
          retryAfter !== undefined
            ? Math.min(OPEN_METEO_MAX_RETRY_AFTER_MS, retryAfter)
            : OPEN_METEO_DAILY_COOLDOWN_MS;
        providerCooldownUntil.set(provider, now + duration);
        return;
      }
      const duration =
        retryAfter !== undefined
          ? Math.min(OPEN_METEO_MAX_RETRY_AFTER_MS, retryAfter)
          : PROVIDER_COOLDOWN_RATE_LIMIT_MS;
      providerCooldownUntil.set(provider, now + duration);
      return;
    }
    if (err.status === 403 || err.status === 429) {
      providerCooldownUntil.set(
        provider,
        now + PROVIDER_COOLDOWN_RATE_LIMIT_MS
      );
      return;
    }
  }
  providerCooldownUntil.set(provider, now + PROVIDER_COOLDOWN_TRANSIENT_MS);
}

export function decodePolyline6(
  encoded: string
): Array<{ lat: number; lon: number }> {
  if (!encoded) {
    return [];
  }

  const coords: Array<{ lat: number; lon: number }> = [];
  let index = 0;
  let lat = 0;
  let lon = 0;

  const readDelta = (): number => {
    let shift = 0;
    let result = 0;
    let byte: number;

    do {
      if (index >= encoded.length) {
        throw new GeoServiceError(
          "ROUTING_PARSE_ERROR",
          "Truncated polyline6 payload.",
          502
        );
      }
      byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0) {
        throw new GeoServiceError(
          "ROUTING_PARSE_ERROR",
          "Invalid character in polyline6 payload.",
          502
        );
      }
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    return (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
  };

  while (index < encoded.length) {
    lat += readDelta();
    lon += readDelta();

    const decodedLat = lat * 1e-6;
    const decodedLon = lon * 1e-6;

    if (!isValidLatLon(decodedLat, decodedLon)) {
      throw new GeoServiceError(
        "ROUTING_PARSE_ERROR",
        "Decoded polyline6 coordinate out of bounds.",
        502
      );
    }

    coords.push({ lat: decodedLat, lon: decodedLon });
  }

  return coords;
}

function sanitizeNonStandardJson(text: string): string {
  return text.replace(
    /"(?:\\.|[^"\\])*"|([:,\[])\s*-?Infinity\b|([:,\[])\s*-?∞/g,
    (match, prefixWord, prefixSymbol) => {
      const prefix = prefixWord ?? prefixSymbol;
      return prefix !== undefined ? `${prefix}null` : match;
    }
  );
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch,
  timeoutMs: number,
  errorCode: string,
  nowMs = Date.now(),
  clampedByDeadline = false
): Promise<{ status: number; data: unknown }> {
  if (timeoutMs <= 0) {
    const err = new GeoServiceError(
      errorCode,
      "Request skipped because time budget was exhausted.",
      502
    );
    budgetExhaustedErrors.add(err);
    throw err;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        try {
          parsed = JSON.parse(sanitizeNonStandardJson(text));
        } catch {
          parsed = text;
        }
      }
    }

    if (!response.ok) {
      const err = new GeoServiceError(
        errorCode,
        `Upstream HTTP ${response.status}${
          text ? `: ${text.slice(0, 200)}` : ""
        }`,
        response.status >= 400 && response.status < 500 ? response.status : 502
      );
      errorResponsePayloads.set(err, {
        parsed,
        rawText: text.slice(0, 4_000),
      });
      const retryAfter = parseRetryAfterMs(
        response.headers?.get?.("retry-after") ?? null,
        nowMs
      );
      if (retryAfter !== undefined) {
        errorRetryAfterMs.set(err, retryAfter);
      }
      throw err;
    }

    return { status: response.status, data: parsed };
  } catch (err) {
    if (err instanceof GeoServiceError) {
      throw err;
    }
    if (timedOut) {
      const timeoutErr = new GeoServiceError(
        errorCode,
        clampedByDeadline
          ? `${errorCode} request aborted at time budget (${timeoutMs} ms).`
          : `${errorCode} request timed out after ${timeoutMs} ms.`,
        502
      );
      if (clampedByDeadline) {
        budgetExhaustedErrors.add(timeoutErr);
      } else {
        timedOutErrors.add(timeoutErr);
      }
      throw timeoutErr;
    }
    const message = err instanceof Error ? err.message : "Network request failed.";
    throw new GeoServiceError(errorCode, message, 502);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBinaryWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  errorCode: string,
  clampedByDeadline = false
): Promise<Buffer> {
  if (timeoutMs <= 0) {
    const err = new GeoServiceError(
      errorCode,
      "Request skipped because time budget was exhausted.",
      502
    );
    budgetExhaustedErrors.add(err);
    throw err;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetchFn(url, {
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new GeoServiceError(
        errorCode,
        `Upstream binary HTTP ${response.status}`,
        response.status >= 400 && response.status < 500 ? response.status : 502
      );
    }
    const arr = await response.arrayBuffer();
    return Buffer.from(arr);
  } catch (err) {
    if (err instanceof GeoServiceError) {
      throw err;
    }
    if (timedOut) {
      const timeoutErr = new GeoServiceError(
        errorCode,
        clampedByDeadline
          ? `${errorCode} binary request aborted at time budget (${timeoutMs} ms).`
          : `${errorCode} binary request timed out after ${timeoutMs} ms.`,
        502
      );
      if (clampedByDeadline) {
        budgetExhaustedErrors.add(timeoutErr);
      } else {
        timedOutErrors.add(timeoutErr);
      }
      throw timeoutErr;
    }
    const message =
      err instanceof Error ? err.message : "Binary network request failed.";
    throw new GeoServiceError(errorCode, message, 502);
  } finally {
    clearTimeout(timer);
  }
}

function attachCumulativeDistances(points: GeoPoint[]): GeoPoint[] {
  let cumDist = 0;
  return points.map((pt, idx) => {
    if (idx > 0) {
      const prev = points[idx - 1];
      cumDist += haversineMeters(prev.lat, prev.lon, pt.lat, pt.lon);
    }
    return {
      ...pt,
      distMeters: cumDist,
    };
  });
}

function cumulativeDistanceOf(coords: Array<{ lat: number; lon: number }>): number {
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    total += haversineMeters(
      coords[i - 1].lat,
      coords[i - 1].lon,
      coords[i].lat,
      coords[i].lon
    );
  }
  return total;
}

function assertRoutableGeometry(
  providerName: string,
  waypoints: RoutingWaypoint[],
  parsedPoints: Array<{ lat: number; lon: number }>,
  reportedDistanceMeters?: number
): number {
  const snapDistance = haversineMeters(
    waypoints[0].lat,
    waypoints[0].lon,
    parsedPoints[0].lat,
    parsedPoints[0].lon
  );
  if (snapDistance > MAX_START_SNAP_DISTANCE_METERS) {
    throw new GeoServiceError(
      "ROUTING_UNROUTABLE",
      `${providerName} snapped route start ${Math.round(
        snapDistance
      )}m away from the requested starting location.`,
      422
    );
  }

  const cumulativeDist = cumulativeDistanceOf(parsedPoints);
  const hasReported =
    typeof reportedDistanceMeters === "number" &&
    Number.isFinite(reportedDistanceMeters);
  const distanceMeters =
    hasReported && reportedDistanceMeters > 0
      ? reportedDistanceMeters
      : cumulativeDist;

  if (
    (hasReported && reportedDistanceMeters <= MIN_ROUTED_DISTANCE_METERS) ||
    distanceMeters <= MIN_ROUTED_DISTANCE_METERS ||
    cumulativeDist <= MIN_ROUTED_DISTANCE_METERS
  ) {
    throw new GeoServiceError(
      "ROUTING_UNROUTABLE",
      `${providerName} returned a degenerate route (${Math.round(
        distanceMeters
      )}m).`,
      422
    );
  }

  const waypointSpanMeters = cumulativeDistanceOf(waypoints);
  const maxCollapsedMeters = Math.max(
    MIN_COLLAPSED_ROUTED_DISTANCE_METERS,
    Math.min(1_000, waypointSpanMeters * 0.05)
  );
  if (
    waypointSpanMeters >= MIN_WAYPOINT_SPAN_FOR_COLLAPSE_CHECK_METERS &&
    Math.min(distanceMeters, cumulativeDist) < maxCollapsedMeters &&
    (distanceMeters < waypointSpanMeters * MIN_ROUTED_TO_WAYPOINT_SPAN_RATIO ||
      cumulativeDist < waypointSpanMeters * MIN_ROUTED_TO_WAYPOINT_SPAN_RATIO)
  ) {
    throw new GeoServiceError(
      "ROUTING_UNROUTABLE",
      `${providerName} collapsed a ${Math.round(
        waypointSpanMeters
      )}m waypoint route to ${Math.round(
        Math.min(distanceMeters, cumulativeDist)
      )}m.`,
      422
    );
  }

  return distanceMeters;
}

function assertRoutableElevations(
  providerName: string,
  elevations: number[]
): void {
  const finite = elevations
    .filter((e) => Number.isFinite(e))
    .sort((a, b) => a - b);
  if (finite.length === 0) {
    return;
  }
  const mid = Math.floor(finite.length / 2);
  const median =
    finite.length % 2 === 0
      ? (finite[mid - 1] + finite[mid]) / 2
      : finite[mid];
  if (median < MIN_ROUTABLE_MEDIAN_ELEVATION_METERS) {
    throw new GeoServiceError(
      "ROUTING_UNROUTABLE",
      `${providerName} returned sub-sea-level bathymetric elevations (median ${Math.round(
        median
      )}m).`,
      422
    );
  }
}

function elevationGridKey(lat: number, lon: number): string {
  const qLat = (
    Math.round(lat / ELEVATION_GRID_STEP_DEG) * ELEVATION_GRID_STEP_DEG
  ).toFixed(4);
  const qLon = (
    Math.round(lon / ELEVATION_GRID_STEP_DEG) * ELEVATION_GRID_STEP_DEG
  ).toFixed(4);
  return `${qLat},${qLon}`;
}

function getCachedElevationEntry(
  key: string,
  now: number
): { ele: number; provider: DemElevationProvider } | null {
  const entry = elevationGridCache.get(key);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= now) {
    elevationGridCache.delete(key);
    return null;
  }
  // Refresh LRU order
  elevationGridCache.delete(key);
  elevationGridCache.set(key, entry);
  return { ele: entry.ele, provider: entry.provider };
}

function setCachedElevationEntry(
  key: string,
  ele: number,
  provider: DemElevationProvider,
  now: number
): void {
  if (elevationGridCache.has(key)) {
    elevationGridCache.delete(key);
  } else if (elevationGridCache.size >= ELEVATION_CACHE_MAX_ENTRIES) {
    const oldestKey = elevationGridCache.keys().next().value;
    if (oldestKey !== undefined) {
      elevationGridCache.delete(oldestKey);
    }
  }
  elevationGridCache.set(key, {
    ele,
    provider,
    expiresAt: now + ELEVATION_CACHE_TTL_MS,
  });
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodeTerrariumPng(buffer: Buffer): DecodedTerrariumTile {
  if (
    buffer.length < 8 + 12 + 13 ||
    !buffer.subarray(0, 8).equals(PNG_SIGNATURE)
  ) {
    throw new GeoServiceError(
      "ELEVATION_UNAVAILABLE",
      "Invalid PNG signature in Terrarium elevation tile.",
      502
    );
  }

  let offset = 8;
  let sawIhdr = false;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > buffer.length) {
      throw new GeoServiceError(
        "ELEVATION_UNAVAILABLE",
        `Truncated PNG chunk (${type}) in Terrarium tile.`,
        502
      );
    }

    if (type === "IHDR") {
      if (length !== 13) {
        throw new GeoServiceError(
          "ELEVATION_UNAVAILABLE",
          "Invalid IHDR chunk length in Terrarium PNG.",
          502
        );
      }
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
      const compression = buffer[dataStart + 10];
      const filterMethod = buffer[dataStart + 11];
      const interlace = buffer[dataStart + 12];

      if (
        width !== TERRARIUM_TILE_SIZE ||
        height !== TERRARIUM_TILE_SIZE ||
        bitDepth !== 8 ||
        (colorType !== 2 && colorType !== 6) ||
        compression !== 0 ||
        filterMethod !== 0 ||
        interlace !== 0
      ) {
        throw new GeoServiceError(
          "ELEVATION_UNAVAILABLE",
          `Unsupported Terrarium PNG format (${width}x${height}, depth=${bitDepth}, color=${colorType}, interlace=${interlace}).`,
          502
        );
      }
      sawIhdr = true;
    } else if (type === "IDAT") {
      idatChunks.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  if (!sawIhdr || idatChunks.length === 0) {
    throw new GeoServiceError(
      "ELEVATION_UNAVAILABLE",
      "Terrarium PNG missing IHDR or IDAT chunk.",
      502
    );
  }

  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    throw new GeoServiceError(
      "ELEVATION_UNAVAILABLE",
      "Failed to decompress Terrarium PNG IDAT stream.",
      502
    );
  }

  const channels: 3 | 4 = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const expectedLength = height * (1 + stride);
  if (raw.length < expectedLength) {
    throw new GeoServiceError(
      "ELEVATION_UNAVAILABLE",
      "Decompressed Terrarium PNG scanlines truncated.",
      502
    );
  }

  const pixels = new Uint8Array(width * height * channels);

  for (let y = 0; y < height; y++) {
    const rawRowStart = y * (1 + stride);
    const filterType = raw[rawRowStart];
    const rowDataStart = rawRowStart + 1;
    const outRowStart = y * stride;

    for (let i = 0; i < stride; i++) {
      const x = raw[rowDataStart + i];
      const a = i >= channels ? pixels[outRowStart + i - channels] : 0;
      const b = y > 0 ? pixels[outRowStart - stride + i] : 0;
      const c =
        y > 0 && i >= channels ? pixels[outRowStart - stride + i - channels] : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = x;
          break;
        case 1:
          recon = (x + a) & 0xff;
          break;
        case 2:
          recon = (x + b) & 0xff;
          break;
        case 3:
          recon = (x + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          recon = (x + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new GeoServiceError(
            "ELEVATION_UNAVAILABLE",
            `Unsupported PNG scanline filter type ${filterType}.`,
            502
          );
      }
      pixels[outRowStart + i] = recon;
    }
  }

  return { width, height, channels, pixels };
}

export function latLonToTerrariumTilePixel(
  lat: number,
  lon: number,
  zoom = TERRARIUM_DEFAULT_ZOOM
): { tileX: number; tileY: number; px: number; py: number } {
  const n = 2 ** zoom;
  const clampedLat = Math.max(
    -MAX_WEB_MERCATOR_LAT,
    Math.min(MAX_WEB_MERCATOR_LAT, lat)
  );
  const normLon = ((((lon + 180) % 360) + 360) % 360) - 180;
  const xFloat = ((normLon + 180) / 360) * n;
  const latRad = (clampedLat * Math.PI) / 180;
  const yFloat =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) *
    n;

  const tileX = ((Math.floor(xFloat) % n) + n) % n;
  const tileY = Math.max(0, Math.min(n - 1, Math.floor(yFloat)));

  const px = (xFloat - Math.floor(xFloat)) * TERRARIUM_TILE_SIZE;
  const py = (yFloat - Math.floor(yFloat)) * TERRARIUM_TILE_SIZE;

  return { tileX, tileY, px, py };
}

function readTerrariumPixelEle(
  tile: DecodedTerrariumTile,
  x: number,
  y: number
): number {
  const cx = Math.max(0, Math.min(tile.width - 1, x));
  const cy = Math.max(0, Math.min(tile.height - 1, y));
  const idx = (cy * tile.width + cx) * tile.channels;
  const r = tile.pixels[idx];
  const g = tile.pixels[idx + 1];
  const b = tile.pixels[idx + 2];
  return r * 256 + g + b / 256 - 32768;
}

export function sampleTerrariumElevation(
  tile: DecodedTerrariumTile,
  px: number,
  py: number
): number {
  const u = Math.max(0, Math.min(tile.width - 1, px - 0.5));
  const v = Math.max(0, Math.min(tile.height - 1, py - 0.5));
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const x1 = Math.min(tile.width - 1, x0 + 1);
  const y1 = Math.min(tile.height - 1, y0 + 1);
  const tx = u - x0;
  const ty = v - y0;

  const e00 = readTerrariumPixelEle(tile, x0, y0);
  const e10 = readTerrariumPixelEle(tile, x1, y0);
  const e01 = readTerrariumPixelEle(tile, x0, y1);
  const e11 = readTerrariumPixelEle(tile, x1, y1);

  return (
    e00 * (1 - tx) * (1 - ty) +
    e10 * tx * (1 - ty) +
    e01 * (1 - tx) * ty +
    e11 * tx * ty
  );
}

async function getTerrariumTile(
  zoom: number,
  tileX: number,
  tileY: number,
  deps?: RoutingDeps
): Promise<DecodedTerrariumTile> {
  const tileKey = `${zoom}/${tileX}/${tileY}`;
  const useCache = shouldUseCache(deps);
  const now = getNow(deps);

  if (useCache) {
    const cached = terrariumTileCache.get(tileKey);
    if (cached) {
      if (cached.expiresAt > now) {
        terrariumTileCache.delete(tileKey);
        terrariumTileCache.set(tileKey, cached);
        return cached.tile;
      }
      terrariumTileCache.delete(tileKey);
    }

    const existingPromise = terrariumInFlight.get(tileKey);
    if (existingPromise) {
      return existingPromise;
    }
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const { timeoutMs, clampedByDeadline } = resolveTimeoutInfo(
    deps,
    DEFAULT_ROUTING_TIMEOUT_MS
  );
  const url = `${AWS_TERRARIUM_TILE_URL}/${zoom}/${tileX}/${tileY}.png`;

  const loadPromise = (async (): Promise<DecodedTerrariumTile> => {
    const buffer = await fetchBinaryWithTimeout(
      url,
      fetchFn,
      timeoutMs,
      "ELEVATION_UNAVAILABLE",
      clampedByDeadline
    );
    const tile = decodeTerrariumPng(buffer);

    if (useCache) {
      const writeNow = getNow(deps);
      if (terrariumTileCache.has(tileKey)) {
        terrariumTileCache.delete(tileKey);
      } else if (terrariumTileCache.size >= TERRARIUM_TILE_CACHE_MAX_ENTRIES) {
        const oldestKey = terrariumTileCache.keys().next().value;
        if (oldestKey !== undefined) {
          terrariumTileCache.delete(oldestKey);
        }
      }
      terrariumTileCache.set(tileKey, {
        tile,
        expiresAt: writeNow + TERRARIUM_TILE_CACHE_TTL_MS,
      });
    }

    return tile;
  })();

  if (useCache) {
    terrariumInFlight.set(tileKey, loadPromise);
    try {
      return await loadPromise;
    } finally {
      terrariumInFlight.delete(tileKey);
    }
  }

  return loadPromise;
}

async function fetchAwsTerrariumElevationsRaw(
  points: Array<{ lat: number; lon: number }>,
  deps?: RoutingDeps
): Promise<number[]> {
  if (points.length === 0) {
    return [];
  }
  const zoom = deps?.terrariumZoom ?? TERRARIUM_DEFAULT_ZOOM;
  const coordsInfo = points.map((pt) =>
    latLonToTerrariumTilePixel(pt.lat, pt.lon, zoom)
  );

  const uniqueTiles = new Map<
    string,
    { tileX: number; tileY: number }
  >();
  for (const info of coordsInfo) {
    const k = `${zoom}/${info.tileX}/${info.tileY}`;
    if (!uniqueTiles.has(k)) {
      uniqueTiles.set(k, { tileX: info.tileX, tileY: info.tileY });
    }
  }

  const decodedTiles = new Map<string, DecodedTerrariumTile>();
  await Promise.all(
    Array.from(uniqueTiles.entries()).map(async ([k, { tileX, tileY }]) => {
      const tile = await getTerrariumTile(zoom, tileX, tileY, deps);
      decodedTiles.set(k, tile);
    })
  );

  return coordsInfo.map((info) => {
    const k = `${zoom}/${info.tileX}/${info.tileY}`;
    const tile = decodedTiles.get(k)!;
    return sampleTerrariumElevation(tile, info.px, info.py);
  });
}

async function fetchOpenMeteoElevationsRaw(
  points: Array<{ lat: number; lon: number }>,
  deps?: RoutingDeps
): Promise<number[]> {
  if (points.length === 0) {
    return [];
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const nowMs = getNow(deps);
  const rawElevations: Array<number | undefined> = [];

  for (let offset = 0; offset < points.length; offset += OPEN_METEO_MAX_COORDS) {
    const chunk = points.slice(offset, offset + OPEN_METEO_MAX_COORDS);
    const lats = chunk.map((p) => p.lat.toFixed(6)).join(",");
    const lons = chunk.map((p) => p.lon.toFixed(6)).join(",");
    const url = `${OPEN_METEO_ELEVATION_URL}?latitude=${lats}&longitude=${lons}`;
    const { timeoutMs, clampedByDeadline } = resolveTimeoutInfo(
      deps,
      DEFAULT_ROUTING_TIMEOUT_MS
    );

    const { data } = await fetchJsonWithTimeout(
      url,
      { headers: { Accept: "application/json" } },
      fetchFn,
      timeoutMs,
      "ELEVATION_UNAVAILABLE",
      nowMs,
      clampedByDeadline
    );

    const elevArray = (data as { elevation?: unknown })?.elevation;
    if (!Array.isArray(elevArray) || elevArray.length !== chunk.length) {
      throw new GeoServiceError(
        "ELEVATION_UNAVAILABLE",
        "Open-Meteo returned an unexpected elevation payload length.",
        502
      );
    }

    for (const val of elevArray) {
      if (typeof val === "number" && Number.isFinite(val)) {
        rawElevations.push(val);
      } else {
        rawElevations.push(undefined);
      }
    }
  }

  try {
    return interpolateMissingElevations(rawElevations).elevations;
  } catch {
    throw new GeoServiceError(
      "ELEVATION_UNAVAILABLE",
      "Open-Meteo returned no valid elevation values.",
      502
    );
  }
}

async function fetchValhallaHeightElevationsRaw(
  points: Array<{ lat: number; lon: number }>,
  deps?: RoutingDeps
): Promise<number[]> {
  if (points.length === 0) {
    return [];
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const nowMs = getNow(deps);
  const MAX_VALHALLA_HEIGHT_POINTS = 1_500;
  const rawElevations: Array<number | undefined> = [];

  for (
    let offset = 0;
    offset < points.length;
    offset += MAX_VALHALLA_HEIGHT_POINTS
  ) {
    const chunk = points.slice(offset, offset + MAX_VALHALLA_HEIGHT_POINTS);
    const { timeoutMs, clampedByDeadline } = resolveTimeoutInfo(
      deps,
      DEFAULT_ROUTING_TIMEOUT_MS
    );
    const { data } = await fetchJsonWithTimeout(
      VALHALLA_HEIGHT_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          shape: chunk.map((p) => ({ lat: p.lat, lon: p.lon })),
          range: false,
        }),
      },
      fetchFn,
      timeoutMs,
      "ELEVATION_UNAVAILABLE",
      nowMs,
      clampedByDeadline
    );

    const parsedHeight = data as ValhallaHeightResponse;
    const chunkVals: Array<number | undefined> | null = Array.isArray(
      parsedHeight?.height
    )
      ? parsedHeight.height.map((v) =>
          typeof v === "number" && Number.isFinite(v) ? v : undefined
        )
      : Array.isArray(parsedHeight?.range_height)
        ? parsedHeight.range_height.map((pair) =>
            Array.isArray(pair) &&
            typeof pair[1] === "number" &&
            Number.isFinite(pair[1])
              ? pair[1]
              : undefined
          )
        : null;

    if (!chunkVals || chunkVals.length !== chunk.length) {
      throw new GeoServiceError(
        "ELEVATION_UNAVAILABLE",
        "Valhalla /height returned an unexpected elevation payload length.",
        502
      );
    }

    rawElevations.push(...chunkVals);
  }

  try {
    return interpolateMissingElevations(rawElevations).elevations;
  } catch {
    throw new GeoServiceError(
      "ELEVATION_UNAVAILABLE",
      "Valhalla /height returned no valid elevation values.",
      502
    );
  }
}

async function withFossgisOsrmThrottle<T>(
  deps: RoutingDeps | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const bypassSleep =
    deps?.fetchFn !== undefined && deps?.sleepFn === undefined;
  if (bypassSleep) {
    return fn();
  }
  const sleep = deps?.sleepFn ?? defaultSleep;

  const task = fossgisOsrmQueue.then(async () => {
    const now = getNow(deps);
    const elapsed = now - lastFossgisOsrmRequestAt;
    const waitMs =
      lastFossgisOsrmRequestAt > 0 && elapsed < FOSSGIS_OSRM_MIN_INTERVAL_MS
        ? FOSSGIS_OSRM_MIN_INTERVAL_MS - elapsed
        : 0;

    if (waitMs > 0) {
      if (deps?.deadlineMs !== undefined) {
        const remaining = deps.deadlineMs - now;
        if (remaining <= waitMs + 250) {
          const err = new GeoServiceError(
            "ROUTING_UNAVAILABLE",
            "FOSSGIS OSRM request skipped because time budget cannot wait for rate-limit.",
            502
          );
          budgetExhaustedErrors.add(err);
          throw err;
        }
      }
      await sleep(waitMs);
    }

    lastFossgisOsrmRequestAt = getNow(deps);
    return fn();
  });

  fossgisOsrmQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

async function withOpenTopoDataThrottle<T>(
  deps: RoutingDeps | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const bypassSleep =
    deps?.fetchFn !== undefined && deps?.sleepFn === undefined;
  const sleep = deps?.sleepFn ?? defaultSleep;

  const task = openTopoDataQueue.then(async () => {
    const now = getNow(deps);
    const elapsed = now - lastOpenTopoDataRequestAt;
    const waitMs =
      lastOpenTopoDataRequestAt > 0 && elapsed < OPENTOPODATA_MIN_INTERVAL_MS
        ? OPENTOPODATA_MIN_INTERVAL_MS - elapsed
        : 0;

    if (!bypassSleep && waitMs > 0) {
      if (deps?.deadlineMs !== undefined) {
        const remaining = deps.deadlineMs - now;
        if (remaining <= waitMs + 250) {
          const err = new GeoServiceError(
            "ELEVATION_UNAVAILABLE",
            "OpenTopoData request skipped because time budget cannot wait for rate-limit.",
            502
          );
          budgetExhaustedErrors.add(err);
          throw err;
        }
      }
      await sleep(waitMs);
    }

    lastOpenTopoDataRequestAt = getNow(deps);
    return fn();
  });

  openTopoDataQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

async function fetchOpenTopoDataElevationsRaw(
  points: Array<{ lat: number; lon: number }>,
  deps?: RoutingDeps
): Promise<number[]> {
  if (points.length === 0) {
    return [];
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const rawElevations: Array<number | undefined> = [];

  for (
    let offset = 0;
    offset < points.length;
    offset += OPENTOPODATA_MAX_COORDS
  ) {
    const chunk = points.slice(offset, offset + OPENTOPODATA_MAX_COORDS);
    const locations = chunk
      .map((p) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`)
      .join("|");

    const { data } = await withOpenTopoDataThrottle(deps, () => {
      const { timeoutMs, clampedByDeadline } = resolveTimeoutInfo(
        deps,
        DEFAULT_ROUTING_TIMEOUT_MS
      );
      return fetchJsonWithTimeout(
        OPENTOPODATA_MAPZEN_URL,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ locations }),
        },
        fetchFn,
        timeoutMs,
        "ELEVATION_UNAVAILABLE",
        getNow(deps),
        clampedByDeadline
      );
    });

    const payload = data as {
      status?: unknown;
      results?: Array<{ elevation?: unknown }>;
    };
    if (
      payload?.status !== "OK" ||
      !Array.isArray(payload.results) ||
      payload.results.length !== chunk.length
    ) {
      throw new GeoServiceError(
        "ELEVATION_UNAVAILABLE",
        "OpenTopoData returned an unexpected elevation payload.",
        502
      );
    }

    for (const r of payload.results) {
      if (typeof r?.elevation === "number" && Number.isFinite(r.elevation)) {
        rawElevations.push(r.elevation);
      } else {
        rawElevations.push(undefined);
      }
    }
  }

  try {
    return interpolateMissingElevations(rawElevations).elevations;
  } catch {
    throw new GeoServiceError(
      "ELEVATION_UNAVAILABLE",
      "OpenTopoData returned no valid elevation values.",
      502
    );
  }
}

export async function fetchOpenMeteoElevations(
  points: Array<{ lat: number; lon: number }>,
  deps?: RoutingDeps
): Promise<number[]> {
  if (points.length === 0) {
    return [];
  }

  if (!shouldUseCache(deps)) {
    return fetchOpenMeteoElevationsRaw(points, deps);
  }

  const now = getNow(deps);
  const keys = points.map((p) => elevationGridKey(p.lat, p.lon));
  const cachedValues = new Array<number | undefined>(points.length);
  const missingByKey = new Map<string, { lat: number; lon: number }>();

  for (let i = 0; i < points.length; i++) {
    const hit = getCachedElevationEntry(keys[i], now);
    if (hit !== null) {
      cachedValues[i] = hit.ele;
    } else if (!missingByKey.has(keys[i])) {
      missingByKey.set(keys[i], points[i]);
    }
  }

  if (missingByKey.size === 0) {
    return cachedValues as number[];
  }

  const missingKeys = Array.from(missingByKey.keys());
  const missingPoints = Array.from(missingByKey.values());
  const fetched = await fetchOpenMeteoElevationsRaw(missingPoints, deps);
  const writeNow = getNow(deps);

  const resolvedMap = new Map<string, number>();
  for (let i = 0; i < missingKeys.length; i++) {
    resolvedMap.set(missingKeys[i], fetched[i]);
    setCachedElevationEntry(missingKeys[i], fetched[i], "open-meteo", writeNow);
  }

  return keys.map((k, i) => cachedValues[i] ?? resolvedMap.get(k)!);
}

export async function fetchDemElevations(
  points: Array<{ lat: number; lon: number }>,
  deps?: RoutingDeps
): Promise<{
  elevations: number[];
  elevationProvider: DemElevationProvider;
}> {
  if (points.length === 0) {
    return {
      elevations: [],
      elevationProvider:
        deps?.fetchFn !== undefined ? "open-meteo" : "aws-terrarium",
    };
  }

  const useCache = shouldUseCache(deps);
  const now = getNow(deps);
  const keys = useCache
    ? points.map((p) => elevationGridKey(p.lat, p.lon))
    : [];
  const cachedValues = useCache
    ? new Array<number | undefined>(points.length)
    : [];
  const missingByKey = new Map<string, { lat: number; lon: number }>();
  let lastCachedProvider: DemElevationProvider | undefined;

  if (useCache) {
    for (let i = 0; i < points.length; i++) {
      const hit = getCachedElevationEntry(keys[i], now);
      if (hit !== null) {
        cachedValues[i] = hit.ele;
        lastCachedProvider = hit.provider;
      } else if (!missingByKey.has(keys[i])) {
        missingByKey.set(keys[i], points[i]);
      }
    }

    if (missingByKey.size === 0) {
      return {
        elevations: cachedValues as number[],
        elevationProvider: lastCachedProvider ?? "aws-terrarium",
      };
    }
  }

  const queryPoints = useCache ? Array.from(missingByKey.values()) : points;
  const providerOrder: DemElevationProvider[] =
    deps?.fetchFn !== undefined
      ? ["open-meteo", "valhalla-height", "aws-terrarium", "opentopodata"]
      : ["aws-terrarium", "open-meteo", "valhalla-height", "opentopodata"];

  const errors: unknown[] = [];

  for (const provider of providerOrder) {
    if (provider === "valhalla-height" && deps?.skipValhallaHeight) {
      continue;
    }
    if (isProviderInCooldown(provider, deps)) {
      continue;
    }
    if (deps?.deadlineMs !== undefined && deps.deadlineMs - getNow(deps) <= 0) {
      break;
    }

    try {
      let fetched: number[];
      switch (provider) {
        case "aws-terrarium":
          fetched = await fetchAwsTerrariumElevationsRaw(queryPoints, deps);
          break;
        case "open-meteo":
          fetched = await fetchOpenMeteoElevationsRaw(queryPoints, deps);
          break;
        case "valhalla-height":
          fetched = await fetchValhallaHeightElevationsRaw(queryPoints, deps);
          break;
        case "opentopodata":
          fetched = await fetchOpenTopoDataElevationsRaw(queryPoints, deps);
          break;
      }

      recordProviderSuccess(provider, deps);

      if (!useCache) {
        return { elevations: fetched, elevationProvider: provider };
      }

      const missingKeys = Array.from(missingByKey.keys());
      const writeNow = getNow(deps);
      const resolvedMap = new Map<string, number>();
      for (let i = 0; i < missingKeys.length; i++) {
        resolvedMap.set(missingKeys[i], fetched[i]);
        setCachedElevationEntry(missingKeys[i], fetched[i], provider, writeNow);
      }

      return {
        elevations: keys.map((k, i) => cachedValues[i] ?? resolvedMap.get(k)!),
        elevationProvider: provider,
      };
    } catch (err) {
      tripProviderCooldown(provider, err, deps);
      errors.push(err);
    }
  }

  const detail = errors
    .map((e) => (e instanceof Error ? e.message : String(e)))
    .join("; ");
  throw new GeoServiceError(
    "ELEVATION_UNAVAILABLE",
    detail
      ? `All elevation providers failed: ${detail}`
      : "All elevation providers are temporarily unavailable or in cooldown.",
    502
  );
}

async function enrichViaDemSampled(
  coords: Array<{ lat: number; lon: number }>,
  maxSamples = 400,
  deps?: RoutingDeps
): Promise<{
  elevations: number[];
  elevationProvider: DemElevationProvider;
}> {
  const effectiveMaxSamples =
    isProviderInCooldown("aws-terrarium", deps) &&
    isProviderInCooldown("open-meteo", deps)
      ? Math.min(maxSamples, OPENTOPODATA_MAX_COORDS)
      : maxSamples;

  if (coords.length <= effectiveMaxSamples) {
    return fetchDemElevations(coords, deps);
  }

  const sampledIndices: number[] = [];
  for (let i = 0; i < effectiveMaxSamples; i++) {
    const idx = Math.round((i * (coords.length - 1)) / (effectiveMaxSamples - 1));
    if (
      sampledIndices.length === 0 ||
      sampledIndices[sampledIndices.length - 1] !== idx
    ) {
      sampledIndices.push(idx);
    }
  }

  const sampledPoints = sampledIndices.map((idx) => coords[idx]);
  const { elevations: sampledEles, elevationProvider } =
    await fetchDemElevations(sampledPoints, deps);

  // Interpolate by cumulative route distance between sampled indices
  const dists = new Array<number>(coords.length).fill(0);
  for (let i = 1; i < coords.length; i++) {
    dists[i] =
      dists[i - 1] +
      haversineMeters(
        coords[i - 1].lat,
        coords[i - 1].lon,
        coords[i].lat,
        coords[i].lon
      );
  }

  const result = new Array<number>(coords.length);
  for (let k = 0; k < sampledIndices.length - 1; k++) {
    const i0 = sampledIndices[k];
    const i1 = sampledIndices[k + 1];
    const e0 = sampledEles[k];
    const e1 = sampledEles[k + 1];
    const d0 = dists[i0];
    const d1 = dists[i1];
    const dSpan = d1 - d0;

    result[i0] = e0;
    for (let i = i0 + 1; i < i1; i++) {
      const t =
        dSpan > 0 ? (dists[i] - d0) / dSpan : (i - i0) / (i1 - i0);
      result[i] = e0 + t * (e1 - e0);
    }
  }
  result[sampledIndices[sampledIndices.length - 1]] =
    sampledEles[sampledEles.length - 1];

  return { elevations: result, elevationProvider };
}

interface ValhallaRouteResponse {
  error_code?: number;
  error?: string;
  trip?: {
    summary?: {
      length?: number;
      time?: number;
    };
    legs?: Array<{
      shape?: string;
    }>;
  };
}

interface ValhallaHeightResponse {
  range_height?: Array<[number, number | null]>;
  height?: Array<number | null>;
}

const VALHALLA_UNROUTABLE_ERROR_CODES = new Set([170, 171, 172, 442]);
const VALHALLA_UNROUTABLE_PATTERN =
  /no suitable edges|no path|no route|could not find|"error_code"\s*:\s*(?:170|171|172|442)/i;

function classifyValhallaError(err: GeoServiceError): GeoServiceError {
  if (err.status !== 400) {
    return err;
  }
  const payload = errorResponsePayloads.get(err);
  const parsed = payload?.parsed;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as { error_code?: unknown; error?: unknown };
    if (
      typeof rec.error_code === "number" &&
      VALHALLA_UNROUTABLE_ERROR_CODES.has(rec.error_code)
    ) {
      return new GeoServiceError("ROUTING_UNROUTABLE", err.message, 422);
    }
    if (
      typeof rec.error === "string" &&
      VALHALLA_UNROUTABLE_PATTERN.test(rec.error)
    ) {
      return new GeoServiceError("ROUTING_UNROUTABLE", err.message, 422);
    }
  }
  if (
    VALHALLA_UNROUTABLE_PATTERN.test(err.message) ||
    (payload?.rawText && VALHALLA_UNROUTABLE_PATTERN.test(payload.rawText))
  ) {
    return new GeoServiceError("ROUTING_UNROUTABLE", err.message, 422);
  }
  return err;
}

function resolvePedestrianDurationSeconds(
  reportedSeconds: unknown,
  distanceMeters: number,
  fallbackSpeedMps = 1.35
): number {
  const num = typeof reportedSeconds === "number" ? reportedSeconds : Number(reportedSeconds);
  if (
    Number.isFinite(num) &&
    num > 0 &&
    num < 2_000_000_000
  ) {
    const impliedSpeed = distanceMeters / num;
    if (impliedSpeed >= 0.8 && impliedSpeed <= 4.5) {
      return num;
    }
  }
  return distanceMeters / fallbackSpeedMps;
}

export async function routeWithValhalla(
  waypoints: RoutingWaypoint[],
  options?: RoutePathOptions,
  deps?: RoutingDeps
): Promise<RoutedPathResult> {
  if (waypoints.length < 2) {
    throw new GeoServiceError(
      "INVALID_INPUT",
      "At least 2 waypoints are required for routing.",
      400
    );
  }

  if (isProviderInCooldown("valhalla", deps)) {
    throw new GeoServiceError(
      "ROUTING_UNAVAILABLE",
      "Valhalla routing provider is in cooldown.",
      502
    );
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const { timeoutMs, clampedByDeadline } = resolveTimeoutInfo(
    deps,
    DEFAULT_ROUTING_TIMEOUT_MS
  );
  const nowMs = getNow(deps);
  const useHills = Math.max(0, Math.min(1, options?.useHills ?? 0.5));

  const locations = waypoints.map((wp, idx) => ({
    lat: wp.lat,
    lon: wp.lon,
    type:
      idx === 0 || idx === waypoints.length - 1
        ? "break"
        : options?.isOutAndBack
          ? "break"
          : "through",
  }));

  let routePayload: ValhallaRouteResponse;
  try {
    const { data } = await fetchJsonWithTimeout(
      VALHALLA_ROUTE_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          locations,
          costing: "pedestrian",
          units: "kilometers",
          costing_options: {
            pedestrian: {
              use_hills: useHills,
              use_tracks: 0.7,
              walkway_factor: 0.9,
            },
          },
        }),
      },
      fetchFn,
      timeoutMs,
      "ROUTING_UNAVAILABLE",
      nowMs,
      clampedByDeadline
    );
    routePayload = data as ValhallaRouteResponse;
    recordProviderSuccess("valhalla", deps);
  } catch (err) {
    const classified =
      err instanceof GeoServiceError ? classifyValhallaError(err) : err;
    if (
      !(classified instanceof GeoServiceError) ||
      classified.code !== "ROUTING_UNROUTABLE"
    ) {
      tripProviderCooldown("valhalla", classified, deps);
      if (
        classified instanceof GeoServiceError &&
        !budgetExhaustedErrors.has(classified) &&
        (timedOutErrors.has(classified) || classified.status >= 500)
      ) {
        tripProviderCooldown("valhalla-height", classified, deps);
      }
    }
    throw classified;
  }

  const legs = routePayload?.trip?.legs;
  const summary = routePayload?.trip?.summary;
  if (!Array.isArray(legs) || legs.length === 0 || !summary) {
    throw new GeoServiceError(
      "ROUTING_PARSE_ERROR",
      "Valhalla response missing trip legs or summary.",
      502
    );
  }

  const stitched: Array<{ lat: number; lon: number }> = [];
  for (const leg of legs) {
    if (typeof leg?.shape !== "string" || !leg.shape) {
      throw new GeoServiceError(
        "ROUTING_PARSE_ERROR",
        "Valhalla leg missing polyline6 shape.",
        502
      );
    }
    const decoded = decodePolyline6(leg.shape);
    for (let i = 0; i < decoded.length; i++) {
      const pt = decoded[i];
      if (stitched.length > 0 && i === 0) {
        const prev = stitched[stitched.length - 1];
        if (haversineMeters(prev.lat, prev.lon, pt.lat, pt.lon) < 0.5) {
          continue;
        }
      }
      stitched.push(pt);
    }
  }

  if (stitched.length < 2) {
    throw new GeoServiceError(
      "ROUTING_PARSE_ERROR",
      "Valhalla route yielded fewer than 2 coordinates.",
      502
    );
  }

  const reportedDistance =
    typeof summary.length === "number" && Number.isFinite(summary.length)
      ? summary.length * 1000
      : undefined;
  const distanceMeters = assertRoutableGeometry(
    "Valhalla",
    waypoints,
    stitched,
    reportedDistance
  );
  const durationSeconds = resolvePedestrianDurationSeconds(
    summary.time,
    distanceMeters,
    1.35
  );

  // Enrich elevation via Valhalla /height (NEVER pass resample_distance; it truncates trailing route distance)
  let elevations: number[] | null = null;
  let elevationProvider: RoutedPathResult["elevationProvider"] =
    "valhalla-height";

  const { timeoutMs: heightTimeoutMs, clampedByDeadline: heightClamped } =
    resolveTimeoutInfo(deps, DEFAULT_ROUTING_TIMEOUT_MS);
  if (
    (legs.length === 1 || stitched.length <= 2000) &&
    !deps?.skipValhallaHeight &&
    !isProviderInCooldown("valhalla-height", deps) &&
    heightTimeoutMs > 0
  ) {
    try {
      const heightBody =
        legs.length === 1
          ? {
              encoded_polyline: legs[0].shape,
              shape_format: "polyline6",
              range: true,
            }
          : {
              shape: stitched.map((p) => ({ lat: p.lat, lon: p.lon })),
              range: true,
            };

      const { data: heightData } = await fetchJsonWithTimeout(
        VALHALLA_HEIGHT_URL,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(heightBody),
        },
        fetchFn,
        heightTimeoutMs,
        "ELEVATION_UNAVAILABLE",
        getNow(deps),
        heightClamped
      );

      const parsedHeight = heightData as ValhallaHeightResponse;
      const rawVals: Array<number | undefined> | null = Array.isArray(
        parsedHeight?.range_height
      )
        ? parsedHeight.range_height.map((pair) =>
            Array.isArray(pair) &&
            typeof pair[1] === "number" &&
            Number.isFinite(pair[1])
              ? pair[1]
              : undefined
          )
        : Array.isArray(parsedHeight?.height)
          ? parsedHeight.height.map((v) =>
              typeof v === "number" && Number.isFinite(v) ? v : undefined
            )
          : null;

      if (rawVals && rawVals.length === stitched.length) {
        elevations = interpolateMissingElevations(rawVals).elevations;
        recordProviderSuccess("valhalla-height", deps);
      }
    } catch (err) {
      tripProviderCooldown("valhalla-height", err, deps);
      elevations = null;
    }
  }

  if (!elevations) {
    const dem = await enrichViaDemSampled(stitched, 400, {
      ...deps,
      skipValhallaHeight: true,
    });
    elevations = dem.elevations;
    elevationProvider = dem.elevationProvider;
  }

  assertRoutableElevations("Valhalla", elevations);

  const coordinates = attachCumulativeDistances(
    stitched.map((pt, i) => ({
      lat: pt.lat,
      lon: pt.lon,
      ele: elevations[i],
    }))
  );

  return {
    routingProvider: "valhalla",
    elevationProvider,
    distanceMeters,
    durationSeconds,
    coordinates,
  };
}

interface BRouterFeatureCollection {
  features?: Array<{
    geometry?: {
      type?: string;
      coordinates?: unknown;
    };
    properties?: Record<string, unknown>;
  }>;
}

const BROUTER_UNROUTABLE_PATTERN =
  /not found|not mapped|mapped|no track|too far|target island|island detected|start island|no connection|cannot connect/i;

function classifyBRouterError(err: unknown): unknown {
  if (err instanceof GeoServiceError && (err.status === 400 || err.status === 502)) {
    const payload = errorResponsePayloads.get(err);
    if (
      BROUTER_UNROUTABLE_PATTERN.test(err.message) ||
      (payload?.rawText && BROUTER_UNROUTABLE_PATTERN.test(payload.rawText))
    ) {
      return new GeoServiceError("ROUTING_UNROUTABLE", err.message, 422);
    }
  }
  return err;
}

export async function routeWithBRouter(
  waypoints: RoutingWaypoint[],
  options?: RoutePathOptions,
  deps?: RoutingDeps
): Promise<RoutedPathResult> {
  if (waypoints.length < 2) {
    throw new GeoServiceError(
      "INVALID_INPUT",
      "At least 2 waypoints are required for routing.",
      400
    );
  }

  const requestedProfile = options?.bRouterProfile ?? "hiking-mountain";
  const profile = ALLOWED_BROUTER_PROFILES.has(requestedProfile)
    ? requestedProfile
    : "hiking-mountain";
  const altIdx = options?.alternativeIdx ?? 0;
  const fetchFn = deps?.fetchFn ?? fetch;

  const lonlats = waypoints
    .map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`)
    .join("|");

  const mirrors: Array<{ key: "brouter" | "brouter-m11n"; baseUrl: string }> = [
    { key: "brouter", baseUrl: BROUTER_URL },
    { key: "brouter-m11n", baseUrl: BROUTER_MIRROR_URL },
  ];

  let payload: BRouterFeatureCollection | null = null;
  let lastError: unknown = null;

  for (const mirror of mirrors) {
    if (isProviderInCooldown(mirror.key, deps)) {
      continue;
    }

    const { timeoutMs, clampedByDeadline } = resolveTimeoutInfo(
      deps,
      DEFAULT_ROUTING_TIMEOUT_MS
    );
    const url = `${mirror.baseUrl}?lonlats=${lonlats}&profile=${encodeURIComponent(
      profile
    )}&alternativeidx=${altIdx}&format=geojson`;

    try {
      const { data } = await fetchJsonWithTimeout(
        url,
        { headers: { Accept: "application/json" } },
        fetchFn,
        timeoutMs,
        "ROUTING_UNAVAILABLE",
        getNow(deps),
        clampedByDeadline
      );
      recordProviderSuccess(mirror.key, deps);
      payload = data as BRouterFeatureCollection;
      break;
    } catch (err) {
      const classified = classifyBRouterError(err);
      if (
        classified instanceof GeoServiceError &&
        classified.code === "ROUTING_UNROUTABLE"
      ) {
        throw classified;
      }
      tripProviderCooldown(mirror.key, classified, deps);
      lastError = classified;
      if (
        classified instanceof GeoServiceError &&
        budgetExhaustedErrors.has(classified)
      ) {
        break;
      }
    }
  }

  if (!payload) {
    if (lastError) {
      throw lastError;
    }
    throw new GeoServiceError(
      "ROUTING_UNAVAILABLE",
      "All BRouter mirrors are in cooldown.",
      502
    );
  }

  const feature = payload?.features?.[0];
  const props = feature?.properties ?? {};
  const rawCoords = feature?.geometry?.coordinates;
  if (!Array.isArray(rawCoords) || rawCoords.length < 2) {
    if (
      Array.isArray(rawCoords) &&
      rawCoords.length < 2 &&
      String(props["track-length"] ?? "").trim() === "0"
    ) {
      throw new GeoServiceError(
        "ROUTING_UNROUTABLE",
        "BRouter returned a 0-length route (unroutable waypoints).",
        422
      );
    }
    throw new GeoServiceError(
      "ROUTING_PARSE_ERROR",
      "BRouter GeoJSON missing coordinate array.",
      502
    );
  }

  const parsedPoints: Array<{ lat: number; lon: number; ele?: number }> = [];
  for (const entry of rawCoords) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const lon = Number(entry[0]);
    const lat = Number(entry[1]);
    const ele =
      entry.length >= 3 &&
      typeof entry[2] === "number" &&
      Number.isFinite(entry[2])
        ? entry[2]
        : undefined;
    if (!isValidLatLon(lat, lon)) continue;
    parsedPoints.push({ lat, lon, ele });
  }

  if (parsedPoints.length < 2) {
    throw new GeoServiceError(
      "ROUTING_PARSE_ERROR",
      "BRouter returned fewer than 2 valid coordinates.",
      502
    );
  }

  const rawTrackLen = props["track-length"];
  const trackLen =
    rawTrackLen !== undefined && rawTrackLen !== ""
      ? Number(rawTrackLen)
      : Number.NaN;
  const reportedDistance = Number.isFinite(trackLen) ? trackLen : undefined;
  const distanceMeters = assertRoutableGeometry(
    "BRouter",
    waypoints,
    parsedPoints,
    reportedDistance
  );

  let elevationProvider: RoutedPathResult["elevationProvider"] = "brouter";
  let elevations: number[];
  const hasAnyEle = parsedPoints.some((p) => p.ele !== undefined);

  if (hasAnyEle) {
    elevations = interpolateMissingElevations(
      parsedPoints.map((p) => p.ele)
    ).elevations;
  } else {
    const dem = await enrichViaDemSampled(parsedPoints, 400, deps);
    elevations = dem.elevations;
    elevationProvider = dem.elevationProvider;
  }

  assertRoutableElevations("BRouter", elevations);

  const durationSeconds = resolvePedestrianDurationSeconds(
    props["total-time"],
    distanceMeters,
    1.35
  );

  const coordinates = attachCumulativeDistances(
    parsedPoints.map((pt, i) => ({
      lat: pt.lat,
      lon: pt.lon,
      ele: elevations[i],
    }))
  );

  return {
    routingProvider: "brouter",
    elevationProvider,
    distanceMeters,
    durationSeconds,
    coordinates,
  };
}

interface OsrmRouteResponse {
  code?: string;
  routes?: Array<{
    distance?: number;
    duration?: number;
    geometry?: {
      coordinates?: unknown;
    };
  }>;
}

export async function routeWithFossgisOsrm(
  waypoints: RoutingWaypoint[],
  deps?: RoutingDeps
): Promise<RoutedPathResult> {
  if (waypoints.length < 2) {
    throw new GeoServiceError(
      "INVALID_INPUT",
      "At least 2 waypoints are required for routing.",
      400
    );
  }

  if (isProviderInCooldown("fossgis-osrm", deps)) {
    throw new GeoServiceError(
      "ROUTING_UNAVAILABLE",
      "FOSSGIS OSRM routing provider is in cooldown.",
      502
    );
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const lonlats = waypoints
    .map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`)
    .join(";");
  const url = `${FOSSGIS_OSRM_FOOT_URL}/${lonlats}?overview=full&geometries=geojson`;

  let payload: OsrmRouteResponse;
  try {
    const { data } = await withFossgisOsrmThrottle(deps, () => {
      const { timeoutMs, clampedByDeadline } = resolveTimeoutInfo(
        deps,
        DEFAULT_ROUTING_TIMEOUT_MS
      );
      return fetchJsonWithTimeout(
        url,
        { headers: { Accept: "application/json" } },
        fetchFn,
        timeoutMs,
        "ROUTING_UNAVAILABLE",
        getNow(deps),
        clampedByDeadline
      );
    });
    recordProviderSuccess("fossgis-osrm", deps);
    payload = data as OsrmRouteResponse;
  } catch (err) {
    if (err instanceof GeoServiceError && err.status === 400) {
      const payload = errorResponsePayloads.get(err);
      const parsedCode =
        payload?.parsed &&
        typeof payload.parsed === "object" &&
        !Array.isArray(payload.parsed)
          ? (payload.parsed as { code?: unknown }).code
          : undefined;
      const osrmCodes = [
        "NoRoute",
        "NoSegment",
        "InvalidOptions",
        "InvalidQuery",
      ];
      const textToScan = `${err.message} ${payload?.rawText ?? ""}`;
      if (
        (typeof parsedCode === "string" && osrmCodes.includes(parsedCode)) ||
        osrmCodes.some((c) => textToScan.includes(c))
      ) {
        throw new GeoServiceError("ROUTING_UNROUTABLE", err.message, 422);
      }
    }
    tripProviderCooldown("fossgis-osrm", err, deps);
    throw err;
  }

  const route = payload?.routes?.[0];
  const rawCoords = route?.geometry?.coordinates;
  if (
    payload?.code === "NoRoute" ||
    payload?.code === "NoSegment" ||
    payload?.code === "InvalidOptions" ||
    payload?.code === "InvalidQuery"
  ) {
    throw new GeoServiceError(
      "ROUTING_UNROUTABLE",
      `FOSSGIS OSRM Foot could not route waypoints (${payload.code}).`,
      422
    );
  }
  if (payload?.code !== "Ok" || !Array.isArray(rawCoords) || rawCoords.length < 2) {
    throw new GeoServiceError(
      "ROUTING_PARSE_ERROR",
      "FOSSGIS OSRM Foot returned no valid route.",
      502
    );
  }

  const parsedPoints: Array<{ lat: number; lon: number }> = [];
  for (const entry of rawCoords) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const lon = Number(entry[0]);
    const lat = Number(entry[1]);
    if (!isValidLatLon(lat, lon)) continue;
    parsedPoints.push({ lat, lon });
  }

  if (parsedPoints.length < 2) {
    throw new GeoServiceError(
      "ROUTING_PARSE_ERROR",
      "FOSSGIS OSRM Foot returned fewer than 2 valid coordinates.",
      502
    );
  }

  const reportedDistance =
    typeof route?.distance === "number" && Number.isFinite(route.distance)
      ? route.distance
      : undefined;
  const distanceMeters = assertRoutableGeometry(
    "FOSSGIS OSRM Foot",
    waypoints,
    parsedPoints,
    reportedDistance
  );

  const dem = await enrichViaDemSampled(parsedPoints, 400, deps);
  assertRoutableElevations("FOSSGIS OSRM Foot", dem.elevations);
  const durationSeconds = resolvePedestrianDurationSeconds(
    route?.duration,
    distanceMeters,
    1.25
  );

  const coordinates = attachCumulativeDistances(
    parsedPoints.map((pt, i) => ({
      lat: pt.lat,
      lon: pt.lon,
      ele: dem.elevations[i],
    }))
  );

  return {
    routingProvider: "fossgis-osrm",
    elevationProvider: dem.elevationProvider,
    distanceMeters,
    durationSeconds,
    coordinates,
  };
}

function isConsensusUnroutable(errors: GeoServiceError[]): boolean {
  if (errors.length === 0) {
    return false;
  }
  const unroutableCount = errors.filter(
    (e) => e.code === "ROUTING_UNROUTABLE"
  ).length;
  return unroutableCount === errors.length || unroutableCount >= 2;
}

export async function routeAndEnrich(
  waypoints: RoutingWaypoint[],
  options?: RoutePathOptions,
  deps?: RoutingDeps
): Promise<RoutedPathResult> {
  const effectiveDeps: RoutingDeps = {
    ...deps,
    timeoutMs: deps?.timeoutMs ?? DEFAULT_ROUTING_CALL_TIMEOUT_MS,
  };
  const errors: GeoServiceError[] = [];
  const attemptedProviders = new Set<RoutingProviderKey>();

  const hasBudget = (): boolean =>
    effectiveDeps.deadlineMs === undefined ||
    effectiveDeps.deadlineMs - getNow(effectiveDeps) > 0;

  if (hasBudget() && !isProviderInCooldown("valhalla", effectiveDeps)) {
    attemptedProviders.add("valhalla");
    try {
      return await routeWithValhalla(waypoints, options, effectiveDeps);
    } catch (err) {
      errors.push(
        err instanceof GeoServiceError
          ? err
          : new GeoServiceError(
              "ROUTING_UNAVAILABLE",
              err instanceof Error ? err.message : "Valhalla routing failed.",
              502
            )
      );
    }
  }

  const brouterReady = !isProviderInCooldown("brouter", effectiveDeps);
  const brouterM11nReady = !isProviderInCooldown("brouter-m11n", effectiveDeps);
  if (hasBudget() && (brouterReady || brouterM11nReady)) {
    if (brouterReady) attemptedProviders.add("brouter");
    if (brouterM11nReady) attemptedProviders.add("brouter-m11n");
    try {
      return await routeWithBRouter(waypoints, options, effectiveDeps);
    } catch (err) {
      errors.push(
        err instanceof GeoServiceError
          ? err
          : new GeoServiceError(
              "ROUTING_UNAVAILABLE",
              err instanceof Error ? err.message : "BRouter routing failed.",
              502
            )
      );
    }
  }

  if (hasBudget() && !isProviderInCooldown("fossgis-osrm", effectiveDeps)) {
    attemptedProviders.add("fossgis-osrm");
    try {
      return await routeWithFossgisOsrm(waypoints, effectiveDeps);
    } catch (err) {
      errors.push(
        err instanceof GeoServiceError
          ? err
          : new GeoServiceError(
              "ROUTING_UNAVAILABLE",
              err instanceof Error
                ? err.message
                : "FOSSGIS OSRM routing failed.",
              502
            )
      );
    }
  }

  const allUnroutableAfterNormal = isConsensusUnroutable(errors);

  if (
    !allUnroutableAfterNormal &&
    hasBudget() &&
    shouldUseCircuitBreaker(effectiveDeps)
  ) {
    const probePriority: RoutingProviderKey[] = [
      "brouter-m11n",
      "fossgis-osrm",
      "valhalla",
      "brouter",
    ];
    const skipped = probePriority
      .filter((p) => !attemptedProviders.has(p))
      .sort((a, b) => {
        const untilDiff =
          (providerCooldownUntil.get(a) ?? 0) -
          (providerCooldownUntil.get(b) ?? 0);
        if (untilDiff !== 0) {
          return untilDiff;
        }
        return probePriority.indexOf(a) - probePriority.indexOf(b);
      });

    for (const probeProvider of skipped) {
      if (!hasBudget()) {
        break;
      }
      const probeDeps: RoutingDeps = {
        ...effectiveDeps,
        halfOpenProbeProvider: probeProvider,
      };
      try {
        if (probeProvider === "valhalla") {
          return await routeWithValhalla(waypoints, options, probeDeps);
        }
        if (probeProvider === "brouter" || probeProvider === "brouter-m11n") {
          return await routeWithBRouter(waypoints, options, probeDeps);
        }
        return await routeWithFossgisOsrm(waypoints, probeDeps);
      } catch (err) {
        errors.push(
          err instanceof GeoServiceError
            ? err
            : new GeoServiceError(
                "ROUTING_UNAVAILABLE",
                err instanceof Error
                  ? err.message
                  : `Half-open probe for ${probeProvider} failed.`,
                502
              )
        );
      }
    }
  }

  const allUnroutable = isConsensusUnroutable(errors);
  if (allUnroutable) {
    throw new GeoServiceError(
      "ROUTING_UNROUTABLE",
      "No walkable road or trail network found near the requested waypoints.",
      422
    );
  }

  throw new GeoServiceError(
    "ROUTING_UNAVAILABLE",
    errors.length > 0
      ? `All routing providers failed: ${errors.map((e) => e.message).join("; ")}`
      : "All routing providers are temporarily unavailable or in cooldown.",
    502
  );
}

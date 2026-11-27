import { isValidLatLon } from "@/lib/parsers/geo";
import { LocationResult } from "@/lib/types";

export const PHOTON_ENDPOINT = "https://photon.komoot.io/api/";
export const NOMINATIM_ENDPOINT = "https://nominatim.openstreetmap.org/search";
export const NOMINATIM_USER_AGENT =
  "find-my-route/1.0 (https://github.com/find-my-route; route-planner)";

const DEFAULT_PHOTON_TIMEOUT_MS = 5_000;
const DEFAULT_NOMINATIM_TIMEOUT_MS = 3_500;
const DEFAULT_TOTAL_STALL_BUDGET_MS = 12_500;
const GEOCODE_CACHE_TTL_MS = 10 * 60_000;
const GEOCODE_CACHE_MAX_ENTRIES = 200;
const NOMINATIM_MIN_INTERVAL_MS = 1_050;
const MAX_QUERY_LENGTH = 300;

export class GeoServiceError extends Error {
  readonly code: string;
  readonly status: number;
  readonly statusCode: number;
  readonly fallbackHint?: string;

  constructor(
    code: string,
    message: string,
    status = 500,
    fallbackHint?: string
  ) {
    super(message);
    this.name = "GeoServiceError";
    this.code = code;
    this.status = status;
    this.statusCode = status;
    this.fallbackHint = fallbackHint;
  }
}

export interface GeocoderDeps {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  bypassCache?: boolean;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

interface CacheEntry {
  expiresAt: number;
  results: LocationResult[];
}

const geocodeCache = new Map<string, CacheEntry>();

let lastNominatimRequestAt = 0;
let nominatimQueue: Promise<void> = Promise.resolve();

export function clearGeocoderCache(): void {
  geocodeCache.clear();
}

export function resetNominatimThrottle(): void {
  lastNominatimRequestAt = 0;
  nominatimQueue = Promise.resolve();
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withNominatimThrottle<T>(
  task: () => Promise<T>,
  nowFn: () => number,
  sleepFn: (ms: number) => Promise<void>
): Promise<T> {
  const run = nominatimQueue.then(async () => {
    const now = nowFn();
    const elapsed = now - lastNominatimRequestAt;
    if (lastNominatimRequestAt > 0 && elapsed < NOMINATIM_MIN_INTERVAL_MS) {
      await sleepFn(NOMINATIM_MIN_INTERVAL_MS - elapsed);
    }
    lastNominatimRequestAt = nowFn();
    return task();
  });

  nominatimQueue = run.then(
    () => undefined,
    () => undefined
  );

  return run;
}

export function parseCoordinateQuery(query: string): LocationResult[] | null {
  const match = query.match(
    /^\s*\(?\s*([+-]?\d+(?:\.\d+)?)(?:\s*([,;])\s*|\s+)([+-]?\d+(?:\.\d+)?)\s*\)?\s*$/
  );
  if (!match) {
    return null;
  }

  const latToken = match[1];
  const sep = match[2];
  const lonToken = match[3];

  // Require an explicit comma/semicolon OR at least one decimal point so numeric street queries like "100 200" fall through to text search.
  if (!sep && !latToken.includes(".") && !lonToken.includes(".")) {
    return null;
  }

  const lat = Number.parseFloat(latToken);
  const lon = Number.parseFloat(lonToken);

  if (!isValidLatLon(lat, lon)) {
    throw new GeoServiceError(
      "INVALID_COORDINATES",
      "Coordinates are out of valid bounds (latitude -90..90, longitude -180..180).",
      400
    );
  }

  return [
    {
      lat,
      lon,
      displayName: `${lat.toFixed(5)}, ${lon.toFixed(5)}`,
      provider: "coordinates",
    },
  ];
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<unknown> {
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
    if (!response.ok) {
      throw new GeoServiceError(
        "GEOCODER_UNAVAILABLE",
        `Geocoder responded with HTTP ${response.status}.`,
        502
      );
    }
    return await response.json();
  } catch (err) {
    if (err instanceof GeoServiceError) {
      throw err;
    }
    if (timedOut) {
      throw new GeoServiceError(
        "GEOCODER_UNAVAILABLE",
        `Geocoder request timed out after ${timeoutMs} ms.`,
        502
      );
    }
    const message =
      err instanceof Error ? err.message : "Geocoder request failed.";
    throw new GeoServiceError("GEOCODER_UNAVAILABLE", message, 502);
  } finally {
    clearTimeout(timer);
  }
}

interface PhotonFeature {
  geometry?: {
    coordinates?: unknown;
  };
  properties?: {
    name?: string;
    housenumber?: string;
    street?: string;
    city?: string;
    town?: string;
    village?: string;
    county?: string;
    state?: string;
    country?: string;
  };
}

function formatPhotonDisplayName(
  props: PhotonFeature["properties"],
  lat: number,
  lon: number
): string {
  if (!props) {
    return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  }

  const streetLine = [props.housenumber, props.street]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .trim();

  const locality =
    props.city || props.town || props.village || props.county || undefined;

  const rawParts = [
    props.name,
    streetLine || undefined,
    locality,
    props.state,
    props.country,
  ];

  const deduped: string[] = [];
  for (const part of rawParts) {
    if (!part) continue;
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!deduped.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
      deduped.push(trimmed);
    }
  }

  return deduped.length > 0
    ? deduped.join(", ")
    : `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

async function queryPhoton(
  query: string,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<LocationResult[]> {
  const url = `${PHOTON_ENDPOINT}?q=${encodeURIComponent(query)}&limit=5`;
  const data = (await fetchJsonWithTimeout(
    url,
    { headers: { Accept: "application/json" } },
    fetchFn,
    timeoutMs
  )) as { features?: PhotonFeature[] };

  if (!data || !Array.isArray(data.features)) {
    throw new GeoServiceError(
      "GEOCODER_UNAVAILABLE",
      "Invalid Photon geocoder response payload.",
      502
    );
  }

  const results: LocationResult[] = [];
  for (const feature of data.features) {
    const coords = feature?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!isValidLatLon(lat, lon)) continue;

    results.push({
      lat,
      lon,
      displayName: formatPhotonDisplayName(feature.properties, lat, lon),
      provider: "photon",
    });
  }

  return results;
}

interface NominatimItem {
  lat?: string | number;
  lon?: string | number;
  display_name?: string;
}

async function queryNominatim(
  query: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  nowFn: () => number,
  sleepFn: (ms: number) => Promise<void>
): Promise<LocationResult[]> {
  const url = `${NOMINATIM_ENDPOINT}?q=${encodeURIComponent(
    query
  )}&format=jsonv2&limit=5&addressdetails=1`;

  const data = await withNominatimThrottle(
    () =>
      fetchJsonWithTimeout(
        url,
        {
          headers: {
            "User-Agent": NOMINATIM_USER_AGENT,
            Accept: "application/json",
          },
        },
        fetchFn,
        timeoutMs
      ),
    nowFn,
    sleepFn
  );

  if (!Array.isArray(data)) {
    throw new GeoServiceError(
      "GEOCODER_UNAVAILABLE",
      "Invalid Nominatim geocoder response payload.",
      502
    );
  }

  const results: LocationResult[] = [];
  for (const item of data as NominatimItem[]) {
    const lat =
      typeof item?.lat === "number"
        ? item.lat
        : typeof item?.lat === "string"
          ? Number.parseFloat(item.lat)
          : Number.NaN;
    const lon =
      typeof item?.lon === "number"
        ? item.lon
        : typeof item?.lon === "string"
          ? Number.parseFloat(item.lon)
          : Number.NaN;

    if (!isValidLatLon(lat, lon)) continue;

    const displayName =
      typeof item.display_name === "string" && item.display_name.trim()
        ? item.display_name.trim()
        : `${lat.toFixed(5)}, ${lon.toFixed(5)}`;

    results.push({
      lat,
      lon,
      displayName,
      provider: "nominatim",
    });
  }

  return results;
}

function setCacheEntry(key: string, results: LocationResult[], now: number): void {
  if (geocodeCache.size >= GEOCODE_CACHE_MAX_ENTRIES) {
    const oldestKey = geocodeCache.keys().next().value;
    if (oldestKey !== undefined) {
      geocodeCache.delete(oldestKey);
    }
  }
  geocodeCache.set(key, {
    expiresAt: now + GEOCODE_CACHE_TTL_MS,
    results,
  });
}

export async function geocodeLocation(
  query: string,
  deps?: GeocoderDeps
): Promise<LocationResult[]> {
  if (typeof query !== "string") {
    throw new GeoServiceError(
      "INVALID_INPUT",
      "Location query must be a string.",
      400
    );
  }

  const trimmed = query.trim();
  if (!trimmed) {
    throw new GeoServiceError(
      "INVALID_INPUT",
      "Location query must not be empty.",
      400
    );
  }

  if (trimmed.length > MAX_QUERY_LENGTH) {
    throw new GeoServiceError(
      "INVALID_INPUT",
      `Location query must be ${MAX_QUERY_LENGTH} characters or fewer.`,
      400
    );
  }

  const directCoords = parseCoordinateQuery(trimmed);
  if (directCoords) {
    return directCoords;
  }

  const nowFn = deps?.nowFn ?? Date.now;
  const sleepFn = deps?.sleepFn ?? defaultSleep;
  const fetchFn = deps?.fetchFn ?? fetch;
  const hasExplicitTimeout =
    typeof deps?.timeoutMs === "number" && Number.isFinite(deps.timeoutMs);
  const timeoutMs = hasExplicitTimeout
    ? (deps!.timeoutMs as number)
    : DEFAULT_PHOTON_TIMEOUT_MS;
  const startedAtMs = nowFn();
  const cacheKey = trimmed.toLowerCase().replace(/\s+/g, " ");

  if (!deps?.bypassCache) {
    const cached = geocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > nowFn()) {
      return cached.results;
    }
    if (cached) {
      geocodeCache.delete(cacheKey);
    }
  }

  let nominatimSucceeded = false;

  try {
    const photonResults = await queryPhoton(trimmed, fetchFn, timeoutMs);
    if (photonResults.length > 0) {
      if (!deps?.bypassCache) {
        setCacheEntry(cacheKey, photonResults, nowFn());
      }
      return photonResults;
    }
  } catch {
    // Fall through to Nominatim
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let nominatimTimeoutMs: number;
    if (hasExplicitTimeout) {
      nominatimTimeoutMs = deps!.timeoutMs as number;
    } else {
      const elapsedMs = Math.max(0, nowFn() - startedAtMs);
      const remainingBudgetMs = DEFAULT_TOTAL_STALL_BUDGET_MS - elapsedMs;
      const throttleReserveMs = attempt > 0 ? NOMINATIM_MIN_INTERVAL_MS : 0;
      const availableForCallMs = remainingBudgetMs - throttleReserveMs;
      if (availableForCallMs < 500) {
        break;
      }
      nominatimTimeoutMs = Math.min(
        DEFAULT_NOMINATIM_TIMEOUT_MS,
        availableForCallMs
      );
    }
    try {
      const nominatimResults = await queryNominatim(
        trimmed,
        fetchFn,
        nominatimTimeoutMs,
        nowFn,
        sleepFn
      );
      nominatimSucceeded = true;
      if (nominatimResults.length > 0) {
        if (!deps?.bypassCache) {
          setCacheEntry(cacheKey, nominatimResults, nowFn());
        }
        return nominatimResults;
      }
      break;
    } catch (err) {
      const isTimeout =
        err instanceof GeoServiceError && /timed out/i.test(err.message);
      if (!isTimeout || attempt === 1) {
        break;
      }
    }
  }

  if (nominatimSucceeded) {
    throw new GeoServiceError(
      "LOCATION_NOT_FOUND",
      "No matching location found for the requested query.",
      404,
      "Try a nearby city, full street address, or latitude, longitude coordinates."
    );
  }

  throw new GeoServiceError(
    "GEOCODER_UNAVAILABLE",
    "Geocoding services are temporarily unavailable.",
    502,
    "Enter latitude, longitude coordinates directly (e.g. 42.3551, -71.0656)."
  );
}

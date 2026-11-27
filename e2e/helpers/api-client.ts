import type { APIRequestContext, APIResponse } from '@playwright/test';
import * as path from 'node:path';
import { readE2eFixtureBuffer } from './paths';

export interface GeoPoint {
  lat: number;
  lon: number;
  ele?: number;
  distMeters?: number;
}

export interface ElevationSample {
  distMeters: number;
  normDist: number;
  eleMeters: number;
}

export interface TargetEventProfile {
  id: string;
  name: string;
  sourceType: 'gpx' | 'tcx' | 'csv' | 'url' | 'html' | 'image' | 'synthetic';
  sourceUrl?: string;
  isEstimated: boolean;
  distanceMeters: number;
  elevationGainMeters: number;
  elevationLossMeters: number;
  netElevationMeters: number;
  minElevationMeters: number;
  maxElevationMeters: number;
  profile: ElevationSample[];
  rawPoints?: GeoPoint[];
  warnings?: string[];
}

export interface LocationResult {
  lat: number;
  lon: number;
  displayName: string;
  provider: 'coordinates' | 'photon' | 'nominatim';
}

export interface SimilarityBreakdown {
  overallScore: number;
  distanceScore: number;
  elevationGainScore: number;
  elevationLossScore: number;
  shapeScore: number;
  distanceDiffPercent: number;
  gainDiffMeters: number;
  lossDiffMeters: number;
  rmseMeters: number;
  correlation: number;
}

export interface ComparisonPoint {
  normDistPercent: number;
  targetDistMeters: number;
  candidateDistMeters: number;
  targetEleMeters: number;
  candidateEleMeters: number;
  targetRelEleMeters: number;
  candidateRelEleMeters: number;
}

export interface RouteCandidate {
  id: string;
  name: string;
  strategy: 'loop' | 'out-and-back' | 'directional';
  routingProvider: 'valhalla' | 'brouter' | 'fossgis-osrm';
  elevationProvider: 'valhalla-height' | 'brouter' | 'open-meteo' | 'aws-terrarium' | 'opentopodata';
  distanceMeters: number;
  durationSeconds: number;
  elevationGainMeters: number;
  elevationLossMeters: number;
  netElevationMeters: number;
  coordinates: GeoPoint[];
  profile: ElevationSample[];
  comparisonSeries: ComparisonPoint[];
  similarity: SimilarityBreakdown;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    fallbackHint?: string;
  };
}

export interface HealthResponse {
  ok: boolean;
  service: string;
}

export interface ImportEventSuccess {
  event: TargetEventProfile;
}

export interface GeocodeSuccess {
  results: LocationResult[];
}

export interface GenerateRoutesRequest {
  start: {
    lat: number;
    lon: number;
    displayName?: string;
  };
  targetEvent: TargetEventProfile;
  preferences?: {
    routeType?: 'any' | 'loop' | 'out-and-back' | string;
    maxResults?: number;
  };
}

export interface GenerateRoutesSuccess {
  start: LocationResult;
  routes: RouteCandidate[];
  warnings?: string[];
}

export interface ApiCallResult<T> {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  latencyMs: number;
  body: T | ApiErrorBody | null;
  rawText: string;
}

const GEOCODE_MIN_INTERVAL_MS = 1250;
let lastTextGeocodeTimestamp = 0;

function isCoordinateLikeQuery(q: string): boolean {
  const trimmed = q.trim();
  return /^[+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d+(?:\.\d+)?$/.test(trimmed);
}

async function paceLiveGeocode(q: string | undefined): Promise<void> {
  if (!q || !q.trim() || isCoordinateLikeQuery(q)) {
    return;
  }
  const now = Date.now();
  const elapsed = now - lastTextGeocodeTimestamp;
  if (lastTextGeocodeTimestamp > 0 && elapsed < GEOCODE_MIN_INTERVAL_MS) {
    await new Promise((resolve) => setTimeout(resolve, GEOCODE_MIN_INTERVAL_MS - elapsed));
  }
  lastTextGeocodeTimestamp = Date.now();
}

async function parseResponse<T>(res: APIResponse, startedAt: number): Promise<ApiCallResult<T>> {
  const latencyMs = Date.now() - startedAt;
  const rawText = await res.text();
  let body: T | ApiErrorBody | null = null;
  if (rawText.trim().length > 0) {
    try {
      body = JSON.parse(rawText) as T | ApiErrorBody;
    } catch {
      body = null;
    }
  }
  return {
    status: res.status(),
    ok: res.ok(),
    headers: res.headers(),
    latencyMs,
    body,
    rawText,
  };
}

function guessMimeType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.gpx')) return 'application/gpx+xml';
  if (lower.endsWith('.tcx')) return 'application/vnd.garmin.tcx+xml';
  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) return 'text/csv';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  return 'application/octet-stream';
}

export class ApiClient {
  constructor(private readonly request: APIRequestContext) {}

  async health(): Promise<ApiCallResult<HealthResponse>> {
    const t0 = Date.now();
    const res = await this.request.get('/api/health');
    return parseResponse<HealthResponse>(res, t0);
  }

  async importEventFile(
    relativeFixturePath: string,
    fields?: {
      format?: 'gpx' | 'tcx' | 'csv' | 'auto';
      distanceUnit?: 'm' | 'km' | 'mi';
      elevationUnit?: 'm' | 'ft';
    }
  ): Promise<ApiCallResult<ImportEventSuccess>> {
    const buffer = readE2eFixtureBuffer(relativeFixturePath);
    const filename = path.basename(relativeFixturePath);
    return this.importEventBuffer(filename, buffer, guessMimeType(filename), fields);
  }

  async importEventBuffer(
    filename: string,
    buffer: Buffer,
    mimeType = 'text/plain',
    fields?: {
      format?: 'gpx' | 'tcx' | 'csv' | 'auto';
      distanceUnit?: 'm' | 'km' | 'mi';
      elevationUnit?: 'm' | 'ft';
    }
  ): Promise<ApiCallResult<ImportEventSuccess>> {
    const t0 = Date.now();
    const multipart: Record<
      string,
      string | { name: string; mimeType: string; buffer: Buffer }
    > = {
      file: {
        name: filename,
        mimeType,
        buffer,
      },
    };
    if (fields?.format) multipart.format = fields.format;
    if (fields?.distanceUnit) multipart.distanceUnit = fields.distanceUnit;
    if (fields?.elevationUnit) multipart.elevationUnit = fields.elevationUnit;

    const res = await this.request.post('/api/import-event', { multipart });
    return parseResponse<ImportEventSuccess>(res, t0);
  }

  async importEventJson(payload: {
    mode: 'text' | 'url' | 'html' | 'image';
    content?: string;
    url?: string;
    mimeType?: string;
    name?: string;
    format?: 'gpx' | 'tcx' | 'csv' | 'auto';
    distanceUnit?: 'm' | 'km' | 'mi';
    elevationUnit?: 'm' | 'ft';
  }): Promise<ApiCallResult<ImportEventSuccess>> {
    const t0 = Date.now();
    const res = await this.request.post('/api/import-event', {
      data: payload,
      headers: { 'Content-Type': 'application/json' },
    });
    return parseResponse<ImportEventSuccess>(res, t0);
  }

  async importEventRaw(
    rawBody: string,
    contentType = 'application/json'
  ): Promise<ApiCallResult<ImportEventSuccess>> {
    const t0 = Date.now();
    const res = await this.request.post('/api/import-event', {
      data: rawBody,
      headers: { 'Content-Type': contentType },
    });
    return parseResponse<ImportEventSuccess>(res, t0);
  }

  async geocodeGet(q?: string): Promise<ApiCallResult<GeocodeSuccess>> {
    await paceLiveGeocode(q);
    const t0 = Date.now();
    const url = q === undefined ? '/api/geocode' : `/api/geocode?q=${encodeURIComponent(q)}`;
    const res = await this.request.get(url);
    return parseResponse<GeocodeSuccess>(res, t0);
  }

  async geocodePost(payload: Record<string, unknown>): Promise<ApiCallResult<GeocodeSuccess>> {
    const q = typeof payload.q === 'string' ? payload.q : undefined;
    await paceLiveGeocode(q);
    const t0 = Date.now();
    const res = await this.request.post('/api/geocode', {
      data: payload,
      headers: { 'Content-Type': 'application/json' },
    });
    return parseResponse<GeocodeSuccess>(res, t0);
  }

  async generateRoutes(
    payload: GenerateRoutesRequest | Record<string, unknown>
  ): Promise<ApiCallResult<GenerateRoutesSuccess>> {
    const t0 = Date.now();
    const res = await this.request.post('/api/generate-routes', {
      data: payload,
      headers: { 'Content-Type': 'application/json' },
      timeout: 75_000,
    });
    return parseResponse<GenerateRoutesSuccess>(res, t0);
  }

  async generateRoutesRaw(
    rawBody: string,
    contentType = 'application/json'
  ): Promise<ApiCallResult<GenerateRoutesSuccess>> {
    const t0 = Date.now();
    const res = await this.request.post('/api/generate-routes', {
      data: rawBody,
      headers: { 'Content-Type': contentType },
    });
    return parseResponse<GenerateRoutesSuccess>(res, t0);
  }
}

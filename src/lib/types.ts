export interface GeoPoint {
  lat: number;
  lon: number;
  ele?: number;
  distMeters?: number;
}

export interface ElevationSample {
  distMeters: number;
  normDist: number; // 0..1
  eleMeters: number;
}

export interface TargetEventProfile {
  id: string;
  name: string;
  sourceType: "gpx" | "tcx" | "csv" | "url" | "html" | "image" | "synthetic";
  sourceUrl?: string;
  isEstimated: boolean;
  distanceMeters: number;
  elevationGainMeters: number;
  elevationLossMeters: number;
  netElevationMeters: number;
  minElevationMeters: number;
  maxElevationMeters: number;
  profile: ElevationSample[]; // resampled to 100 uniform points (normDist 0..1)
  rawPoints?: GeoPoint[];
  warnings?: string[];
}

export interface LocationResult {
  lat: number;
  lon: number;
  displayName: string;
  provider: "coordinates" | "photon" | "nominatim";
}

export interface SimilarityBreakdown {
  overallScore: number; // 0..100
  distanceScore: number; // 0..100
  elevationGainScore: number; // 0..100
  elevationLossScore: number; // 0..100
  shapeScore: number; // 0..100
  distanceDiffPercent: number; // signed % e.g. -4.2 or +8.1
  gainDiffMeters: number;
  lossDiffMeters: number;
  rmseMeters: number;
  correlation: number; // -1..1 (1.0 for flat-to-flat)
}

export interface ProfileComparisonPoint {
  normDistPercent: number; // 0..100
  targetDistMeters: number;
  candidateDistMeters: number;
  targetEleMeters: number;
  candidateEleMeters: number;
  targetRelEleMeters: number; // relative to start (e - e0)
  candidateRelEleMeters: number;
}

export type ProfileComparison = ProfileComparisonPoint[];

export interface RouteCandidate {
  id: string;
  name: string;
  strategy: "loop" | "out-and-back" | "directional";
  routingProvider: "valhalla" | "brouter" | "fossgis-osrm";
  elevationProvider:
    | "valhalla-height"
    | "brouter"
    | "open-meteo"
    | "aws-terrarium"
    | "opentopodata";
  distanceMeters: number;
  durationSeconds: number;
  elevationGainMeters: number;
  elevationLossMeters: number;
  netElevationMeters: number;
  coordinates: GeoPoint[];
  profile: ElevationSample[];
  comparisonSeries: ProfileComparisonPoint[];
  similarity: SimilarityBreakdown;
}

export type DistanceUnit = "m" | "km" | "mi";
export type ElevationUnit = "m" | "ft";
export type EventFormat = "gpx" | "tcx" | "csv" | "auto";

export interface ParseOptions {
  filename?: string;
  format?: EventFormat;
  name?: string;
  distanceUnit?: DistanceUnit;
  elevationUnit?: ElevationUnit;
  deadbandMeters?: number;
  sourceType?: TargetEventProfile["sourceType"];
  sourceUrl?: string;
  isEstimated?: boolean;
}

export type ImportErrorCode =
  | "INVALID_INPUT"
  | "EMPTY_INPUT"
  | "INVALID_JSON"
  | "FILE_TOO_LARGE"
  | "UNSUPPORTED_FORMAT"
  | "MALFORMED_XML"
  | "PARSE_ERROR"
  | "NO_TRACK_POINTS"
  | "NO_ELEVATION_DATA"
  | "INVALID_COORDINATES"
  | "INVALID_URL"
  | "SSRF_BLOCKED"
  | "UNREACHABLE"
  | "HTTP_ERROR"
  | "UNSUPPORTED_CONTENT_TYPE"
  | "NO_ROUTE_DATA_FOUND"
  | "CREDENTIALS_UNAVAILABLE"
  | "GEMINI_REQUEST_FAILED"
  | "GEMINI_TIMEOUT";

export interface ApiError {
  code: ImportErrorCode | string;
  message: string;
  fallbackHint?: string;
}

export class EventImportError extends Error {
  readonly code: ImportErrorCode;
  readonly status: number;
  readonly statusCode: number;
  readonly fallbackHint?: string;

  constructor(
    code: ImportErrorCode,
    message: string,
    status = 400,
    fallbackHint?: string
  ) {
    super(message);
    this.name = "EventImportError";
    this.code = code;
    this.status = status;
    this.statusCode = status;
    this.fallbackHint = fallbackHint;
  }
}

export interface ImportEventJsonRequest {
  mode: "text" | "url" | "html" | "image";
  content?: string;
  url?: string;
  mimeType?: string;
  format?: EventFormat;
  distanceUnit?: DistanceUnit;
  elevationUnit?: ElevationUnit;
  name?: string;
}

export interface ImportEventResponse {
  event: TargetEventProfile;
}

export interface GeocodeResponse {
  results: LocationResult[];
}

export interface GenerateRoutesRequest {
  start: { lat: number; lon: number; displayName?: string };
  targetEvent: TargetEventProfile;
  preferences?: {
    routeType?: "any" | "loop" | "out-and-back";
    maxResults?: number;
  };
}

export interface GenerateRoutesResponse {
  start: LocationResult;
  routes: RouteCandidate[];
  warnings?: string[];
}

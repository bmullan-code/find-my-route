import { GoogleAuth } from "google-auth-library";
import { EventImportError, TargetEventProfile } from "../types";
import { buildTargetEventProfile } from "./geo";

const METERS_PER_MILE = 1609.344;
const METERS_PER_KM = 1000;
const METERS_PER_FOOT = 0.3048;

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MIN_IMAGE_ROUTE_METERS = 100;
export const MAX_IMAGE_ROUTE_METERS = 200_000;

export const DEFAULT_VERTEX_LOCATION = "us-central1";
export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
const DEFAULT_GEMINI_TIMEOUT_MS = 25_000;

export type SupportedImageMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif";

export interface GeminiMileSample {
  mile: number;
  elevation: number;
}

export interface GeminiIntermediateSample {
  mile: number;
  elevation: number;
}

export interface GeminiBetweenMileSegment {
  fromMile: number;
  toMile: number;
  elevationChange?: number;
  imputedGain?: number;
  imputedLoss?: number;
  intermediateSamples?: GeminiIntermediateSample[];
}

export interface GeminiElevationExtraction {
  isElevationChart: boolean;
  rejectionReason?: string;
  eventName?: string;
  distanceUnit: "mi" | "km" | "m";
  elevationUnit: "ft" | "m";
  totalDistanceInChartUnits: number;
  totalDistanceMiles: number;
  mileSamples: GeminiMileSample[];
  betweenMileSegments?: GeminiBetweenMileSegment[];
  notes?: string;
}

export interface VertexAuthResult {
  token: string;
  projectId: string;
}

export interface ImageImporterDeps {
  fetchFn?: typeof fetch;
  getAuthCredentials?: () => Promise<VertexAuthResult>;
  projectId?: string;
  location?: string;
  model?: string;
  timeoutMs?: number;
}

export interface ImageImportOptions {
  mimeType?: string;
  filename?: string;
  name?: string;
}

export const ELEVATION_EXTRACTION_PROMPT = [
  "You are analyzing an image of a running, cycling, or race course elevation profile chart.",
  "Determine whether the image actually depicts an elevation profile chart (distance on X-axis, elevation/altitude on Y-axis).",
  "If it is NOT an elevation profile chart (or has no readable axes/curve), set isElevationChart to false and explain why in rejectionReason.",
  "",
  "If it IS an elevation profile chart:",
  "1. Infer the chart's X-axis distanceUnit ('mi', 'km', or 'm') and Y-axis elevationUnit ('ft' or 'm').",
  "2. Read the totalDistanceInChartUnits and convert it to totalDistanceMiles (1 mi = 1.609344 km = 1609.344 m).",
  "3. Attempt to sample the elevation along the curve at every 1-mile interval starting at mile 0 (0, 1, 2, ... up to floor(totalDistanceMiles)) PLUS the final endpoint at totalDistanceMiles. Express elevations in the chart's elevationUnit.",
  "4. For each interval between consecutive mile markers in betweenMileSegments (fromMile -> toMile), impute the elevation changes between miles: estimate elevationChange, imputedGain, imputedLoss (all in elevationUnit), and provide 1 to 3 intermediateSamples ({ mile, elevation }) where the curve climbs, peaks, dips, or changes slope between those mile markers.",
  "5. Remember 100% precision is not possible from a chart screenshot; provide a faithful, smooth approximation of the overall shape and major climbs/descents.",
  "6. If a race or route title is visible in the image, include it in eventName.",
].join("\n");

const GEMINI_RESPONSE_SCHEMA = {
  type: "OBJECT",
  required: [
    "isElevationChart",
    "distanceUnit",
    "elevationUnit",
    "totalDistanceInChartUnits",
    "totalDistanceMiles",
    "mileSamples",
  ],
  properties: {
    isElevationChart: { type: "BOOLEAN" },
    rejectionReason: { type: "STRING" },
    eventName: { type: "STRING" },
    distanceUnit: { type: "STRING", enum: ["mi", "km", "m"] },
    elevationUnit: { type: "STRING", enum: ["ft", "m"] },
    totalDistanceInChartUnits: { type: "NUMBER" },
    totalDistanceMiles: { type: "NUMBER" },
    mileSamples: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        required: ["mile", "elevation"],
        properties: {
          mile: { type: "NUMBER" },
          elevation: { type: "NUMBER" },
        },
      },
    },
    betweenMileSegments: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        required: ["fromMile", "toMile"],
        properties: {
          fromMile: { type: "NUMBER" },
          toMile: { type: "NUMBER" },
          elevationChange: { type: "NUMBER" },
          imputedGain: { type: "NUMBER" },
          imputedLoss: { type: "NUMBER" },
          intermediateSamples: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              required: ["mile", "elevation"],
              properties: {
                mile: { type: "NUMBER" },
                elevation: { type: "NUMBER" },
              },
            },
          },
        },
      },
    },
    notes: { type: "STRING" },
  },
};

export function detectImageMimeTypeFromBytes(
  buffer: Buffer
): SupportedImageMimeType | null {
  if (buffer.byteLength < 6) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.byteLength >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }

  // WEBP: "RIFF" .... "WEBP"
  if (
    buffer.byteLength >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  // GIF: GIF87a or GIF89a
  const gifHeader = buffer.subarray(0, 6).toString("ascii");
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
    return "image/gif";
  }

  return null;
}

export function validateImageInput(
  buffer: Buffer,
  options?: { mimeType?: string; filename?: string }
): { buffer: Buffer; mimeType: SupportedImageMimeType } {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw new EventImportError(
      "EMPTY_INPUT",
      "Uploaded or pasted image is empty.",
      400
    );
  }

  if (buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new EventImportError(
      "FILE_TOO_LARGE",
      "Image exceeds 10 MB size limit.",
      413
    );
  }

  const declared = options?.mimeType?.split(";")[0]?.trim().toLowerCase();
  if (
    declared &&
    declared !== "application/octet-stream" &&
    declared !== "image/jpg" &&
    declared !== "image/png" &&
    declared !== "image/jpeg" &&
    declared !== "image/webp" &&
    declared !== "image/gif"
  ) {
    throw new EventImportError(
      "UNSUPPORTED_FORMAT",
      `Unsupported file type '${declared}'. Please upload or paste a PNG, JPEG, WebP, or GIF elevation chart image.`,
      400,
      "Upload a PNG, JPEG, WebP, or GIF screenshot, or switch to Upload File for GPX/TCX/CSV."
    );
  }

  const detected = detectImageMimeTypeFromBytes(buffer);
  if (!detected) {
    throw new EventImportError(
      "UNSUPPORTED_FORMAT",
      "Unreadable or non-image file. Please upload or paste a valid PNG, JPEG, WebP, or GIF elevation chart image.",
      400,
      "Upload a PNG, JPEG, WebP, or GIF screenshot of an elevation profile chart."
    );
  }

  return { buffer, mimeType: detected };
}

export function parseBase64ImageInput(
  content: string,
  declaredMimeType?: string
): { buffer: Buffer; mimeType?: string } {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new EventImportError(
      "EMPTY_INPUT",
      "Image content is empty.",
      400
    );
  }

  let mimeType = declaredMimeType;
  let base64Payload = trimmed;

  const dataUrlMatch = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.+)$/is.exec(trimmed);
  if (dataUrlMatch) {
    mimeType = mimeType || dataUrlMatch[1].trim();
    base64Payload = dataUrlMatch[2].replace(/\s+/g, "");
  } else {
    base64Payload = trimmed.replace(/\s+/g, "");
  }

  if (
    !base64Payload ||
    base64Payload.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(base64Payload)
  ) {
    throw new EventImportError(
      "INVALID_INPUT",
      "Image payload is not valid base64 image data.",
      400
    );
  }

  const padding = base64Payload.endsWith("==")
    ? 2
    : base64Payload.endsWith("=")
      ? 1
      : 0;
  const estimatedBytes = Math.floor((base64Payload.length * 3) / 4) - padding;
  if (estimatedBytes > MAX_IMAGE_BYTES) {
    throw new EventImportError(
      "FILE_TOO_LARGE",
      "Image exceeds 10 MB size limit.",
      413
    );
  }

  const buffer = Buffer.from(base64Payload, "base64");
  if (buffer.byteLength === 0) {
    throw new EventImportError("EMPTY_INPUT", "Image content is empty.", 400);
  }

  return { buffer, mimeType };
}

async function resolveDefaultVertexCredentials(
  explicitProjectId?: string
): Promise<VertexAuthResult> {
  try {
    const auth = new GoogleAuth({
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    });
    const projectId =
      explicitProjectId?.trim() ||
      process.env.VERTEX_AI_PROJECT?.trim() ||
      process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
      process.env.GCLOUD_PROJECT?.trim() ||
      process.env.GCP_PROJECT?.trim() ||
      (await auth.getProjectId().catch(() => null)) ||
      "";

    if (!projectId) {
      throw new EventImportError(
        "CREDENTIALS_UNAVAILABLE",
        "Google Cloud project ID is not configured for Vertex AI Gemini.",
        503,
        "Configure GOOGLE_CLOUD_PROJECT and Application Default Credentials, or upload a GPX/TCX/CSV file instead."
      );
    }

    const client = await auth.getClient();
    const tokenResponse = await client.getAccessToken();
    const token =
      typeof tokenResponse === "string"
        ? tokenResponse
        : tokenResponse?.token ?? "";

    if (!token) {
      throw new EventImportError(
        "CREDENTIALS_UNAVAILABLE",
        "Unable to obtain a Google Cloud access token for Vertex AI.",
        503,
        "Configure server-side Google Cloud credentials, or upload a GPX/TCX/CSV file instead."
      );
    }

    return { token, projectId };
  } catch (err) {
    if (err instanceof EventImportError) {
      throw err;
    }
    throw new EventImportError(
      "CREDENTIALS_UNAVAILABLE",
      "Server-side Vertex AI credentials are unavailable.",
      503,
      "Configure Google Cloud Application Default Credentials (GOOGLE_APPLICATION_CREDENTIALS) and GOOGLE_CLOUD_PROJECT, or upload a GPX/TCX/CSV file instead."
    );
  }
}

function buildVertexGenerateContentUrl(
  projectId: string,
  location: string,
  model: string
): string {
  const safeLocation = encodeURIComponent(location);
  const safeProject = encodeURIComponent(projectId);
  const safeModel = encodeURIComponent(model);
  const host =
    location === "global"
      ? "aiplatform.googleapis.com"
      : `${safeLocation}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${safeProject}/locations/${safeLocation}/publishers/google/models/${safeModel}:generateContent`;
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

export async function callVertexGeminiForElevationChart(
  buffer: Buffer,
  mimeType: SupportedImageMimeType,
  deps?: ImageImporterDeps
): Promise<GeminiElevationExtraction> {
  const getCreds =
    deps?.getAuthCredentials ??
    (() => resolveDefaultVertexCredentials(deps?.projectId));

  const creds = await getCreds();
  if (!creds?.token || !creds?.projectId) {
    throw new EventImportError(
      "CREDENTIALS_UNAVAILABLE",
      "Server-side Vertex AI credentials are unavailable.",
      503,
      "Configure Google Cloud credentials and project ID, or upload a GPX/TCX/CSV file instead."
    );
  }

  const location =
    deps?.location?.trim() ||
    process.env.VERTEX_AI_LOCATION?.trim() ||
    process.env.GOOGLE_CLOUD_LOCATION?.trim() ||
    DEFAULT_VERTEX_LOCATION;
  const model =
    deps?.model?.trim() ||
    process.env.GEMINI_MODEL?.trim() ||
    process.env.VERTEX_GEMINI_MODEL?.trim() ||
    DEFAULT_GEMINI_MODEL;

  const url = buildVertexGenerateContentUrl(creds.projectId, location, model);
  const fetchFn = deps?.fetchFn ?? fetch;
  const timeoutMs = deps?.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: buffer.toString("base64"),
                },
              },
              {
                text: ELEVATION_EXTRACTION_PROMPT,
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 8192,
          responseMimeType: "application/json",
          responseSchema: GEMINI_RESPONSE_SCHEMA,
          ...(model.includes("2.5")
            ? { thinkingConfig: { thinkingBudget: 512 } }
            : {}),
        },
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new EventImportError(
        "GEMINI_TIMEOUT",
        "Timed out waiting for Gemini to process the elevation chart image.",
        504,
        "Try a clearer or smaller image, or upload a GPX/TCX/CSV file instead."
      );
    }
    throw new EventImportError(
      "GEMINI_REQUEST_FAILED",
      "Failed to communicate with Vertex AI Gemini.",
      502,
      "Retry shortly or upload a GPX/TCX/CSV file instead."
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    throw new EventImportError(
      "CREDENTIALS_UNAVAILABLE",
      `Vertex AI rejected server credentials (HTTP ${response.status}).`,
      503,
      "Verify Vertex AI IAM permissions (roles/aiplatform.user) and API enablement, or upload a GPX/TCX/CSV file instead."
    );
  }

  if (!response.ok) {
    throw new EventImportError(
      "GEMINI_REQUEST_FAILED",
      `Vertex AI Gemini request failed (HTTP ${response.status}).`,
      502,
      "Retry shortly or upload a GPX/TCX/CSV file instead."
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new EventImportError(
      "GEMINI_REQUEST_FAILED",
      "Received invalid JSON response from Vertex AI Gemini.",
      502
    );
  }

  const candidates =
    payload &&
    typeof payload === "object" &&
    "candidates" in payload &&
    Array.isArray((payload as { candidates?: unknown[] }).candidates)
      ? (payload as { candidates: Array<Record<string, unknown>> }).candidates
      : [];

  const firstContent = candidates[0]?.content as
    | { parts?: Array<{ text?: unknown }> }
    | undefined;
  const textParts = (firstContent?.parts ?? [])
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean);

  const rawText = stripJsonCodeFences(textParts.join("\n"));
  if (!rawText) {
    throw new EventImportError(
      "NO_ELEVATION_DATA",
      "Gemini did not return an elevation profile for this image.",
      422,
      "Ensure the image clearly shows an elevation chart with labeled distance and elevation axes."
    );
  }

  try {
    return JSON.parse(rawText) as GeminiElevationExtraction;
  } catch {
    throw new EventImportError(
      "NO_ELEVATION_DATA",
      "Gemini returned an unreadable elevation profile structure.",
      422,
      "Try a clearer screenshot of the elevation chart or upload a GPX/TCX/CSV file."
    );
  }
}

function normalizeDistanceUnit(raw: unknown): "mi" | "km" | "m" {
  if (typeof raw !== "string") return "mi";
  const lower = raw.trim().toLowerCase();
  if (lower === "km" || lower === "kilometer" || lower === "kilometers") {
    return "km";
  }
  if (lower === "m" || lower === "meter" || lower === "meters") {
    return "m";
  }
  return "mi";
}

function normalizeElevationUnit(raw: unknown): "ft" | "m" {
  if (typeof raw !== "string") return "ft";
  const lower = raw.trim().toLowerCase();
  if (lower === "m" || lower === "meter" || lower === "meters") {
    return "m";
  }
  return "ft";
}

function chartDistanceToMiles(value: number, unit: "mi" | "km" | "m"): number {
  if (unit === "km") return (value * METERS_PER_KM) / METERS_PER_MILE;
  if (unit === "m") return value / METERS_PER_MILE;
  return value;
}

const GENERIC_CLIPBOARD_BASENAMES = new Set([
  "image",
  "pasted-elevation-chart",
  "clipboard-chart",
]);

function stripFilenameExtension(filename?: string): string | undefined {
  if (!filename) return undefined;
  const cleaned = filename.replace(/\.[^.]+$/, "").trim();
  if (!cleaned || GENERIC_CLIPBOARD_BASENAMES.has(cleaned.toLowerCase())) {
    return undefined;
  }
  return cleaned;
}

export function imputeElevationProfileFromGemini(
  extraction: GeminiElevationExtraction,
  options?: { filename?: string; name?: string }
): TargetEventProfile {
  if (!extraction || typeof extraction !== "object") {
    throw new EventImportError(
      "NO_ELEVATION_DATA",
      "No elevation profile data could be extracted from the image.",
      422
    );
  }

  if (extraction.isElevationChart === false) {
    const reason = extraction.rejectionReason?.trim();
    throw new EventImportError(
      "NO_ELEVATION_DATA",
      reason ||
        "The uploaded or pasted image does not appear to be an elevation profile chart.",
      422,
      "Upload a screenshot of an elevation profile chart showing distance and elevation."
    );
  }

  const distanceUnit = normalizeDistanceUnit(extraction.distanceUnit);
  const elevationUnit = normalizeElevationUnit(extraction.elevationUnit);
  const eleScale = elevationUnit === "ft" ? METERS_PER_FOOT : 1;

  const rawMileSamples = Array.isArray(extraction.mileSamples)
    ? extraction.mileSamples
    : [];
  const validAnchors = rawMileSamples
    .filter(
      (s): s is GeminiMileSample =>
        Boolean(s) &&
        typeof s.mile === "number" &&
        Number.isFinite(s.mile) &&
        s.mile >= 0 &&
        typeof s.elevation === "number" &&
        Number.isFinite(s.elevation)
    )
    .map((s) => ({ mile: s.mile, elevation: s.elevation }))
    .sort((a, b) => a.mile - b.mile);

  if (validAnchors.length < 2) {
    throw new EventImportError(
      "NO_ELEVATION_DATA",
      "Could not extract enough elevation samples from the chart image.",
      422,
      "Ensure the chart has visible distance and elevation axis labels."
    );
  }

  // If the first anchor is very close to 0 (e.g. 0.02), snap to 0.
  if (validAnchors[0].mile > 0 && validAnchors[0].mile <= 0.15) {
    validAnchors[0] = { ...validAnchors[0], mile: 0 };
  }

  const segments = Array.isArray(extraction.betweenMileSegments)
    ? extraction.betweenMileSegments
    : [];

  const maxSegmentMile = segments.reduce((max, seg) => {
    if (
      seg &&
      typeof seg.toMile === "number" &&
      Number.isFinite(seg.toMile) &&
      seg.toMile > max
    ) {
      return seg.toMile;
    }
    return max;
  }, 0);

  // If the first anchor starts after mile 0 (e.g. mile 1), backfill mile 0 using segment delta if available.
  if (validAnchors[0].mile > 0.15) {
    const firstMile = validAnchors[0].mile;
    const firstEle = validAnchors[0].elevation;
    const initialSeg = segments.find(
      (s) =>
        s &&
        typeof s.fromMile === "number" &&
        s.fromMile <= 0.15 &&
        typeof s.toMile === "number" &&
        Math.abs(s.toMile - firstMile) <= 0.15
    );
    const delta =
      initialSeg &&
      typeof initialSeg.elevationChange === "number" &&
      Number.isFinite(initialSeg.elevationChange)
        ? initialSeg.elevationChange
        : 0;
    validAnchors.unshift({ mile: 0, elevation: firstEle - delta });
  }

  const maxAnchorMile = validAnchors[validAnchors.length - 1].mile;
  const chartTotalInMiles =
    typeof extraction.totalDistanceInChartUnits === "number" &&
    Number.isFinite(extraction.totalDistanceInChartUnits) &&
    extraction.totalDistanceInChartUnits > 0
      ? chartDistanceToMiles(extraction.totalDistanceInChartUnits, distanceUnit)
      : undefined;

  let totalMiles =
    typeof extraction.totalDistanceMiles === "number" &&
    Number.isFinite(extraction.totalDistanceMiles) &&
    extraction.totalDistanceMiles > 0
      ? extraction.totalDistanceMiles
      : chartTotalInMiles ?? Math.max(maxAnchorMile, maxSegmentMile);

  // Guard against Gemini echoing chart units (e.g. 10 km) directly into totalDistanceMiles.
  if (
    distanceUnit !== "mi" &&
    chartTotalInMiles !== undefined &&
    typeof extraction.totalDistanceInChartUnits === "number" &&
    Math.abs(totalMiles - extraction.totalDistanceInChartUnits) <=
      0.02 * extraction.totalDistanceInChartUnits &&
    maxAnchorMile <= chartTotalInMiles * 1.15
  ) {
    totalMiles = chartTotalInMiles;
  }

  totalMiles = Math.max(totalMiles, maxAnchorMile, maxSegmentMile);

  // If mileSamples stopped at the last whole mile (e.g. 9.0) before totalMiles (e.g. 9.9), append the endpoint.
  if (totalMiles > maxAnchorMile + 0.05) {
    const lastEle = validAnchors[validAnchors.length - 1].elevation;
    const tailSeg = segments.find(
      (s) =>
        s &&
        typeof s.fromMile === "number" &&
        Math.abs(s.fromMile - maxAnchorMile) <= 0.15 &&
        typeof s.toMile === "number" &&
        s.toMile > maxAnchorMile
    );
    const tailDelta =
      tailSeg &&
      typeof tailSeg.elevationChange === "number" &&
      Number.isFinite(tailSeg.elevationChange)
        ? tailSeg.elevationChange
        : 0;
    validAnchors.push({ mile: totalMiles, elevation: lastEle + tailDelta });
  }

  // Build map of anchor points keyed by rounded mile for lookup during segment synthesis.
  const combinedPoints: Array<{ mile: number; elevation: number; priority: number }> =
    validAnchors.map((a) => ({
      mile: Math.min(a.mile, totalMiles),
      elevation: a.elevation,
      priority: 2, // Higher priority than interpolated intermediates
    }));

  const findElevationNearMile = (targetMile: number): number | undefined => {
    let best: { diff: number; elevation: number } | null = null;
    for (const pt of validAnchors) {
      const diff = Math.abs(pt.mile - targetMile);
      if (diff <= 0.05 && (!best || diff < best.diff)) {
        best = { diff, elevation: pt.elevation };
      }
    }
    return best?.elevation;
  };

  for (const seg of segments) {
    if (
      !seg ||
      typeof seg.fromMile !== "number" ||
      typeof seg.toMile !== "number" ||
      !Number.isFinite(seg.fromMile) ||
      !Number.isFinite(seg.toMile) ||
      seg.toMile <= seg.fromMile
    ) {
      continue;
    }

    const fromMile = Math.max(0, seg.fromMile);
    const toMile = Math.min(totalMiles, seg.toMile);
    if (toMile <= fromMile) {
      continue;
    }

    const rawIntermediates = Array.isArray(seg.intermediateSamples)
      ? seg.intermediateSamples
      : [];

    const validIntermediates = rawIntermediates.filter(
      (pt): pt is GeminiIntermediateSample =>
        Boolean(pt) &&
        typeof pt.mile === "number" &&
        Number.isFinite(pt.mile) &&
        pt.mile > fromMile + 1e-3 &&
        pt.mile < toMile - 1e-3 &&
        typeof pt.elevation === "number" &&
        Number.isFinite(pt.elevation)
    );

    if (validIntermediates.length > 0) {
      for (const pt of validIntermediates) {
        combinedPoints.push({
          mile: pt.mile,
          elevation: pt.elevation,
          priority: 1,
        });
      }
      continue;
    }

    // Fallback imputation when Gemini provided between-mile gain/loss without intermediate samples.
    const startEle = findElevationNearMile(fromMile);
    const endEle = findElevationNearMile(toMile);
    if (startEle !== undefined && endEle !== undefined) {
      const delta = endEle - startEle;
      const gain =
        typeof seg.imputedGain === "number" &&
        Number.isFinite(seg.imputedGain) &&
        seg.imputedGain >= 0
          ? seg.imputedGain
          : undefined;
      const loss =
        typeof seg.imputedLoss === "number" &&
        Number.isFinite(seg.imputedLoss) &&
        seg.imputedLoss >= 0
          ? seg.imputedLoss
          : undefined;

      const extraUp =
        gain !== undefined ? Math.max(0, gain - Math.max(0, delta)) : 0;
      const extraDown =
        loss !== undefined ? Math.max(0, loss - Math.max(0, -delta)) : 0;
      const extraExcursion = Math.min(extraUp, extraDown);

      if (extraExcursion > 1) {
        const midMile = (fromMile + toMile) / 2;
        const peakEle = Math.max(startEle, endEle) + extraExcursion;
        combinedPoints.push({
          mile: midMile,
          elevation: peakEle,
          priority: 1,
        });
      }
    }
  }

  // Sort by mile ascending, deduplicate near-identical miles keeping higher priority.
  combinedPoints.sort((a, b) => a.mile - b.mile || b.priority - a.priority);

  const deduped: Array<{ mile: number; elevation: number }> = [];
  for (const pt of combinedPoints) {
    const prev = deduped[deduped.length - 1];
    if (!prev || pt.mile - prev.mile > 1e-4) {
      deduped.push({ mile: pt.mile, elevation: pt.elevation });
    }
  }

  if (deduped.length < 2) {
    throw new EventImportError(
      "NO_ELEVATION_DATA",
      "Could not construct a valid elevation profile from the extracted chart samples.",
      422
    );
  }

  // Ensure monotonic distance samples in meters starting at 0 or positive offset.
  const firstMile = deduped[0].mile;
  const samples = deduped.map((pt) => ({
    distMeters: (pt.mile - firstMile) * METERS_PER_MILE,
    eleMeters: pt.elevation * eleScale,
  }));

  const totalDistMeters = samples[samples.length - 1].distMeters;
  if (
    !Number.isFinite(totalDistMeters) ||
    totalDistMeters < MIN_IMAGE_ROUTE_METERS ||
    totalDistMeters > MAX_IMAGE_ROUTE_METERS
  ) {
    throw new EventImportError(
      "NO_ELEVATION_DATA",
      `Extracted route distance (${Math.round(totalDistMeters)} m) is outside the supported range (100 m to 200 km).`,
      422,
      "Ensure the distance axis on the elevation chart is clearly legible."
    );
  }

  const eventName =
    options?.name?.trim() ||
    extraction.eventName?.trim() ||
    stripFilenameExtension(options?.filename) ||
    "Elevation Chart Profile";

  const warnings: string[] = [
    "Imputed approximate elevation profile from chart image (1-mile interval sampling with between-mile estimation).",
  ];
  if (extraction.notes?.trim()) {
    warnings.push(extraction.notes.trim());
  }

  return buildTargetEventProfile({
    name: eventName,
    sourceType: "image",
    isEstimated: true,
    samples,
    deadbandMeters: 0,
    warnings,
  });
}

export async function importEventFromImage(
  buffer: Buffer,
  options?: ImageImportOptions,
  deps?: ImageImporterDeps
): Promise<TargetEventProfile> {
  const validated = validateImageInput(buffer, {
    mimeType: options?.mimeType,
    filename: options?.filename,
  });

  const extraction = await callVertexGeminiForElevationChart(
    validated.buffer,
    validated.mimeType,
    deps
  );

  return imputeElevationProfileFromGemini(extraction, {
    filename: options?.filename,
    name: options?.name,
  });
}

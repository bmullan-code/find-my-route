import { NextResponse } from "next/server";
import { GeoServiceError } from "@/lib/geo/geocoder";
import {
  generateRoutes,
  isValidProfileSample,
  MAX_TARGET_DISTANCE_METERS,
  MIN_TARGET_DISTANCE_METERS,
} from "@/lib/geo/routeGenerator";
import { isValidLatLon } from "@/lib/parsers/geo";
import { GenerateRoutesRequest } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function errorResponse(
  status: number,
  code: string,
  message: string,
  fallbackHint?: string
) {
  return NextResponse.json(
    {
      error: {
        code,
        message,
        ...(fallbackHint ? { fallbackHint } : {}),
      },
    },
    { status }
  );
}

function validateGenerateRoutesBody(
  body: unknown
): GenerateRoutesRequest | { error: NextResponse } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      error: errorResponse(
        400,
        "INVALID_JSON",
        "Request body must be a JSON object."
      ),
    };
  }

  const raw = body as Record<string, unknown>;
  const start = raw.start as Record<string, unknown> | undefined;

  if (
    !start ||
    typeof start !== "object" ||
    Array.isArray(start) ||
    typeof start.lat !== "number" ||
    typeof start.lon !== "number" ||
    !isValidLatLon(start.lat, start.lon)
  ) {
    return {
      error: errorResponse(
        400,
        "INVALID_COORDINATES",
        "Valid 'start' coordinates ({ lat, lon }) are required."
      ),
    };
  }

  if (
    start.displayName !== undefined &&
    typeof start.displayName !== "string"
  ) {
    return {
      error: errorResponse(
        400,
        "INVALID_INPUT",
        "start.displayName must be a string when provided."
      ),
    };
  }

  const targetEvent = raw.targetEvent as Record<string, unknown> | undefined;
  if (!targetEvent || typeof targetEvent !== "object" || Array.isArray(targetEvent)) {
    return {
      error: errorResponse(
        400,
        "INVALID_INPUT",
        "A valid 'targetEvent' object is required."
      ),
    };
  }

  const dist = targetEvent.distanceMeters;
  const gain = targetEvent.elevationGainMeters;
  const loss = targetEvent.elevationLossMeters;
  const profile = targetEvent.profile;

  if (
    typeof dist !== "number" ||
    !Number.isFinite(dist) ||
    dist < MIN_TARGET_DISTANCE_METERS ||
    dist > MAX_TARGET_DISTANCE_METERS ||
    typeof gain !== "number" ||
    !Number.isFinite(gain) ||
    gain < 0 ||
    typeof loss !== "number" ||
    !Number.isFinite(loss) ||
    loss < 0 ||
    !Array.isArray(profile) ||
    profile.length < 2 ||
    profile.some((s) => !isValidProfileSample(s))
  ) {
    return {
      error: errorResponse(
        400,
        "INVALID_INPUT",
        `targetEvent must include distanceMeters between ${MIN_TARGET_DISTANCE_METERS} and ${MAX_TARGET_DISTANCE_METERS}, non-negative gain/loss, and a profile with at least 2 valid elevation samples (finite eleMeters and distMeters or normDist).`
      ),
    };
  }

  const prefsRaw = raw.preferences as Record<string, unknown> | undefined;
  if (prefsRaw !== undefined) {
    if (!prefsRaw || typeof prefsRaw !== "object" || Array.isArray(prefsRaw)) {
      return {
        error: errorResponse(
          400,
          "INVALID_INPUT",
          "preferences must be an object when provided."
        ),
      };
    }
    if (
      prefsRaw.routeType !== undefined &&
      prefsRaw.routeType !== "any" &&
      prefsRaw.routeType !== "loop" &&
      prefsRaw.routeType !== "out-and-back"
    ) {
      return {
        error: errorResponse(
          400,
          "INVALID_INPUT",
          "preferences.routeType must be 'any', 'loop', or 'out-and-back'."
        ),
      };
    }
    if (
      prefsRaw.maxResults !== undefined &&
      (typeof prefsRaw.maxResults !== "number" ||
        !Number.isFinite(prefsRaw.maxResults) ||
        prefsRaw.maxResults < 1)
    ) {
      return {
        error: errorResponse(
          400,
          "INVALID_INPUT",
          "preferences.maxResults must be a positive number."
        ),
      };
    }
  }

  return raw as unknown as GenerateRoutesRequest;
}

export async function POST(request: Request) {
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return errorResponse(400, "INVALID_JSON", "Invalid JSON request body.");
    }

    const validated = validateGenerateRoutesBody(body);
    if ("error" in validated) {
      return validated.error;
    }

    const result = await generateRoutes(validated);
    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof GeoServiceError) {
      return errorResponse(err.status, err.code, err.message, err.fallbackHint);
    }
    const message =
      err instanceof Error ? err.message : "Failed to generate nearby routes.";
    return errorResponse(502, "ROUTING_UNAVAILABLE", message);
  }
}

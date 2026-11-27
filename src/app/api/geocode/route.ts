import { NextResponse } from "next/server";
import { geocodeLocation, GeoServiceError } from "@/lib/geo/geocoder";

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

function handleCaughtError(err: unknown) {
  if (err instanceof GeoServiceError) {
    return errorResponse(err.status, err.code, err.message, err.fallbackHint);
  }
  const message =
    err instanceof Error ? err.message : "Failed to geocode location.";
  return errorResponse(502, "GEOCODER_UNAVAILABLE", message);
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const q = url.searchParams.get("q");
    if (q === null || !q.trim()) {
      return errorResponse(
        400,
        "INVALID_INPUT",
        "Query parameter 'q' is required and must be non-empty."
      );
    }

    const results = await geocodeLocation(q);
    return NextResponse.json({ results }, { status: 200 });
  } catch (err) {
    return handleCaughtError(err);
  }
}

export async function POST(request: Request) {
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return errorResponse(400, "INVALID_JSON", "Invalid JSON request body.");
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse(
        400,
        "INVALID_JSON",
        "Request body must be a JSON object."
      );
    }

    const q = (body as { q?: unknown }).q;
    if (typeof q !== "string" || !q.trim()) {
      return errorResponse(
        400,
        "INVALID_INPUT",
        "Field 'q' must be a non-empty string."
      );
    }

    const results = await geocodeLocation(q);
    return NextResponse.json({ results }, { status: 200 });
  } catch (err) {
    return handleCaughtError(err);
  }
}

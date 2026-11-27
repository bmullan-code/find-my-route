import { NextResponse } from "next/server";
import { parseEventInput } from "@/lib/parsers";
import {
  importEventFromImage,
  parseBase64ImageInput,
} from "@/lib/parsers/imageImporter";
import {
  importEventFromHtml,
  importEventFromUrl,
  looksLikeHtml,
  UrlImportError,
} from "@/lib/parsers/urlImporter";
import {
  DistanceUnit,
  ElevationUnit,
  EventFormat,
  EventImportError,
  ImportEventJsonRequest,
} from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024;
const MAX_RAW_BODY_BYTES = MAX_PAYLOAD_BYTES + 256 * 1024;

async function readBodyWithLimit(
  request: Request,
  maxBytes: number
): Promise<Buffer> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await request.body?.cancel().catch(() => {});
      throw new EventImportError(
        "FILE_TOO_LARGE",
        "Request payload exceeds 10 MB size limit.",
        413
      );
    }
  }

  if (!request.body) {
    const buf = Buffer.from(await request.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new EventImportError(
        "FILE_TOO_LARGE",
        "Request payload exceeds 10 MB size limit.",
        413
      );
    }
    return buf;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new EventImportError(
            "FILE_TOO_LARGE",
            "Request payload exceeds 10 MB size limit.",
            413
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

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
  if (
    err instanceof UrlImportError &&
    err.code === "HTTP_ERROR" &&
    err.upstreamStatus !== undefined &&
    err.upstreamStatus >= 400 &&
    err.upstreamStatus < 500
  ) {
    return errorResponse(422, err.code, err.message, err.fallbackHint);
  }
  if (err instanceof EventImportError) {
    return errorResponse(err.status, err.code, err.message, err.fallbackHint);
  }
  const message =
    err instanceof Error ? err.message : "Failed to import target event.";
  return errorResponse(400, "PARSE_ERROR", message);
}

function asFormat(val: unknown): EventFormat | undefined {
  if (val === "gpx" || val === "tcx" || val === "csv" || val === "auto") {
    return val;
  }
  return undefined;
}

function asDistanceUnit(val: unknown): DistanceUnit | undefined {
  if (val === "m" || val === "km" || val === "mi") {
    return val;
  }
  return undefined;
}

function asElevationUnit(val: unknown): ElevationUnit | undefined {
  if (val === "m" || val === "ft") {
    return val;
  }
  return undefined;
}

export async function POST(request: Request) {
  const rawContentType = request.headers.get("content-type") ?? "";
  const contentType = rawContentType.toLowerCase();

  try {
    if (contentType.includes("multipart/form-data")) {
      const rawBody = await readBodyWithLimit(request, MAX_RAW_BODY_BYTES);
      const formData = await new Response(new Uint8Array(rawBody), {
        headers: { "content-type": rawContentType },
      }).formData();
      const fileEntry = formData.get("file");

      if (
        !fileEntry ||
        typeof fileEntry === "string" ||
        typeof fileEntry.arrayBuffer !== "function"
      ) {
        return errorResponse(
          400,
          "EMPTY_INPUT",
          "Missing uploaded 'file' in multipart form data."
        );
      }

      if (fileEntry.size === 0) {
        return errorResponse(400, "EMPTY_INPUT", "Uploaded file is empty.");
      }

      if (fileEntry.size > MAX_PAYLOAD_BYTES) {
        return errorResponse(
          413,
          "FILE_TOO_LARGE",
          "Uploaded file exceeds 10 MB size limit."
        );
      }

      const modeRaw = formData.get("mode");
      const modeStr =
        typeof modeRaw === "string" ? modeRaw.trim().toLowerCase() : "";
      const nameRaw = formData.get("name");
      const eventName =
        typeof nameRaw === "string" && nameRaw.trim()
          ? nameRaw.trim()
          : undefined;
      const filename =
        "name" in fileEntry && typeof fileEntry.name === "string"
          ? fileEntry.name
          : undefined;
      const mimeType =
        "type" in fileEntry && typeof fileEntry.type === "string"
          ? fileEntry.type
          : undefined;

      const looksLikeImageUpload =
        modeStr === "image" ||
        (!modeStr &&
          ((mimeType && mimeType.toLowerCase().startsWith("image/")) ||
            /\.(png|jpe?g|webp|gif)$/i.test(filename ?? "")));

      if (looksLikeImageUpload) {
        const buffer = Buffer.from(await fileEntry.arrayBuffer());
        const event = await importEventFromImage(buffer, {
          mimeType,
          filename,
          name: eventName,
        });
        return NextResponse.json({ event }, { status: 200 });
      }

      const text = await fileEntry.text();
      if (!text.trim()) {
        return errorResponse(400, "EMPTY_INPUT", "Uploaded file is empty.");
      }

      const format = asFormat(formData.get("format"));
      const distanceUnit = asDistanceUnit(formData.get("distanceUnit"));
      const elevationUnit = asElevationUnit(formData.get("elevationUnit"));

      const event = parseEventInput(text, {
        filename,
        format,
        distanceUnit,
        elevationUnit,
        name: eventName,
      });

      return NextResponse.json({ event }, { status: 200 });
    }

    if (contentType.includes("application/json")) {
      const rawBody = await readBodyWithLimit(request, MAX_RAW_BODY_BYTES);
      let body: ImportEventJsonRequest;
      try {
        body = JSON.parse(rawBody.toString("utf8")) as ImportEventJsonRequest;
      } catch {
        return errorResponse(400, "INVALID_JSON", "Invalid JSON request body.");
      }

      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorResponse(400, "INVALID_JSON", "Request body must be a JSON object.");
      }

      if (
        typeof body.content === "string" &&
        Buffer.byteLength(body.content, "utf8") > MAX_PAYLOAD_BYTES
      ) {
        return errorResponse(
          413,
          "FILE_TOO_LARGE",
          "Pasted content exceeds 10 MB size limit."
        );
      }

      const mode =
        body.mode ??
        (typeof body.url === "string" && !body.content ? "url" : "text");

      if (mode === "url") {
        if (typeof body.url !== "string" || !body.url.trim()) {
          return errorResponse(
            400,
            "INVALID_URL",
            "A non-empty 'url' is required when mode is 'url'."
          );
        }
        const event = await importEventFromUrl(body.url);
        return NextResponse.json({ event }, { status: 200 });
      }

      const trimmedSourceUrl =
        typeof body.url === "string" && body.url.trim()
          ? body.url.trim()
          : undefined;

      if (mode === "html") {
        if (typeof body.content !== "string" || !body.content.trim()) {
          return errorResponse(
            400,
            "EMPTY_INPUT",
            "Non-empty 'content' is required when mode is 'html'."
          );
        }
        const event = await importEventFromHtml(body.content, {
          sourceUrl: trimmedSourceUrl,
        });
        return NextResponse.json({ event }, { status: 200 });
      }

      if (mode === "text") {
        if (typeof body.content !== "string" || !body.content.trim()) {
          return errorResponse(
            400,
            "EMPTY_INPUT",
            "Non-empty 'content' is required when mode is 'text'."
          );
        }

        const format = asFormat(body.format);
        if ((!format || format === "auto") && looksLikeHtml(body.content)) {
          const event = await importEventFromHtml(body.content, {
            sourceUrl: trimmedSourceUrl,
          });
          return NextResponse.json({ event }, { status: 200 });
        }

        const event = parseEventInput(body.content, {
          format: format ?? "auto",
          distanceUnit: asDistanceUnit(body.distanceUnit),
          elevationUnit: asElevationUnit(body.elevationUnit),
          name:
            typeof body.name === "string" && body.name.trim()
              ? body.name.trim()
              : undefined,
        });
        return NextResponse.json({ event }, { status: 200 });
      }

      if (mode === "image") {
        if (typeof body.content !== "string" || !body.content.trim()) {
          return errorResponse(
            400,
            "EMPTY_INPUT",
            "Non-empty base64 'content' is required when mode is 'image'."
          );
        }
        const { buffer, mimeType } = parseBase64ImageInput(
          body.content,
          typeof body.mimeType === "string" ? body.mimeType : undefined
        );
        const event = await importEventFromImage(buffer, {
          mimeType,
          name:
            typeof body.name === "string" && body.name.trim()
              ? body.name.trim()
              : undefined,
        });
        return NextResponse.json({ event }, { status: 200 });
      }

      return errorResponse(
        400,
        "INVALID_INPUT",
        `Unsupported import mode '${String(mode)}'. Expected 'text', 'url', 'html', or 'image'.`
      );
    }

    return errorResponse(
      415,
      "UNSUPPORTED_CONTENT_TYPE",
      "Content-Type must be 'multipart/form-data' or 'application/json'."
    );
  } catch (err) {
    return handleCaughtError(err);
  }
}

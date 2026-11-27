import {
  EventFormat,
  EventImportError,
  ParseOptions,
  TargetEventProfile,
} from "../types";
import { parseCsv } from "./csv";
import { stripBom } from "./geo";
import { parseGpx } from "./gpx";
import { parseTcx } from "./tcx";

export { parseGpx } from "./gpx";
export { parseTcx } from "./tcx";
export { parseCsv } from "./csv";
export {
  callVertexGeminiForElevationChart,
  detectImageMimeTypeFromBytes,
  importEventFromImage,
  imputeElevationProfileFromGemini,
  parseBase64ImageInput,
  validateImageInput,
} from "./imageImporter";
export {
  buildTargetEventProfile,
  computeElevationMetrics,
  extractXmlText,
  haversineMeters,
  interpolateMissingElevations,
  isValidLatLon,
  resampleProfile,
  stripBom,
} from "./geo";

function detectFormat(content: string, options?: ParseOptions): Exclude<EventFormat, "auto"> {
  if (options?.format && options.format !== "auto") {
    return options.format;
  }

  const filename = options?.filename?.toLowerCase() ?? "";
  if (filename.endsWith(".gpx")) return "gpx";
  if (filename.endsWith(".tcx")) return "tcx";
  if (filename.endsWith(".csv") || filename.endsWith(".tsv")) return "csv";

  const trimmed = stripBom(content).trimStart();
  if (!trimmed) {
    throw new EventImportError("INVALID_INPUT", "Event input is empty.", 400);
  }

  if (trimmed.startsWith("<")) {
    if (/<(?:[a-z0-9_-]+:)?TrainingCenterDatabase\b/i.test(trimmed)) {
      return "tcx";
    }
    if (/<(?:[a-z0-9_-]+:)?gpx\b/i.test(trimmed)) {
      return "gpx";
    }
    throw new EventImportError(
      "UNSUPPORTED_FORMAT",
      "Unrecognized XML format; expected GPX or TCX.",
      400,
      "Upload a .gpx, .tcx, or .csv file, or paste event webpage HTML."
    );
  }

  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  if (
    nonEmptyLines.length >= 2 &&
    nonEmptyLines.some((l) => /[,;\t]/.test(l))
  ) {
    return "csv";
  }

  throw new EventImportError(
    "UNSUPPORTED_FORMAT",
    "Could not detect route format; expected GPX, TCX, or CSV.",
    400,
    "Specify the format or upload a .gpx, .tcx, or .csv file."
  );
}

export function parseEventInput(
  content: string,
  options?: ParseOptions
): TargetEventProfile {
  const cleaned = stripBom(content);
  if (!cleaned.trim()) {
    throw new EventImportError("INVALID_INPUT", "Event input is empty.", 400);
  }

  const format = detectFormat(cleaned, options);
  if (format === "gpx") {
    return parseGpx(cleaned, options);
  }
  if (format === "tcx") {
    return parseTcx(cleaned, options);
  }
  return parseCsv(cleaned, options);
}

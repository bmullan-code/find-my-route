import {
  DistanceUnit,
  ElevationUnit,
  EventImportError,
  GeoPoint,
  ParseOptions,
  TargetEventProfile,
} from "../types";
import {
  buildTargetEventProfile,
  haversineMeters,
  interpolateMissingElevations,
  isValidLatLon,
  stripBom,
} from "./geo";

const METERS_PER_MILE = 1609.344;
const METERS_PER_FOOT = 0.3048;

function detectDelimiter(line: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && (ch === "," || ch === ";" || ch === "\t")) {
      counts[ch]++;
    }
  }

  let best = ",";
  let max = 0;
  for (const delim of [",", ";", "\t"]) {
    if (counts[delim] > max) {
      max = counts[delim];
      best = delim;
    }
  }
  return best;
}

function parseCsvLine(line: string, delimiter: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function parseNullableNumber(cell: string | undefined): number | undefined {
  if (cell === undefined) return undefined;
  const trimmed = cell.trim();
  if (
    trimmed === "" ||
    /^(null|n\/?a|nan|-|--)$/i.test(trimmed)
  ) {
    return undefined;
  }
  const normalized = trimmed.replace(/,/g, "");
  const n = Number(normalized);
  return Number.isFinite(n) ? n : undefined;
}

function isNullPlaceholderCell(cell: string): boolean {
  const trimmed = cell.trim();
  return trimmed === "" || /^(null|n\/?a|nan|-|--)$/i.test(trimmed);
}

function isNumericOrNullCell(cell: string): boolean {
  if (isNullPlaceholderCell(cell)) return true;
  return parseNullableNumber(cell) !== undefined;
}

function splitCamelAndLower(header: string): string {
  return header.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

function tokenizeHeader(header: string): string[] {
  return splitCamelAndLower(header)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function detectDistanceUnitFromHeader(header: string): DistanceUnit {
  const spaced = splitCamelAndLower(header);
  const norm = header.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (
    /(^|[^a-z])(mi|mile|miles)([^a-z]|$)/.test(spaced) ||
    /^(?:dist|distance)(mi|mile|miles)$/.test(norm)
  ) {
    return "mi";
  }
  if (
    /(^|[^a-z])(km|kilometer|kilometers|kilometre|kilometres)([^a-z]|$)/.test(
      spaced
    ) ||
    /^(?:dist|distance)(km|kilometer|kilometers|kilometre|kilometres)$/.test(
      norm
    )
  ) {
    return "km";
  }
  return "m";
}

function detectElevationUnitFromHeader(header: string): ElevationUnit {
  const spaced = splitCamelAndLower(header);
  const norm = header.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (
    /(^|[^a-z])(ft|foot|feet)([^a-z]|$)/.test(spaced) ||
    /^(?:ele|elev|elevation|alt|altitude|height)(ft|foot|feet)$/.test(norm)
  ) {
    return "ft";
  }
  return "m";
}

function distanceToMeters(val: number, unit: DistanceUnit): number {
  if (unit === "mi") return val * METERS_PER_MILE;
  if (unit === "km") return val * 1000;
  return val;
}

function elevationToMeters(val: number, unit: ElevationUnit): number {
  if (unit === "ft") return val * METERS_PER_FOOT;
  return val;
}

export function parseCsv(
  csvText: string,
  options?: ParseOptions
): TargetEventProfile {
  const cleaned = stripBom(csvText)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");

  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  if (lines.length < 2) {
    throw new EventImportError(
      lines.length === 0 ? "INVALID_INPUT" : "NO_TRACK_POINTS",
      lines.length === 0
        ? "CSV input is empty."
        : "CSV must contain at least 2 data rows.",
      lines.length === 0 ? 400 : 422
    );
  }

  const delimiter = detectDelimiter(lines[0]);
  const rows = lines.map((line) => parseCsvLine(line, delimiter));
  const firstRow = rows[0];
  const hasHeader = firstRow.some((cell) => !isNumericOrNullCell(cell));

  const warnings: string[] = [];
  let distanceCol = -1;
  let eleCol = -1;
  let latCol = -1;
  let lonCol = -1;
  let distUnit: DistanceUnit = options?.distanceUnit ?? "m";
  let eleUnit: ElevationUnit = options?.elevationUnit ?? "m";
  let dataStartIndex = 0;

  if (hasHeader) {
    dataStartIndex = 1;
    const LAT_EXACT = new Set(["lat", "latitude"]);
    const LON_EXACT = new Set(["lon", "lng", "long", "longitude"]);
    const DIST_UNIT_TOKENS = new Set([
      "miles",
      "mile",
      "mi",
      "km",
      "kilometer",
      "kilometers",
      "kilometre",
      "kilometres",
      "meters",
      "metres",
      "meter",
      "metre",
      "m",
    ]);
    const DIST_EXACT = new Set([
      "distance",
      "dist",
      "distm",
      "distancem",
      "distancemeters",
      "distancemetres",
      "distmeters",
      "distmetres",
      "distancekm",
      "distkm",
      "distancekilometer",
      "distancekilometers",
      "distancekilometre",
      "distancekilometres",
      "distkilometer",
      "distkilometers",
      "distkilometre",
      "distkilometres",
      "distancemi",
      "distmi",
      "distancemile",
      "distancemiles",
      "distmile",
      "distmiles",
    ]);
    const ELE_UNIT_TOKENS = new Set([
      "feet",
      "foot",
      "ft",
      "meters",
      "metres",
      "meter",
      "metre",
      "m",
    ]);
    const ELE_STEM_TOKENS = new Set([
      "elevation",
      "elev",
      "ele",
      "altitude",
      "alt",
      "height",
    ]);
    const ELE_EXACT = new Set([
      "elevation",
      "ele",
      "elev",
      "altitude",
      "alt",
      "height",
      "elem",
      "elevm",
      "elevationm",
      "altm",
      "altitudem",
      "heightm",
      "elevationmeters",
      "elevationmetres",
      "elevmeters",
      "elemeters",
      "altitudemeters",
      "altmeters",
      "eleft",
      "elevft",
      "elevationft",
      "altft",
      "altitudeft",
      "heightft",
      "elefeet",
      "elevfeet",
      "elevationfeet",
      "altfeet",
      "altitudefeet",
      "heightfeet",
      "elevationfoot",
    ]);

    let bestLatScore = 0;
    let bestLonScore = 0;
    let bestDistScore = 0;
    let bestEleScore = 0;

    for (let c = 0; c < firstRow.length; c++) {
      const raw = firstRow[c];
      const tokens = tokenizeHeader(raw);
      const norm = tokens.join("");

      const latScore = LAT_EXACT.has(norm)
        ? 100
        : tokens.includes("lat") || tokens.includes("latitude")
          ? 60
          : 0;
      if (latScore > bestLatScore) {
        bestLatScore = latScore;
        latCol = c;
      }

      const lonScore = LON_EXACT.has(norm)
        ? 100
        : tokens.includes("lon") ||
            tokens.includes("lng") ||
            tokens.includes("long") ||
            tokens.includes("longitude")
          ? 60
          : 0;
      if (lonScore > bestLonScore) {
        bestLonScore = lonScore;
        lonCol = c;
      }

      const distScore = DIST_EXACT.has(norm)
        ? 100
        : tokens.length >= 2 &&
            (tokens[0] === "distance" || tokens[0] === "dist") &&
            tokens.slice(1).every((t) => DIST_UNIT_TOKENS.has(t) || t === "in")
          ? 90
          : tokens.includes("distance") || tokens.includes("dist")
            ? 60
            : DIST_UNIT_TOKENS.has(norm)
              ? 40
              : 0;
      if (distScore > bestDistScore) {
        bestDistScore = distScore;
        distanceCol = c;
      }

      const eleScore = ELE_EXACT.has(norm)
        ? 100
        : tokens.length >= 2 &&
            ELE_STEM_TOKENS.has(tokens[0]) &&
            tokens.slice(1).every((t) => ELE_UNIT_TOKENS.has(t) || t === "in")
          ? 90
          : tokens.some((t) => ELE_STEM_TOKENS.has(t))
            ? 60
            : norm === "feet" || norm === "foot" || norm === "ft"
              ? 40
              : 0;
      if (eleScore > bestEleScore) {
        bestEleScore = eleScore;
        eleCol = c;
      }
    }

    if (!options?.distanceUnit && distanceCol !== -1) {
      distUnit = detectDistanceUnitFromHeader(firstRow[distanceCol]);
    }
    if (!options?.elevationUnit && eleCol !== -1) {
      eleUnit = detectElevationUnitFromHeader(firstRow[eleCol]);
    }

    if (eleCol === -1 || (distanceCol === -1 && (latCol === -1 || lonCol === -1))) {
      throw new EventImportError(
        "INVALID_INPUT",
        "CSV header must include elevation and either distance or lat/lon columns.",
        400,
        "Expected headers like 'distance_km,elevation_m' or 'lat,lon,elevation_m'."
      );
    }
  } else {
    const colCount = firstRow.length;
    if (colCount === 2) {
      distanceCol = 0;
      eleCol = 1;
    } else if (colCount >= 3) {
      const c0 = rows
        .map((r) => parseNullableNumber(r[0]))
        .filter((v): v is number => v !== undefined);
      const c1 = rows
        .map((r) => parseNullableNumber(r[1]))
        .filter((v): v is number => v !== undefined);

      const pairedCoords: Array<{ lat: number; lon: number }> = [];
      for (const r of rows) {
        const v0 = parseNullableNumber(r[0]);
        const v1 = parseNullableNumber(r[1]);
        if (v0 !== undefined && v1 !== undefined) {
          pairedCoords.push({ lat: v0, lon: v1 });
        }
      }

      let maxStepMeters = 0;
      let totalCoordDistMeters = 0;
      for (let i = 1; i < pairedCoords.length; i++) {
        const step = haversineMeters(
          pairedCoords[i - 1].lat,
          pairedCoords[i - 1].lon,
          pairedCoords[i].lat,
          pairedCoords[i].lon
        );
        if (step > maxStepMeters) maxStepMeters = step;
        totalCoordDistMeters += step;
      }

      const c0MonotonicFromNonNeg =
        c0.length >= 2 &&
        c0[0] >= 0 &&
        c0[c0.length - 1] > c0[0] &&
        c0.every((v, idx) => idx === 0 || v >= c0[idx - 1]);

      const looksLikeDistanceSeries =
        c0MonotonicFromNonNeg &&
        (Math.abs(c0[0]) < 1e-6 || (c0[0] < 10 && maxStepMeters > 5_000));

      const looksLikeCoords =
        pairedCoords.length >= 2 &&
        c0.every((v) => Math.abs(v) <= 90) &&
        c1.every((v) => Math.abs(v) <= 180) &&
        maxStepMeters <= 50_000 &&
        totalCoordDistMeters <= 500_000 &&
        !looksLikeDistanceSeries;

      if (looksLikeCoords) {
        latCol = 0;
        lonCol = 1;
        eleCol = 2;
      } else {
        distanceCol = 0;
        eleCol = 1;
      }
    } else {
      throw new EventImportError(
        "INVALID_INPUT",
        "CSV must have at least 2 columns (distance, elevation or lat, lon, elevation).",
        400
      );
    }

    if (distanceCol !== -1 && !options?.distanceUnit) {
      const distVals = rows
        .map((r) => parseNullableNumber(r[distanceCol]))
        .filter((v): v is number => v !== undefined);
      const maxDist = distVals.length > 0 ? Math.max(...distVals) : 0;
      if (maxDist <= 60) {
        distUnit = "km";
        warnings.push(
          "Headerless CSV assumed km for distance; specify unit if miles or meters"
        );
      } else {
        distUnit = "m";
      }
    }
  }

  const dataRows = rows.slice(dataStartIndex);
  if (dataRows.length < 2) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "CSV must contain at least 2 data rows.",
      422
    );
  }

  if (latCol !== -1 && lonCol !== -1) {
    const coordEntries: Array<{ lat: number; lon: number; ele?: number; distMeters: number }> = [];
    let skippedRows = 0;
    let cumDist = 0;
    let prev: { lat: number; lon: number } | undefined;

    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i];
      const lat = parseNullableNumber(row[latCol]);
      const lon = parseNullableNumber(row[lonCol]);
      if (lat === undefined || lon === undefined) {
        skippedRows++;
        continue;
      }
      if (!isValidLatLon(lat, lon)) {
        throw new EventImportError(
          "INVALID_COORDINATES",
          `Invalid coordinates in CSV row ${i + dataStartIndex + 1}.`,
          422
        );
      }
      if (prev) {
        cumDist += haversineMeters(prev.lat, prev.lon, lat, lon);
      }
      const rawEle = parseNullableNumber(row[eleCol]);
      const eleMeters =
        rawEle !== undefined ? elevationToMeters(rawEle, eleUnit) : undefined;
      coordEntries.push({ lat, lon, ele: eleMeters, distMeters: cumDist });
      prev = { lat, lon };
    }

    if (skippedRows > 0) {
      warnings.push(`Skipped ${skippedRows} CSV row(s) with invalid coordinates`);
    }
    if (coordEntries.length < 2) {
      throw new EventImportError(
        "NO_TRACK_POINTS",
        "CSV must contain at least 2 valid coordinate rows.",
        422
      );
    }

    const { elevations, missingCount } = interpolateMissingElevations(
      coordEntries.map((e) => e.ele)
    );
    if (missingCount > 0) {
      warnings.push(`Interpolated ${missingCount} missing elevation values`);
    }

    const rawPoints: GeoPoint[] = coordEntries.map((e, i) => ({
      lat: e.lat,
      lon: e.lon,
      ele: elevations[i],
      distMeters: e.distMeters,
    }));

    const samples = rawPoints.map((p) => ({
      distMeters: p.distMeters ?? 0,
      eleMeters: p.ele ?? 0,
    }));

    return buildTargetEventProfile({
      name: options?.name?.trim() || "CSV Route",
      sourceType: options?.sourceType ?? "csv",
      sourceUrl: options?.sourceUrl,
      isEstimated: options?.isEstimated ?? false,
      samples,
      rawPoints,
      warnings,
      deadbandMeters: options?.deadbandMeters,
    });
  }

  // Distance + elevation schema
  const distEntries: Array<{ distMeters: number; ele?: number }> = [];
  let skippedRows = 0;

  for (const row of dataRows) {
    const rawDist = parseNullableNumber(row[distanceCol]);
    if (rawDist === undefined) {
      skippedRows++;
      continue;
    }
    if (rawDist < 0) {
      throw new EventImportError(
        "INVALID_INPUT",
        "CSV distance values cannot be negative.",
        400
      );
    }
    const distMeters = distanceToMeters(rawDist, distUnit);
    const rawEle = parseNullableNumber(row[eleCol]);
    const eleMeters =
      rawEle !== undefined ? elevationToMeters(rawEle, eleUnit) : undefined;
    distEntries.push({ distMeters, ele: eleMeters });
  }

  if (skippedRows > 0) {
    warnings.push(`Skipped ${skippedRows} CSV row(s) with missing distance`);
  }
  if (distEntries.length < 2) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "CSV must contain at least 2 valid distance/elevation rows.",
      422
    );
  }

  let outOfOrder = false;
  for (let i = 1; i < distEntries.length; i++) {
    if (distEntries[i].distMeters < distEntries[i - 1].distMeters) {
      outOfOrder = true;
      break;
    }
  }
  if (outOfOrder) {
    distEntries.sort((a, b) => a.distMeters - b.distMeters);
    warnings.push("Unsorted CSV rows were sorted by distance");
  }

  const { elevations, missingCount } = interpolateMissingElevations(
    distEntries.map((e) => e.ele)
  );
  if (missingCount > 0) {
    warnings.push(`Interpolated ${missingCount} missing elevation values`);
  }

  const startOffset = distEntries[0].distMeters;
  if (startOffset > 0) {
    warnings.push("Normalized starting distance offset to 0 m");
  }

  const samples = distEntries.map((e, i) => ({
    distMeters: e.distMeters - startOffset,
    eleMeters: elevations[i],
  }));

  return buildTargetEventProfile({
    name: options?.name?.trim() || "CSV Elevation Profile",
    sourceType: options?.sourceType ?? "csv",
    sourceUrl: options?.sourceUrl,
    isEstimated: options?.isEstimated ?? false,
    samples,
    warnings,
    deadbandMeters: options?.deadbandMeters,
  });
}

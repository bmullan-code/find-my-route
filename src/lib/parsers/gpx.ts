import { XMLParser, XMLValidator } from "fast-xml-parser";
import {
  EventImportError,
  GeoPoint,
  ParseOptions,
  TargetEventProfile,
} from "../types";
import {
  buildTargetEventProfile,
  extractXmlText,
  haversineMeters,
  interpolateMissingElevations,
  isValidLatLon,
  stripBom,
} from "./geo";

type XmlTextValue =
  | string
  | number
  | ({ "#text"?: string | number } & Record<string, unknown>);

interface RawGpxPoint {
  "@_lat"?: string;
  "@_lon"?: string;
  ele?: XmlTextValue;
  time?: XmlTextValue;
}

interface RawGpxSegment {
  trkpt?: RawGpxPoint[];
}

interface RawGpxTrack {
  name?: XmlTextValue;
  trkseg?: RawGpxSegment[];
}

interface RawGpxRoute {
  name?: XmlTextValue;
  rtept?: RawGpxPoint[];
}

interface ParsedGpxRoot {
  gpx?: {
    metadata?: { name?: XmlTextValue };
    name?: XmlTextValue;
    trk?: RawGpxTrack[];
    rte?: RawGpxRoute[];
    wpt?: RawGpxPoint[];
  };
}

function parseFiniteNumber(val: unknown): number | undefined {
  const s = extractXmlText(val);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

function validatePointCoords(pt: RawGpxPoint, index: number): { lat: number; lon: number } {
  const lat = parseFiniteNumber(pt["@_lat"]);
  const lon = parseFiniteNumber(pt["@_lon"]);
  if (lat === undefined || lon === undefined || !isValidLatLon(lat, lon)) {
    throw new EventImportError(
      "INVALID_COORDINATES",
      `Invalid GPX coordinates at point ${index + 1}.`,
      422
    );
  }
  return { lat, lon };
}

export function parseGpx(
  xmlText: string,
  options?: ParseOptions
): TargetEventProfile {
  const cleaned = stripBom(xmlText).trim();
  if (!cleaned) {
    throw new EventImportError("INVALID_INPUT", "GPX input is empty.", 400);
  }

  const validation = XMLValidator.validate(cleaned);
  if (validation !== true) {
    throw new EventImportError(
      "MALFORMED_XML",
      `Malformed GPX XML: ${validation.err?.msg ?? "invalid syntax"}.`,
      400
    );
  }

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    removeNSPrefix: true,
    parseTagValue: false,
    parseAttributeValue: false,
    isArray: (tag) =>
      ["trk", "trkseg", "trkpt", "rte", "rtept", "wpt"].includes(tag),
  });

  const parsed = parser.parse(cleaned) as ParsedGpxRoot;
  const gpxRaw = parsed?.gpx;
  if (gpxRaw === undefined || gpxRaw === null) {
    throw new EventImportError(
      "MALFORMED_XML",
      "Missing <gpx> root element.",
      400
    );
  }
  const gpx = typeof gpxRaw === "object" ? gpxRaw : {};

  const warnings: string[] = [];
  const rawCoords: Array<{ lat: number; lon: number; ele?: number; distMeters: number }> = [];

  const tracks = gpx.trk ?? [];
  const trackSegments: RawGpxPoint[][] = [];
  for (const trk of tracks) {
    for (const seg of trk.trkseg ?? []) {
      if (seg.trkpt && seg.trkpt.length > 0) {
        trackSegments.push(seg.trkpt);
      }
    }
  }

  if (trackSegments.length > 0) {
    let cumDist = 0;
    let prevSegLast: { lat: number; lon: number } | undefined;
    let gapWarned = false;

    for (let s = 0; s < trackSegments.length; s++) {
      const pts = trackSegments[s];
      let prevInSeg: { lat: number; lon: number } | undefined;

      for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        const { lat, lon } = validatePointCoords(pt, rawCoords.length);

        if (i === 0 && prevSegLast && !gapWarned) {
          const gap = haversineMeters(
            prevSegLast.lat,
            prevSegLast.lon,
            lat,
            lon
          );
          if (gap > 50) {
            warnings.push(
              "Multiple track segments detected; inter-segment gaps excluded from total distance"
            );
            gapWarned = true;
          }
        }

        if (prevInSeg) {
          cumDist += haversineMeters(prevInSeg.lat, prevInSeg.lon, lat, lon);
        }

        const ele = parseFiniteNumber(pt.ele);
        rawCoords.push({ lat, lon, ele, distMeters: cumDist });
        prevInSeg = { lat, lon };
      }

      if (prevInSeg) {
        prevSegLast = prevInSeg;
      }
    }
  } else if ((gpx.rte ?? []).some((r) => (r.rtept?.length ?? 0) > 0)) {
    warnings.push("Parsed GPX route (<rtept>) points");
    let cumDist = 0;
    let prev: { lat: number; lon: number } | undefined;
    for (const rte of gpx.rte ?? []) {
      for (const pt of rte.rtept ?? []) {
        const { lat, lon } = validatePointCoords(pt, rawCoords.length);
        if (prev) {
          cumDist += haversineMeters(prev.lat, prev.lon, lat, lon);
        }
        const ele = parseFiniteNumber(pt.ele);
        rawCoords.push({ lat, lon, ele, distMeters: cumDist });
        prev = { lat, lon };
      }
    }
  } else if ((gpx.wpt?.length ?? 0) >= 2) {
    warnings.push("Parsed GPX waypoints (<wpt>) points");
    let cumDist = 0;
    let prev: { lat: number; lon: number } | undefined;
    for (const pt of gpx.wpt ?? []) {
      const { lat, lon } = validatePointCoords(pt, rawCoords.length);
      if (prev) {
        cumDist += haversineMeters(prev.lat, prev.lon, lat, lon);
      }
      const ele = parseFiniteNumber(pt.ele);
      rawCoords.push({ lat, lon, ele, distMeters: cumDist });
      prev = { lat, lon };
    }
  }

  if (rawCoords.length < 2) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "GPX file must contain at least 2 track, route, or waypoint coordinates.",
      422
    );
  }

  const { elevations, missingCount } = interpolateMissingElevations(
    rawCoords.map((p) => p.ele)
  );
  if (missingCount > 0) {
    warnings.push(`Interpolated ${missingCount} missing <ele> values`);
  }

  const rawPoints: GeoPoint[] = rawCoords.map((p, i) => ({
    lat: p.lat,
    lon: p.lon,
    ele: elevations[i],
    distMeters: p.distMeters,
  }));

  const samples = rawPoints.map((p) => ({
    distMeters: p.distMeters ?? 0,
    eleMeters: p.ele ?? 0,
  }));

  const name =
    options?.name?.trim() ||
    extractXmlText(gpx.metadata?.name) ||
    extractXmlText(gpx.trk?.[0]?.name) ||
    extractXmlText(gpx.rte?.[0]?.name) ||
    extractXmlText(gpx.name) ||
    "GPX Route";

  return buildTargetEventProfile({
    name,
    sourceType: options?.sourceType ?? "gpx",
    sourceUrl: options?.sourceUrl,
    isEstimated: options?.isEstimated ?? false,
    samples,
    rawPoints,
    warnings,
    deadbandMeters:
      options?.deadbandMeters ?? (samples.length > 50 ? 2.5 : undefined),
  });
}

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

interface RawTcxPosition {
  LatitudeDegrees?: XmlTextValue;
  LongitudeDegrees?: XmlTextValue;
}

interface RawTcxTrackpoint {
  Time?: XmlTextValue;
  Position?: RawTcxPosition;
  AltitudeMeters?: XmlTextValue;
  DistanceMeters?: XmlTextValue;
}

interface RawTcxTrack {
  Trackpoint?: RawTcxTrackpoint[];
}

interface RawTcxLap {
  Track?: RawTcxTrack[];
}

interface RawTcxCourse {
  Name?: XmlTextValue;
  Track?: RawTcxTrack[];
}

interface RawTcxActivity {
  Id?: XmlTextValue;
  Notes?: XmlTextValue;
  Lap?: RawTcxLap[];
}

interface ParsedTcxRoot {
  TrainingCenterDatabase?: {
    Courses?: {
      Course?: RawTcxCourse[];
    };
    Activities?: {
      Activity?: RawTcxActivity[];
    };
  };
}

function parseFiniteNumber(val: unknown): number | undefined {
  const s = extractXmlText(val);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

export function parseTcx(
  xmlText: string,
  options?: ParseOptions
): TargetEventProfile {
  const cleaned = stripBom(xmlText).trim();
  if (!cleaned) {
    throw new EventImportError("INVALID_INPUT", "TCX input is empty.", 400);
  }

  const validation = XMLValidator.validate(cleaned);
  if (validation !== true) {
    throw new EventImportError(
      "MALFORMED_XML",
      `Malformed TCX XML: ${validation.err?.msg ?? "invalid syntax"}.`,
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
      ["Course", "Activity", "Lap", "Track", "Trackpoint"].includes(tag),
  });

  const parsed = parser.parse(cleaned) as ParsedTcxRoot;
  const dbRaw = parsed?.TrainingCenterDatabase;
  if (dbRaw === undefined || dbRaw === null) {
    throw new EventImportError(
      "MALFORMED_XML",
      "Missing <TrainingCenterDatabase> root element.",
      400
    );
  }
  const db = typeof dbRaw === "object" ? dbRaw : {};

  const course = (db.Courses?.Course ?? []).find((c) =>
    (c.Track ?? []).some((t) => (t.Trackpoint?.length ?? 0) > 0)
  );
  const activity = (db.Activities?.Activity ?? []).find((a) =>
    (a.Lap ?? []).some((l) =>
      (l.Track ?? []).some((t) => (t.Trackpoint?.length ?? 0) > 0)
    )
  );

  const collected: Array<{ lapIndex: number; tp: RawTcxTrackpoint }> = [];

  if (course) {
    for (const track of course.Track ?? []) {
      for (const tp of track.Trackpoint ?? []) {
        collected.push({ lapIndex: 0, tp });
      }
    }
  } else if (activity) {
    const laps = activity.Lap ?? [];
    for (let lapIndex = 0; lapIndex < laps.length; lapIndex++) {
      for (const track of laps[lapIndex].Track ?? []) {
        for (const tp of track.Trackpoint ?? []) {
          collected.push({ lapIndex, tp });
        }
      }
    }
  }

  if (collected.length < 2) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "TCX file must contain at least 2 <Trackpoint> elements.",
      422
    );
  }

  const warnings: string[] = [];
  const entries: Array<{
    lat?: number;
    lon?: number;
    ele?: number;
    distMeters: number;
  }> = [];

  let cumDist = 0;
  let lapDistOffset = 0;
  let prevRawDist: number | undefined;
  let prevNormDist: number | undefined;
  let prevPos: { lat: number; lon: number } | undefined;
  let distSinceLastPos = 0;
  let prevLapIndex = -1;
  let lapResetWarned = false;
  let missingPositionCount = 0;

  for (let i = 0; i < collected.length; i++) {
    const { lapIndex, tp } = collected[i];

    let pos: { lat: number; lon: number } | undefined;
    if (tp.Position) {
      const lat = parseFiniteNumber(tp.Position.LatitudeDegrees);
      const lon = parseFiniteNumber(tp.Position.LongitudeDegrees);
      if (lat !== undefined || lon !== undefined) {
        if (lat === undefined || lon === undefined || !isValidLatLon(lat, lon)) {
          throw new EventImportError(
            "INVALID_COORDINATES",
            `Invalid TCX coordinates at trackpoint ${i + 1}.`,
            422
          );
        }
        pos = { lat, lon };
      }
    }
    if (!pos) {
      missingPositionCount++;
    }

    const rawDist = parseFiniteNumber(tp.DistanceMeters);
    if (rawDist !== undefined && prevRawDist !== undefined) {
      const crossedLapWithReset =
        lapIndex !== prevLapIndex && rawDist < prevRawDist - 1;
      const intraLapReset = rawDist < prevRawDist - 10;
      if (crossedLapWithReset || intraLapReset) {
        lapDistOffset += prevRawDist;
        if (!lapResetWarned) {
          warnings.push(
            "Detected <DistanceMeters> lap reset; accumulated continuous total distance"
          );
          lapResetWarned = true;
        }
      }
    }
    const normDist =
      rawDist !== undefined ? rawDist + lapDistOffset : undefined;

    if (i > 0) {
      if (pos && prevPos) {
        if (
          distSinceLastPos > 0 &&
          normDist !== undefined &&
          prevNormDist !== undefined
        ) {
          cumDist += Math.max(0, normDist - prevNormDist);
        } else {
          cumDist += Math.max(
            0,
            haversineMeters(prevPos.lat, prevPos.lon, pos.lat, pos.lon) -
              distSinceLastPos
          );
        }
      } else if (normDist !== undefined && prevNormDist !== undefined) {
        const delta = Math.max(0, normDist - prevNormDist);
        cumDist += delta;
        if (!pos) {
          distSinceLastPos += delta;
        }
      }
    }

    const ele = parseFiniteNumber(tp.AltitudeMeters);
    entries.push({
      lat: pos?.lat,
      lon: pos?.lon,
      ele,
      distMeters: cumDist,
    });

    if (pos) {
      prevPos = pos;
      distSinceLastPos = 0;
    }
    if (rawDist !== undefined) {
      prevRawDist = rawDist;
    }
    if (normDist !== undefined) {
      prevNormDist = normDist;
    }
    prevLapIndex = lapIndex;
  }

  if (missingPositionCount > 0) {
    warnings.push(
      `Skipped GPS coordinates on ${missingPositionCount} trackpoint(s) missing <Position>`
    );
  }

  const { elevations, missingCount } = interpolateMissingElevations(
    entries.map((e) => e.ele)
  );
  if (missingCount > 0) {
    warnings.push(`Interpolated ${missingCount} missing <AltitudeMeters> values`);
  }

  if (
    entries[entries.length - 1].distMeters <= 0 &&
    missingPositionCount === entries.length
  ) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "TCX trackpoints must include <Position> coordinates or increasing <DistanceMeters> values.",
      422,
      "Export the TCX file with GPS coordinates or cumulative distance data."
    );
  }

  const samples = entries.map((e, i) => ({
    distMeters: e.distMeters,
    eleMeters: elevations[i],
  }));

  const rawPoints: GeoPoint[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.lat !== undefined && e.lon !== undefined) {
      rawPoints.push({
        lat: e.lat,
        lon: e.lon,
        ele: elevations[i],
        distMeters: e.distMeters,
      });
    }
  }

  const name =
    options?.name?.trim() ||
    extractXmlText(course?.Name) ||
    extractXmlText(activity?.Id) ||
    extractXmlText(activity?.Notes) ||
    "TCX Route";

  return buildTargetEventProfile({
    name,
    sourceType: options?.sourceType ?? "tcx",
    sourceUrl: options?.sourceUrl,
    isEstimated: options?.isEstimated ?? false,
    samples,
    rawPoints: rawPoints.length > 0 ? rawPoints : undefined,
    warnings,
    deadbandMeters:
      options?.deadbandMeters ?? (samples.length > 50 ? 2.5 : undefined),
  });
}

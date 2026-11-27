import {
  computeElevationMetrics,
  haversineMeters,
  interpolateMissingElevations,
  isValidLatLon,
  resampleProfile,
} from "@/lib/parsers/geo";
import {
  ElevationSample,
  EventImportError,
  GeoPoint,
  ProfileComparisonPoint,
  RouteCandidate,
} from "@/lib/types";

export const PROFILE_SAMPLE_COUNT = 100;
export const DEM_DEADBAND_METERS = 2.5;

export interface CandidateProfileData {
  distanceMeters: number;
  coordinates: GeoPoint[];
  profile: ElevationSample[];
  elevationGainMeters: number;
  elevationLossMeters: number;
  netElevationMeters: number;
  minElevationMeters: number;
  maxElevationMeters: number;
}

export function computeCumulativeDistances(points: GeoPoint[]): GeoPoint[] {
  if (points.length === 0) {
    return [];
  }

  let cumulativeMeters = 0;
  const result: GeoPoint[] = new Array(points.length);

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!isValidLatLon(pt.lat, pt.lon)) {
      throw new EventImportError(
        "INVALID_COORDINATES",
        `Invalid coordinate at route point ${i + 1}.`,
        422
      );
    }

    if (i > 0) {
      const prev = points[i - 1];
      cumulativeMeters += haversineMeters(prev.lat, prev.lon, pt.lat, pt.lon);
    }

    result[i] = {
      ...pt,
      distMeters: cumulativeMeters,
    };
  }

  return result;
}

export function smoothElevationSamples(
  samples: Array<{ distMeters: number; eleMeters: number }>,
  passes = 1
): Array<{ distMeters: number; eleMeters: number }> {
  if (samples.length < 3 || passes <= 0) {
    return samples.map((s) => ({
      distMeters: s.distMeters,
      eleMeters: s.eleMeters,
    }));
  }

  let current = samples.map((s) => ({
    distMeters: s.distMeters,
    eleMeters: s.eleMeters,
  }));

  for (let pass = 0; pass < passes; pass++) {
    const next = current.map((s) => ({ ...s }));
    for (let i = 1; i < current.length - 1; i++) {
      next[i].eleMeters =
        0.25 * current[i - 1].eleMeters +
        0.5 * current[i].eleMeters +
        0.25 * current[i + 1].eleMeters;
    }
    current = next;
  }

  return current;
}

export function buildCandidateProfileData(
  points: GeoPoint[],
  options?: {
    deadbandMeters?: number;
    smoothPasses?: number;
  }
): CandidateProfileData {
  if (points.length === 0) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "Cannot build candidate elevation profile from empty coordinates.",
      422
    );
  }

  const withDistances = computeCumulativeDistances(points);
  const { elevations } = interpolateMissingElevations(
    withDistances.map((pt) => pt.ele)
  );

  const coordinates: GeoPoint[] = withDistances.map((pt, i) => ({
    lat: pt.lat,
    lon: pt.lon,
    ele: elevations[i],
    distMeters: pt.distMeters,
  }));

  const rawSamples = coordinates.map((pt) => ({
    distMeters: pt.distMeters ?? 0,
    eleMeters: pt.ele ?? 0,
  }));

  const smoothPasses = options?.smoothPasses ?? 0;
  const processedSamples =
    smoothPasses > 0
      ? smoothElevationSamples(rawSamples, smoothPasses)
      : rawSamples;

  const deadbandMeters = options?.deadbandMeters ?? DEM_DEADBAND_METERS;
  const metrics = computeElevationMetrics(processedSamples, deadbandMeters);
  const profile = resampleProfile(processedSamples, PROFILE_SAMPLE_COUNT);
  const distanceMeters = coordinates[coordinates.length - 1].distMeters ?? 0;

  return {
    distanceMeters,
    coordinates,
    profile,
    elevationGainMeters: metrics.elevationGainMeters,
    elevationLossMeters: metrics.elevationLossMeters,
    netElevationMeters: metrics.netElevationMeters,
    minElevationMeters: metrics.minElevationMeters,
    maxElevationMeters: metrics.maxElevationMeters,
  };
}

export function normalizeProfileToCount(
  profile: ElevationSample[],
  count = PROFILE_SAMPLE_COUNT
): ElevationSample[] {
  if (profile.length === 0) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "Cannot align an empty elevation profile.",
      422
    );
  }

  const isAlreadyAligned =
    profile.length === count &&
    Math.abs(profile[0].normDist) < 1e-9 &&
    Math.abs(profile[profile.length - 1].normDist - 1) < 1e-9 &&
    profile.every(
      (s) => Number.isFinite(s.eleMeters) && Number.isFinite(s.normDist)
    );

  if (isAlreadyAligned) {
    return profile;
  }

  const startDist = profile[0].distMeters;
  const endDist = profile[profile.length - 1].distMeters;
  const allDistFinite = profile.every((s) => Number.isFinite(s.distMeters));
  const hasPositiveDistanceSpan =
    Number.isFinite(startDist) &&
    Number.isFinite(endDist) &&
    endDist > startDist;

  if (allDistFinite && hasPositiveDistanceSpan) {
    return resampleProfile(
      profile.map((sample) => ({
        distMeters: sample.distMeters,
        eleMeters: sample.eleMeters,
      })),
      count
    );
  }

  const allNormFinite = profile.every((s) => Number.isFinite(s.normDist));
  const startNorm = profile[0].normDist;
  const endNorm = profile[profile.length - 1].normDist;
  if (
    allNormFinite &&
    Number.isFinite(startNorm) &&
    Number.isFinite(endNorm) &&
    endNorm > startNorm
  ) {
    return resampleProfile(
      profile.map((sample) => ({
        distMeters: sample.normDist,
        eleMeters: sample.eleMeters,
      })),
      count
    );
  }

  const samples = profile.map((sample, idx) => {
    let axis: number;
    if (Number.isFinite(sample.normDist)) {
      axis = sample.normDist;
    } else if (Number.isFinite(sample.distMeters) && hasPositiveDistanceSpan) {
      axis = (sample.distMeters - startDist) / (endDist - startDist);
    } else {
      axis = profile.length > 1 ? idx / (profile.length - 1) : 0;
    }
    return {
      distMeters: axis,
      eleMeters: sample.eleMeters,
    };
  });

  return resampleProfile(samples, count);
}

export function alignComparisonSeries(
  targetProfile: ElevationSample[],
  candidateProfile: ElevationSample[],
  targetDistMeters?: number,
  candidateDistMeters?: number
): ProfileComparisonPoint[] {
  const tProf = normalizeProfileToCount(targetProfile, PROFILE_SAMPLE_COUNT);
  const cProf = normalizeProfileToCount(candidateProfile, PROFILE_SAMPLE_COUNT);

  const rawTargetTotal = targetDistMeters ?? tProf[tProf.length - 1].distMeters;
  const rawCandidateTotal =
    candidateDistMeters ?? cProf[cProf.length - 1].distMeters;

  const tTotal =
    Number.isFinite(rawTargetTotal) && rawTargetTotal >= 0 ? rawTargetTotal : 0;
  const cTotal =
    Number.isFinite(rawCandidateTotal) && rawCandidateTotal >= 0
      ? rawCandidateTotal
      : 0;

  const targetE0 = tProf[0].eleMeters;
  const candE0 = cProf[0].eleMeters;

  const comparison: ProfileComparisonPoint[] = new Array(PROFILE_SAMPLE_COUNT);
  for (let i = 0; i < PROFILE_SAMPLE_COUNT; i++) {
    const normDist = i === PROFILE_SAMPLE_COUNT - 1 ? 1 : i / (PROFILE_SAMPLE_COUNT - 1);
    const normDistPercent =
      i === PROFILE_SAMPLE_COUNT - 1 ? 100 : normDist * 100;

    const targetEleMeters = tProf[i].eleMeters;
    const candidateEleMeters = cProf[i].eleMeters;

    comparison[i] = {
      normDistPercent,
      targetDistMeters: normDist * tTotal,
      candidateDistMeters: normDist * cTotal,
      targetEleMeters,
      candidateEleMeters,
      targetRelEleMeters: targetEleMeters - targetE0,
      candidateRelEleMeters: candidateEleMeters - candE0,
    };
  }

  return comparison;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function exportToGpx(route: RouteCandidate): string {
  const routeName = escapeXml(route.name?.trim() || "Generated Route");
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="find-my-route" xmlns="http://www.topografix.com/GPX/1/1">',
    "  <metadata>",
    `    <name>${routeName}</name>`,
    "  </metadata>",
    "  <trk>",
    `    <name>${routeName}</name>`,
    "    <trkseg>",
  ];

  for (const pt of route.coordinates) {
    if (!isValidLatLon(pt.lat, pt.lon)) {
      continue;
    }
    const lat = pt.lat.toFixed(6);
    const lon = pt.lon.toFixed(6);
    if (pt.ele !== undefined && Number.isFinite(pt.ele)) {
      lines.push(
        `      <trkpt lat="${lat}" lon="${lon}"><ele>${pt.ele.toFixed(2)}</ele></trkpt>`
      );
    } else {
      lines.push(`      <trkpt lat="${lat}" lon="${lon}" />`);
    }
  }

  lines.push("    </trkseg>");
  lines.push("  </trk>");
  lines.push("</gpx>");

  return lines.join("\n");
}

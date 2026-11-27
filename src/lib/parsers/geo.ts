import crypto from "node:crypto";
import {
  ElevationSample,
  EventImportError,
  GeoPoint,
  TargetEventProfile,
} from "../types";

const EARTH_RADIUS_METERS = 6_371_000;

export function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function extractXmlText(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (
    typeof val === "string" ||
    typeof val === "number" ||
    typeof val === "boolean"
  ) {
    const s = String(val).trim();
    return s === "" ? undefined : s;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      const text = extractXmlText(item);
      if (text !== undefined) return text;
    }
    return undefined;
  }
  if (typeof val === "object" && "#text" in (val as Record<string, unknown>)) {
    return extractXmlText((val as Record<string, unknown>)["#text"]);
  }
  return undefined;
}

export function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  if (lat1 === lat2 && lon1 === lon2) {
    return 0;
  }
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const rLat1 = lat1 * toRad;
  const rLat2 = lat2 * toRad;

  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLon = Math.sin(dLon / 2);
  const a =
    sinHalfLat * sinHalfLat +
    Math.cos(rLat1) * Math.cos(rLat2) * sinHalfLon * sinHalfLon;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_METERS * c;
}

export function isValidLatLon(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  );
}

export function interpolateMissingElevations(
  values: Array<number | undefined>
): { elevations: number[]; missingCount: number } {
  const validIndices: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v === "number" && Number.isFinite(v)) {
      validIndices.push(i);
    }
  }

  if (validIndices.length === 0) {
    throw new EventImportError(
      "NO_ELEVATION_DATA",
      "No elevation data found in the provided route points.",
      422,
      "Upload a file with elevation values or import an event webpage URL."
    );
  }

  const missingCount = values.length - validIndices.length;
  const elevations = new Array<number>(values.length);

  const firstIdx = validIndices[0];
  const firstVal = values[firstIdx] as number;
  for (let i = 0; i <= firstIdx; i++) {
    elevations[i] = firstVal;
  }

  for (let k = 0; k < validIndices.length - 1; k++) {
    const startIdx = validIndices[k];
    const endIdx = validIndices[k + 1];
    const startVal = values[startIdx] as number;
    const endVal = values[endIdx] as number;
    elevations[startIdx] = startVal;
    const span = endIdx - startIdx;
    for (let i = startIdx + 1; i < endIdx; i++) {
      const t = (i - startIdx) / span;
      elevations[i] = startVal + t * (endVal - startVal);
    }
  }

  const lastIdx = validIndices[validIndices.length - 1];
  const lastVal = values[lastIdx] as number;
  for (let i = lastIdx; i < values.length; i++) {
    elevations[i] = lastVal;
  }

  return { elevations, missingCount };
}

export function resampleProfile(
  samples: Array<{ distMeters: number; eleMeters: number }>,
  count = 100
): ElevationSample[] {
  if (samples.length === 0) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "Cannot resample an empty elevation profile.",
      422
    );
  }
  if (count <= 1) {
    return [
      {
        distMeters: 0,
        normDist: 0,
        eleMeters: samples[0].eleMeters,
      },
    ];
  }

  const startDist = samples[0].distMeters;
  const endDist = samples[samples.length - 1].distMeters;
  const totalDist = Math.max(0, endDist - startDist);

  if (samples.length === 1) {
    return Array.from({ length: count }, (_, i) => ({
      distMeters: 0,
      normDist: i / (count - 1),
      eleMeters: samples[0].eleMeters,
    }));
  }

  if (totalDist <= 0) {
    return Array.from({ length: count }, (_, i) => {
      const normDist = i / (count - 1);
      const pos = normDist * (samples.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(samples.length - 1, lo + 1);
      const t = pos - lo;
      const eleMeters =
        samples[lo].eleMeters +
        t * (samples[hi].eleMeters - samples[lo].eleMeters);
      return {
        distMeters: 0,
        normDist,
        eleMeters,
      };
    });
  }

  const resampled: ElevationSample[] = new Array(count);
  let j = 0;

  for (let i = 0; i < count; i++) {
    const normDist = i / (count - 1);
    const targetDist = normDist * totalDist;

    if (i === count - 1) {
      resampled[i] = {
        distMeters: totalDist,
        normDist: 1,
        eleMeters: samples[samples.length - 1].eleMeters,
      };
      continue;
    }

    while (
      j < samples.length - 2 &&
      samples[j + 1].distMeters - startDist < targetDist
    ) {
      j++;
    }

    const d0 = samples[j].distMeters - startDist;
    const d1 = samples[j + 1].distMeters - startDist;
    const span = d1 - d0;
    const t =
      span > 0 ? Math.max(0, Math.min(1, (targetDist - d0) / span)) : 0;
    const eleMeters =
      samples[j].eleMeters +
      t * (samples[j + 1].eleMeters - samples[j].eleMeters);

    resampled[i] = {
      distMeters: targetDist,
      normDist,
      eleMeters,
    };
  }

  return resampled;
}

export function computeElevationMetrics(
  samples: Array<{ distMeters: number; eleMeters: number }>,
  deadbandMeters?: number
): {
  elevationGainMeters: number;
  elevationLossMeters: number;
  netElevationMeters: number;
  minElevationMeters: number;
  maxElevationMeters: number;
} {
  if (samples.length === 0) {
    return {
      elevationGainMeters: 0,
      elevationLossMeters: 0,
      netElevationMeters: 0,
      minElevationMeters: 0,
      maxElevationMeters: 0,
    };
  }

  let minElevationMeters = samples[0].eleMeters;
  let maxElevationMeters = samples[0].eleMeters;
  for (let i = 1; i < samples.length; i++) {
    const e = samples[i].eleMeters;
    if (e < minElevationMeters) minElevationMeters = e;
    if (e > maxElevationMeters) maxElevationMeters = e;
  }

  const netElevationMeters =
    samples[samples.length - 1].eleMeters - samples[0].eleMeters;

  let threshold: number;
  if (deadbandMeters !== undefined && Number.isFinite(deadbandMeters)) {
    threshold = deadbandMeters;
  } else {
    const positiveSteps: number[] = [];
    for (let i = 1; i < samples.length; i++) {
      const step = samples[i].distMeters - samples[i - 1].distMeters;
      if (step > 0) {
        positiveSteps.push(step);
      }
    }
    positiveSteps.sort((a, b) => a - b);
    const medianStep =
      positiveSteps.length > 0
        ? positiveSteps[Math.floor(positiveSteps.length / 2)]
        : 0;
    threshold = samples.length > 50 && medianStep < 25 ? 2.5 : 0;
  }

  let elevationGainMeters = 0;
  let elevationLossMeters = 0;

  if (threshold <= 0) {
    for (let i = 1; i < samples.length; i++) {
      const delta = samples[i].eleMeters - samples[i - 1].eleMeters;
      if (delta > 0) {
        elevationGainMeters += delta;
      } else if (delta < 0) {
        elevationLossMeters += -delta;
      }
    }
  } else {
    let anchor = samples[0].eleMeters;
    let extreme = anchor;
    let trend: -1 | 0 | 1 = 0;

    for (let i = 1; i < samples.length; i++) {
      const e = samples[i].eleMeters;
      if (trend === 0) {
        if (e - anchor >= threshold) {
          trend = 1;
          extreme = e;
        } else if (anchor - e >= threshold) {
          trend = -1;
          extreme = e;
        }
      } else if (trend === 1) {
        if (e > extreme) {
          extreme = e;
        } else if (extreme - e >= threshold) {
          elevationGainMeters += extreme - anchor;
          anchor = extreme;
          extreme = e;
          trend = -1;
        }
      } else {
        if (e < extreme) {
          extreme = e;
        } else if (e - extreme >= threshold) {
          elevationLossMeters += anchor - extreme;
          anchor = extreme;
          extreme = e;
          trend = 1;
        }
      }
    }

    if (trend === 1) {
      elevationGainMeters += extreme - anchor;
    } else if (trend === -1) {
      elevationLossMeters += anchor - extreme;
    }
  }

  return {
    elevationGainMeters,
    elevationLossMeters,
    netElevationMeters,
    minElevationMeters,
    maxElevationMeters,
  };
}

export function buildTargetEventProfile(params: {
  name: string;
  sourceType: TargetEventProfile["sourceType"];
  sourceUrl?: string;
  isEstimated: boolean;
  samples: Array<{ distMeters: number; eleMeters: number }>;
  rawPoints?: GeoPoint[];
  warnings?: string[];
  deadbandMeters?: number;
}): TargetEventProfile {
  const {
    name,
    sourceType,
    sourceUrl,
    isEstimated,
    samples,
    rawPoints,
    warnings,
    deadbandMeters,
  } = params;

  if (samples.length === 0) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "No route samples available to build profile.",
      422
    );
  }

  const startDist = samples[0].distMeters;
  const endDist = samples[samples.length - 1].distMeters;
  const distanceMeters = Math.max(0, endDist - startDist);
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    throw new EventImportError(
      "NO_TRACK_POINTS",
      "Route must have a positive total distance greater than 0 meters.",
      422,
      "Ensure the route contains distinct coordinates or increasing distance values."
    );
  }
  const metrics = computeElevationMetrics(samples, deadbandMeters);
  const profile = resampleProfile(samples, 100);

  return {
    id: crypto.randomUUID(),
    name,
    sourceType,
    ...(sourceUrl ? { sourceUrl } : {}),
    isEstimated,
    distanceMeters,
    elevationGainMeters: metrics.elevationGainMeters,
    elevationLossMeters: metrics.elevationLossMeters,
    netElevationMeters: metrics.netElevationMeters,
    minElevationMeters: metrics.minElevationMeters,
    maxElevationMeters: metrics.maxElevationMeters,
    profile,
    ...(rawPoints && rawPoints.length > 0 ? { rawPoints } : {}),
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
  };
}

import type { GeoPoint, RouteCandidate } from "@/lib/types";

export type LatLngTuple = [number, number];

const EARTH_RADIUS_METERS = 6_371_000;

export function isValidCoordinate(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function haversineDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

export function computeRouteBounds(
  start: { lat: number; lon: number } | null | undefined,
  routes: ReadonlyArray<Pick<RouteCandidate, "coordinates">>
): [LatLngTuple, LatLngTuple] | null {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let count = 0;

  const includePoint = (lat: number, lon: number) => {
    if (!isValidCoordinate(lat, lon)) {
      return;
    }
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    count++;
  };

  if (start) {
    includePoint(start.lat, start.lon);
  }

  for (const route of routes) {
    for (const pt of route.coordinates) {
      includePoint(pt.lat, pt.lon);
    }
  }

  if (count === 0) {
    return null;
  }

  return [
    [minLat, minLon],
    [maxLat, maxLon],
  ];
}

export function interpolateCoordAtNormDist(
  coordinates: ReadonlyArray<GeoPoint>,
  normDistPercent: number
): GeoPoint | null {
  const valid = coordinates.filter((pt) => isValidCoordinate(pt.lat, pt.lon));
  if (valid.length === 0) {
    return null;
  }
  if (valid.length === 1) {
    return { ...valid[0] };
  }

  const clampedPercent = Number.isFinite(normDistPercent)
    ? Math.max(0, Math.min(100, normDistPercent))
    : 0;
  const fraction = clampedPercent / 100;

  // Compute cumulative distances along the coordinate polyline
  const cumulative: number[] = new Array(valid.length);
  cumulative[0] = 0;
  for (let i = 1; i < valid.length; i++) {
    const seg = haversineDistanceMeters(
      valid[i - 1].lat,
      valid[i - 1].lon,
      valid[i].lat,
      valid[i].lon
    );
    cumulative[i] = cumulative[i - 1] + seg;
  }

  const totalDist = cumulative[valid.length - 1];
  if (totalDist <= 0) {
    const exactIdx = fraction * (valid.length - 1);
    const low = Math.floor(exactIdx);
    const high = Math.min(valid.length - 1, low + 1);
    const t = exactIdx - low;
    const p0 = valid[low];
    const p1 = valid[high];
    return {
      lat: p0.lat + (p1.lat - p0.lat) * t,
      lon: p0.lon + (p1.lon - p0.lon) * t,
      ele:
        p0.ele !== undefined &&
        p1.ele !== undefined &&
        Number.isFinite(p0.ele) &&
        Number.isFinite(p1.ele)
          ? p0.ele + (p1.ele - p0.ele) * t
          : p0.ele ?? p1.ele,
      distMeters: 0,
    };
  }

  const targetDist = fraction * totalDist;
  if (targetDist <= 0) {
    return { ...valid[0], distMeters: 0 };
  }
  if (targetDist >= totalDist) {
    return { ...valid[valid.length - 1], distMeters: totalDist };
  }

  for (let i = 0; i < valid.length - 1; i++) {
    const d0 = cumulative[i];
    const d1 = cumulative[i + 1];
    if (targetDist >= d0 && targetDist <= d1) {
      const span = d1 - d0;
      const t = span > 0 ? (targetDist - d0) / span : 0;
      const p0 = valid[i];
      const p1 = valid[i + 1];
      const ele =
        p0.ele !== undefined &&
        p1.ele !== undefined &&
        Number.isFinite(p0.ele) &&
        Number.isFinite(p1.ele)
          ? p0.ele + (p1.ele - p0.ele) * t
          : p0.ele ?? p1.ele;
      return {
        lat: p0.lat + (p1.lat - p0.lat) * t,
        lon: p0.lon + (p1.lon - p0.lon) * t,
        ele,
        distMeters: targetDist,
      };
    }
  }

  return { ...valid[valid.length - 1], distMeters: totalDist };
}

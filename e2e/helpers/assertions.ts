import { expect } from '@playwright/test';
import type { ApiErrorBody, GeoPoint, RouteCandidate, TargetEventProfile } from './api-client';

const EARTH_RADIUS_M = 6_371_000;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineMeters(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number }
): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function cumulativeHaversineMeters(points: Array<{ lat: number; lon: number }>): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineMeters(points[i - 1], points[i]);
  }
  return total;
}

export function assertValidCoordinate(pt: GeoPoint): void {
  expect(Number.isFinite(pt.lat), `lat must be finite: ${pt.lat}`).toBe(true);
  expect(Number.isFinite(pt.lon), `lon must be finite: ${pt.lon}`).toBe(true);
  expect(pt.lat).toBeGreaterThanOrEqual(-90);
  expect(pt.lat).toBeLessThanOrEqual(90);
  expect(pt.lon).toBeGreaterThanOrEqual(-180);
  expect(pt.lon).toBeLessThanOrEqual(180);
  expect(pt.lat === 0 && pt.lon === 0, 'Coordinate must not be null island (0, 0)').toBe(false);
}

export function assertValidTargetProfile(
  event: TargetEventProfile,
  opts?: {
    expectedSourceType?: TargetEventProfile['sourceType'];
    allowZeroGain?: boolean;
  }
): void {
  expect(typeof event.id).toBe('string');
  expect(event.id.length).toBeGreaterThan(0);
  expect(typeof event.name).toBe('string');
  expect(event.name.length).toBeGreaterThan(0);
  expect(typeof event.isEstimated).toBe('boolean');

  if (opts?.expectedSourceType) {
    expect(event.sourceType).toBe(opts.expectedSourceType);
  }

  expect(Number.isFinite(event.distanceMeters)).toBe(true);
  expect(event.distanceMeters).toBeGreaterThan(0);
  expect(Number.isFinite(event.elevationGainMeters)).toBe(true);
  expect(event.elevationGainMeters).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(event.elevationLossMeters)).toBe(true);
  expect(event.elevationLossMeters).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(event.netElevationMeters)).toBe(true);
  expect(Number.isFinite(event.minElevationMeters)).toBe(true);
  expect(Number.isFinite(event.maxElevationMeters)).toBe(true);
  expect(event.maxElevationMeters).toBeGreaterThanOrEqual(event.minElevationMeters);

  expect(Array.isArray(event.profile)).toBe(true);
  expect(event.profile.length).toBe(100);
  expect(event.profile[0].normDist).toBeCloseTo(0, 5);
  expect(event.profile[99].normDist).toBeCloseTo(1, 5);
  expect(event.profile[0].distMeters).toBeCloseTo(0, 2);
  expect(
    Math.abs(event.profile[99].distMeters - event.distanceMeters) / event.distanceMeters
  ).toBeLessThan(0.02);

  for (let i = 0; i < event.profile.length; i++) {
    const sample = event.profile[i];
    expect(Number.isFinite(sample.distMeters)).toBe(true);
    expect(Number.isFinite(sample.normDist)).toBe(true);
    expect(Number.isFinite(sample.eleMeters)).toBe(true);
    expect(sample.normDist).toBeGreaterThanOrEqual(0);
    expect(sample.normDist).toBeLessThanOrEqual(1 + 1e-6);
    expect(sample.eleMeters).toBeGreaterThanOrEqual(event.minElevationMeters - 1);
    expect(sample.eleMeters).toBeLessThanOrEqual(event.maxElevationMeters + 1);
    if (i > 0) {
      expect(sample.normDist).toBeGreaterThan(event.profile[i - 1].normDist);
      expect(sample.distMeters).toBeGreaterThan(event.profile[i - 1].distMeters);
    }
  }

  if (opts?.allowZeroGain === false) {
    expect(event.elevationGainMeters).toBeGreaterThan(0);
  }
}

export function assertValidRouteCandidate(
  route: RouteCandidate,
  targetDistanceMeters: number,
  opts?: {
    allowRelaxedDistance?: boolean;
    minCoordinates?: number;
  }
): void {
  expect(typeof route.id).toBe('string');
  expect(route.id.length).toBeGreaterThan(0);
  expect(typeof route.name).toBe('string');
  expect(route.name.length).toBeGreaterThan(0);
  expect(['loop', 'out-and-back', 'directional']).toContain(route.strategy);
  expect(['valhalla', 'brouter', 'fossgis-osrm']).toContain(route.routingProvider);
  expect(['valhalla-height', 'brouter', 'open-meteo', 'aws-terrarium', 'opentopodata']).toContain(route.elevationProvider);

  expect(Number.isFinite(route.distanceMeters)).toBe(true);
  expect(route.distanceMeters).toBeGreaterThan(0);

  if (!opts?.allowRelaxedDistance) {
    expect(route.distanceMeters).toBeGreaterThanOrEqual(0.85 * targetDistanceMeters);
    expect(route.distanceMeters).toBeLessThanOrEqual(1.15 * targetDistanceMeters);
    expect(Math.abs(route.similarity.distanceDiffPercent)).toBeLessThanOrEqual(15.05);
  }

  // Pedestrian pace check: 0.8 .. 4.5 m/s (NOT car speed > 8 m/s)
  expect(Number.isFinite(route.durationSeconds)).toBe(true);
  expect(route.durationSeconds).toBeGreaterThan(0);
  const speedMps = route.distanceMeters / route.durationSeconds;
  expect(speedMps, `Speed ${speedMps.toFixed(2)} m/s outside pedestrian range`).toBeGreaterThanOrEqual(0.8);
  expect(speedMps, `Speed ${speedMps.toFixed(2)} m/s outside pedestrian range`).toBeLessThanOrEqual(4.5);

  expect(Number.isFinite(route.elevationGainMeters)).toBe(true);
  expect(route.elevationGainMeters).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(route.elevationLossMeters)).toBe(true);
  expect(route.elevationLossMeters).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(route.netElevationMeters)).toBe(true);

  // Coordinates & Haversine consistency
  const minCoords = opts?.minCoordinates ?? 20;
  expect(Array.isArray(route.coordinates)).toBe(true);
  expect(route.coordinates.length).toBeGreaterThanOrEqual(minCoords);
  for (const pt of route.coordinates) {
    assertValidCoordinate(pt);
    expect(typeof pt.ele).toBe('number');
    expect(Number.isFinite(pt.ele)).toBe(true);
  }

  const geomDist = cumulativeHaversineMeters(route.coordinates);
  const geomRatio = Math.abs(geomDist - route.distanceMeters) / route.distanceMeters;
  expect(
    geomRatio,
    `Geometry Haversine ${geomDist.toFixed(1)}m diverges from reported ${route.distanceMeters.toFixed(1)}m`
  ).toBeLessThanOrEqual(0.1);

  // Resampled 100-point profile
  expect(Array.isArray(route.profile)).toBe(true);
  expect(route.profile.length).toBe(100);
  expect(route.profile[0].normDist).toBeCloseTo(0, 5);
  expect(route.profile[99].normDist).toBeCloseTo(1, 5);
  expect(route.profile[0].distMeters).toBeCloseTo(0, 2);
  expect(route.profile[99].distMeters).toBeGreaterThan(route.profile[0].distMeters);
  for (let i = 0; i < route.profile.length; i++) {
    expect(Number.isFinite(route.profile[i].distMeters)).toBe(true);
    expect(Number.isFinite(route.profile[i].normDist)).toBe(true);
    expect(Number.isFinite(route.profile[i].eleMeters)).toBe(true);
    expect(route.profile[i].distMeters).toBeGreaterThanOrEqual(0);
    if (i > 0) {
      expect(route.profile[i].distMeters).toBeGreaterThanOrEqual(route.profile[i - 1].distMeters);
      expect(route.profile[i].normDist).toBeGreaterThanOrEqual(route.profile[i - 1].normDist);
    }
  }

  // Comparison series aligned 0..100
  expect(Array.isArray(route.comparisonSeries)).toBe(true);
  expect(route.comparisonSeries.length).toBe(100);
  expect(route.comparisonSeries[0].normDistPercent).toBeCloseTo(0, 3);
  expect(route.comparisonSeries[99].normDistPercent).toBeCloseTo(100, 3);

  const t0Ele = route.comparisonSeries[0].targetEleMeters;
  const c0Ele = route.comparisonSeries[0].candidateEleMeters;
  for (const cp of route.comparisonSeries) {
    expect(Number.isFinite(cp.normDistPercent)).toBe(true);
    expect(Number.isFinite(cp.targetDistMeters)).toBe(true);
    expect(Number.isFinite(cp.candidateDistMeters)).toBe(true);
    expect(Number.isFinite(cp.targetEleMeters)).toBe(true);
    expect(Number.isFinite(cp.candidateEleMeters)).toBe(true);
    expect(Number.isFinite(cp.targetRelEleMeters)).toBe(true);
    expect(Number.isFinite(cp.candidateRelEleMeters)).toBe(true);
    expect(Math.abs(cp.targetRelEleMeters - (cp.targetEleMeters - t0Ele))).toBeLessThan(0.5);
    expect(Math.abs(cp.candidateRelEleMeters - (cp.candidateEleMeters - c0Ele))).toBeLessThan(0.5);
  }

  // Similarity breakdown
  const s = route.similarity;
  for (const score of [
    s.overallScore,
    s.distanceScore,
    s.elevationGainScore,
    s.elevationLossScore,
    s.shapeScore,
  ]) {
    expect(Number.isFinite(score)).toBe(true);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(100);
  }
  expect(Number.isFinite(s.rmseMeters)).toBe(true);
  expect(s.rmseMeters).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(s.correlation)).toBe(true);
  expect(s.correlation).toBeGreaterThanOrEqual(-1.0001);
  expect(s.correlation).toBeLessThanOrEqual(1.0001);

  if (targetDistanceMeters > 0) {
    const expectedDiffPercent =
      ((route.distanceMeters - targetDistanceMeters) / targetDistanceMeters) * 100;
    expect(
      Math.abs(s.distanceDiffPercent - expectedDiffPercent),
      `distanceDiffPercent ${s.distanceDiffPercent} diverges from expected ${expectedDiffPercent.toFixed(2)}`
    ).toBeLessThanOrEqual(1.0);
  }
}

export function assertValidGpxXml(xml: string, minTrackpoints = 20): void {
  expect(xml).toContain('<gpx');
  expect(xml).toContain('</gpx>');
  expect(xml).toContain('<trk');
  expect(xml).toContain('<trkseg');
  const trkptMatches = [...xml.matchAll(/<trkpt\b([^>]*)>/g)];
  expect(trkptMatches.length).toBeGreaterThanOrEqual(minTrackpoints);
  for (const m of trkptMatches) {
    const attrs = m[1];
    const latMatch = attrs.match(/\blat=["']([^"']+)["']/);
    const lonMatch = attrs.match(/\blon=["']([^"']+)["']/);
    expect(latMatch, `Missing lat attribute on <trkpt${attrs}>`).toBeTruthy();
    expect(lonMatch, `Missing lon attribute on <trkpt${attrs}>`).toBeTruthy();
    const rawLat = latMatch![1].trim();
    const rawLon = lonMatch![1].trim();
    expect(rawLat.length).toBeGreaterThan(0);
    expect(rawLon.length).toBeGreaterThan(0);
    const lat = Number(rawLat);
    const lon = Number(rawLon);
    expect(Number.isFinite(lat)).toBe(true);
    expect(Number.isFinite(lon)).toBe(true);
    expect(lat).toBeGreaterThanOrEqual(-90);
    expect(lat).toBeLessThanOrEqual(90);
    expect(lon).toBeGreaterThanOrEqual(-180);
    expect(lon).toBeLessThanOrEqual(180);
  }
  const eleMatches = [...xml.matchAll(/<ele>([^<]*)<\/ele>/g)];
  expect(eleMatches.length).toBeGreaterThanOrEqual(minTrackpoints);
  for (const m of eleMatches) {
    const rawEle = m[1].trim();
    expect(rawEle.length, 'Empty or whitespace-only <ele> tag').toBeGreaterThan(0);
    expect(Number.isFinite(Number(rawEle))).toBe(true);
  }
}

export function assertValidErrorBody(body: unknown): asserts body is ApiErrorBody {
  expect(body).toBeTruthy();
  expect(typeof body).toBe('object');
  const err = (body as ApiErrorBody).error;
  expect(err).toBeTruthy();
  expect(typeof err.code).toBe('string');
  expect(err.code.length).toBeGreaterThan(0);
  expect(typeof err.message).toBe('string');
  expect(err.message.length).toBeGreaterThan(0);
}

import type { LocationResult, RouteCandidate } from "@/lib/types";

export type DisplayUnitSystem = "km" | "mi";

export const METERS_PER_MILE = 1609.344;
export const METERS_PER_FOOT = 0.3048;

export function distanceToUnit(meters: number, unit: DisplayUnitSystem): number {
  if (!Number.isFinite(meters)) {
    return 0;
  }
  return unit === "km" ? meters / 1000 : meters / METERS_PER_MILE;
}

export function elevationToUnit(meters: number, unit: DisplayUnitSystem): number {
  if (!Number.isFinite(meters)) {
    return 0;
  }
  return unit === "km" ? meters : meters / METERS_PER_FOOT;
}

export function formatDistance(meters: number, unit: DisplayUnitSystem): string {
  const value = distanceToUnit(meters, unit);
  return `${value.toFixed(2)} ${unit}`;
}

export function formatElevation(meters: number, unit: DisplayUnitSystem): string {
  const rounded = Math.round(elevationToUnit(meters, unit));
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  return `${normalized} ${unit === "km" ? "m" : "ft"}`;
}

export function formatSignedElevation(
  meters: number,
  unit: DisplayUnitSystem
): string {
  const rounded = Math.round(elevationToUnit(meters, unit));
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  const suffix = unit === "km" ? "m" : "ft";
  if (normalized > 0) {
    return `+${normalized} ${suffix}`;
  }
  return `${normalized} ${suffix}`;
}

export function formatSignedPercent(percent: number): string {
  if (!Number.isFinite(percent)) {
    return "0.0%";
  }
  const normalized = Math.abs(percent) < 0.05 ? 0 : percent;
  return `${normalized >= 0 ? "+" : ""}${normalized.toFixed(1)}%`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "0m";
  }
  const totalMinutes = Math.round(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m`;
}

export function sanitizeFilename(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 80)
    .replace(/-+$/g, "");

  const base = cleaned.length > 0 ? cleaned : "route";
  return `${base}.gpx`;
}

export function isSafeHttpUrl(url?: string): boolean {
  if (!url || !url.trim()) {
    return false;
  }
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function formatRouteName(
  route: Pick<RouteCandidate, "name" | "distanceMeters">,
  unit: DisplayUnitSystem
): string {
  if (unit === "km") {
    return route.name;
  }
  const milesLabel = `${distanceToUnit(route.distanceMeters, "mi").toFixed(1)} mi`;
  if (/(^|\s)\d+(?:\.\d+)?\s*km(?=\s|$)/i.test(route.name)) {
    return route.name.replace(
      /(^|\s)\d+(?:\.\d+)?\s*km(?=\s|$)/gi,
      `$1${milesLabel}`
    );
  }
  return route.name;
}

export function formatStrategyLabel(
  strategy: RouteCandidate["strategy"]
): string {
  switch (strategy) {
    case "loop":
      return "Loop";
    case "out-and-back":
      return "Out & Back";
    case "directional":
      return "Directional";
  }
}

export function formatLocationProvider(
  provider: LocationResult["provider"]
): string {
  switch (provider) {
    case "coordinates":
      return "Direct Coordinates";
    case "photon":
      return "Photon";
    case "nominatim":
      return "Nominatim";
  }
}

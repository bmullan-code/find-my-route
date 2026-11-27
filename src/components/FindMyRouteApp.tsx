"use client";

import dynamic from "next/dynamic";
import React, { useMemo, useRef, useState } from "react";
import { exportToGpx } from "@/lib/matching/profile";
import type {
  ApiError,
  GenerateRoutesRequest,
  GenerateRoutesResponse,
  GeocodeResponse,
  LocationResult,
  RouteCandidate,
  TargetEventProfile,
} from "@/lib/types";
import ElevationComparisonChart from "./ElevationComparisonChart";
import EventInputPanel from "./EventInputPanel";
import { type DisplayUnitSystem, sanitizeFilename } from "./formatUtils";
import LocationInputPanel from "./LocationInputPanel";
import RouteResultsList from "./RouteResultsList";

const RouteMap = dynamic(() => import("./RouteMap"), {
  ssr: false,
  loading: () => (
    <div
      aria-label="Loading interactive route map"
      className="flex h-[420px] w-full animate-pulse items-center justify-center rounded-xl border border-slate-200 bg-slate-100 text-sm text-slate-500"
    >
      Loading interactive map...
    </div>
  ),
});

type RouteTypePreference = "any" | "loop" | "out-and-back";

function parseApiError(payload: unknown, fallbackMessage: string): ApiError {
  if (
    payload &&
    typeof payload === "object" &&
    "error" in payload &&
    payload.error &&
    typeof payload.error === "object"
  ) {
    const err = payload.error as Record<string, unknown>;
    return {
      code: typeof err.code === "string" ? err.code : "API_ERROR",
      message:
        typeof err.message === "string" ? err.message : fallbackMessage,
      fallbackHint:
        typeof err.fallbackHint === "string" ? err.fallbackHint : undefined,
    };
  }
  return {
    code: "API_ERROR",
    message: fallbackMessage,
  };
}

export interface RequestEpochRef {
  current: number;
}

export function bumpRequestEpoch(ref: RequestEpochRef): number {
  ref.current += 1;
  return ref.current;
}

export function isCurrentRequestEpoch(
  ref: RequestEpochRef,
  requestId: number
): boolean {
  return ref.current === requestId;
}

export interface ClearedGenerationState {
  generationResult: GenerateRoutesResponse | null;
  generationError: ApiError | null;
  selectedRouteId: string | null;
  hoveredNormDist: number | null;
}

export function createClearedGenerationState(): ClearedGenerationState {
  return {
    generationResult: null,
    generationError: null,
    selectedRouteId: null,
    hoveredNormDist: null,
  };
}

export interface FindMyRouteAppProps {
  initialResolvedLocation?: LocationResult | null;
  initialTargetEvent?: TargetEventProfile | null;
  initialGenerationResult?: GenerateRoutesResponse | null;
}

export default function FindMyRouteApp({
  initialResolvedLocation = null,
  initialTargetEvent = null,
  initialGenerationResult = null,
}: FindMyRouteAppProps) {
  const [targetEvent, setTargetEvent] = useState<TargetEventProfile | null>(
    initialTargetEvent
  );
  const [locationQuery, setLocationQuery] = useState("");
  const [resolvedLocation, setResolvedLocation] =
    useState<LocationResult | null>(initialResolvedLocation);
  const [geocodeCandidates, setGeocodeCandidates] = useState<LocationResult[]>(
    []
  );
  const [isGeocoding, setIsGeocoding] = useState(false);
  const [locationError, setLocationError] = useState<ApiError | null>(null);

  const [routeType, setRouteType] = useState<RouteTypePreference>("any");
  const [unit, setUnit] = useState<DisplayUnitSystem>("km");

  const [isImportingEvent, setIsImportingEvent] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [generationError, setGenerationError] = useState<ApiError | null>(null);
  const [generationResult, setGenerationResult] =
    useState<GenerateRoutesResponse | null>(initialGenerationResult);
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(
    initialGenerationResult?.routes[0]?.id ?? null
  );
  const [hoveredNormDist, setHoveredNormDist] = useState<number | null>(null);
  const geocodeRequestIdRef = useRef(0);
  const generationRequestIdRef = useRef(0);

  function resetGenerationState(): void {
    const cleared = createClearedGenerationState();
    setGenerationResult(cleared.generationResult);
    setGenerationError(cleared.generationError);
    setSelectedRouteId(cleared.selectedRouteId);
    setHoveredNormDist(cleared.hoveredNormDist);
  }

  const selectedRoute = useMemo(() => {
    if (!generationResult || !selectedRouteId) {
      return null;
    }
    return (
      generationResult.routes.find((route) => route.id === selectedRouteId) ??
      null
    );
  }, [generationResult, selectedRouteId]);

  function handleQueryTextChange(text: string): void {
    bumpRequestEpoch(geocodeRequestIdRef);
    bumpRequestEpoch(generationRequestIdRef);
    setIsGeocoding(false);
    setIsGenerating(false);
    setLocationQuery(text);
    setLocationError(null);
    if (resolvedLocation !== null || geocodeCandidates.length > 0) {
      setResolvedLocation(null);
      setGeocodeCandidates([]);
    }
    resetGenerationState();
  }

  function handleUseBrowserLocation(location: LocationResult): void {
    bumpRequestEpoch(geocodeRequestIdRef);
    bumpRequestEpoch(generationRequestIdRef);
    setIsGeocoding(false);
    setIsGenerating(false);
    setResolvedLocation(location);
    setGeocodeCandidates([]);
    setLocationQuery(`${location.lat.toFixed(5)}, ${location.lon.toFixed(5)}`);
    setLocationError(null);
    resetGenerationState();
  }

  function handleSelectCandidate(location: LocationResult): void {
    bumpRequestEpoch(generationRequestIdRef);
    setIsGenerating(false);
    setResolvedLocation(location);
    setLocationError(null);
    resetGenerationState();
  }

  async function handleGeocodeQuery(
    query: string
  ): Promise<LocationResult | null> {
    const trimmed = query.trim();
    if (!trimmed) {
      setLocationError({
        code: "INVALID_INPUT",
        message: "Please enter a city, address, or latitude, longitude.",
      });
      return null;
    }

    const reqId = bumpRequestEpoch(geocodeRequestIdRef);
    bumpRequestEpoch(generationRequestIdRef);
    setIsGenerating(false);
    resetGenerationState();
    setLocationError(null);
    setIsGeocoding(true);

    try {
      const response = await fetch(
        `/api/geocode?q=${encodeURIComponent(trimmed)}`
      );
      const data: unknown = await response.json().catch(() => null);
      if (!isCurrentRequestEpoch(geocodeRequestIdRef, reqId)) {
        return null;
      }
      if (!response.ok) {
        setResolvedLocation(null);
        setGeocodeCandidates([]);
        setLocationError(
          parseApiError(
            data,
            `Failed to resolve location (HTTP ${response.status}).`
          )
        );
        return null;
      }

      const results = (data as GeocodeResponse | null)?.results ?? [];
      if (results.length === 0) {
        setResolvedLocation(null);
        setGeocodeCandidates([]);
        setLocationError({
          code: "LOCATION_NOT_FOUND",
          message: "No matching locations were found.",
          fallbackHint:
            "Try a nearby city, full street address, or latitude, longitude coordinates.",
        });
        return null;
      }

      setGeocodeCandidates(results);
      setResolvedLocation(results[0]);
      return results[0];
    } catch {
      if (!isCurrentRequestEpoch(geocodeRequestIdRef, reqId)) {
        return null;
      }
      setResolvedLocation(null);
      setGeocodeCandidates([]);
      setLocationError({
        code: "NETWORK_ERROR",
        message: "Network error while looking up starting location.",
      });
      return null;
    } finally {
      if (isCurrentRequestEpoch(geocodeRequestIdRef, reqId)) {
        setIsGeocoding(false);
      }
    }
  }

  async function handleFindRoutes(): Promise<void> {
    setGenerationError(null);

    if (!targetEvent) {
      setGenerationError({
        code: "MISSING_EVENT",
        message: "Please upload, paste, or import a target event first.",
      });
      return;
    }

    let startLocation = resolvedLocation;
    if (!startLocation) {
      if (locationQuery.trim()) {
        startLocation = await handleGeocodeQuery(locationQuery);
        if (!startLocation) {
          return;
        }
      } else {
        setGenerationError({
          code: "MISSING_LOCATION",
          message:
            "Please set a starting location via GPS or manual search first.",
        });
        return;
      }
    }

    const reqId = bumpRequestEpoch(generationRequestIdRef);
    setIsGenerating(true);

    try {
      const payload: GenerateRoutesRequest = {
        start: {
          lat: startLocation.lat,
          lon: startLocation.lon,
          displayName: startLocation.displayName,
        },
        targetEvent,
        preferences: {
          routeType,
          maxResults: 5,
        },
      };

      const response = await fetch("/api/generate-routes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data: unknown = await response.json().catch(() => null);
      if (!isCurrentRequestEpoch(generationRequestIdRef, reqId)) {
        return;
      }
      if (!response.ok) {
        resetGenerationState();
        setGenerationError(
          parseApiError(
            data,
            `Failed to generate matching routes (HTTP ${response.status}).`
          )
        );
        return;
      }

      const generated = data as GenerateRoutesResponse;
      setGenerationResult(generated);
      setSelectedRouteId(generated.routes[0]?.id ?? null);
      setHoveredNormDist(null);
    } catch {
      if (!isCurrentRequestEpoch(generationRequestIdRef, reqId)) {
        return;
      }
      resetGenerationState();
      setGenerationError({
        code: "NETWORK_ERROR",
        message: "Network error while generating nearby routes.",
      });
    } finally {
      if (isCurrentRequestEpoch(generationRequestIdRef, reqId)) {
        setIsGenerating(false);
      }
    }
  }

  function handleDownloadGpx(route: RouteCandidate): void {
    const gpxXml = exportToGpx(route);
    const blob = new Blob([gpxXml], {
      type: "application/gpx+xml;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = sanitizeFilename(route.name);
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6 lg:px-8">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-slate-900">
            Find My Route
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Import a target race or course profile, pick your starting point,
            and discover nearby running routes that match its distance and
            elevation.
          </p>
        </div>

        <div
          role="group"
          aria-label="Global display units"
          className="inline-flex rounded-lg border border-slate-200 bg-white p-1 text-xs shadow-xs"
        >
          <button
            type="button"
            aria-pressed={unit === "km"}
            onClick={() => setUnit("km")}
            className={`rounded-md px-3 py-1 font-semibold transition ${
              unit === "km"
                ? "bg-slate-900 text-white"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Metric (km / m)
          </button>
          <button
            type="button"
            aria-pressed={unit === "mi"}
            onClick={() => setUnit("mi")}
            className={`rounded-md px-3 py-1 font-semibold transition ${
              unit === "mi"
                ? "bg-slate-900 text-white"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Imperial (mi / ft)
          </button>
        </div>
      </header>

      {/* Step 1 & Step 2 Inputs */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <EventInputPanel
          targetEvent={targetEvent}
          unit={unit}
          onLoadingChange={setIsImportingEvent}
          onEventImported={(event) => {
            bumpRequestEpoch(generationRequestIdRef);
            setIsGenerating(false);
            setTargetEvent(event);
            resetGenerationState();
          }}
          onClearEvent={() => {
            bumpRequestEpoch(generationRequestIdRef);
            setIsGenerating(false);
            setTargetEvent(null);
            resetGenerationState();
          }}
        />

        <div className="flex flex-col justify-between gap-6">
          <LocationInputPanel
            queryText={locationQuery}
            onQueryTextChange={handleQueryTextChange}
            resolvedLocation={resolvedLocation}
            candidates={geocodeCandidates}
            isResolving={isGeocoding}
            error={locationError}
            onGeocodeQuery={handleGeocodeQuery}
            onSelectCandidate={handleSelectCandidate}
            onUseBrowserLocation={handleUseBrowserLocation}
            onLocationError={setLocationError}
          />

          {/* Step 3: Route Preferences & Generate Action */}
          <section
            aria-labelledby="generate-routes-heading"
            className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
          >
            <h2
              id="generate-routes-heading"
              className="text-lg font-semibold text-slate-900"
            >
              3. Generate Matching Routes
            </h2>
            <p className="mt-0.5 text-sm text-slate-600">
              Choose your preferred route shape and generate nearby candidates
              matching your target event.
            </p>

            <div className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
              <div className="sm:w-56">
                <label
                  htmlFor="route-type-select"
                  className="block text-sm font-medium text-slate-700"
                >
                  Route Type
                </label>
                <select
                  id="route-type-select"
                  value={routeType}
                  onChange={(e) =>
                    setRouteType(e.target.value as RouteTypePreference)
                  }
                  disabled={isGenerating}
                  className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                >
                  <option value="any">Any</option>
                  <option value="loop">Loop</option>
                  <option value="out-and-back">Out-and-Back</option>
                </select>
              </div>

              <button
                type="button"
                disabled={isGenerating || isGeocoding || isImportingEvent}
                onClick={handleFindRoutes}
                className="inline-flex items-center justify-center rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isGenerating
                  ? "Generating Routes..."
                  : "Find Matching Routes"}
              </button>
            </div>

            {isGenerating ? (
              <div
                role="status"
                className="mt-3 flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
              >
                <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-emerald-600 border-t-transparent" />
                <span>
                  Searching local road &amp; trail networks and scoring
                  elevation profiles...
                </span>
              </div>
            ) : null}

            {generationError ? (
              <div
                role="alert"
                className="mt-3 space-y-1 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
              >
                <p className="font-medium">{generationError.message}</p>
                {generationError.fallbackHint ? (
                  <p className="text-xs text-red-700">
                    {generationError.fallbackHint}
                  </p>
                ) : null}
              </div>
            ) : null}
          </section>
        </div>
      </div>

      {/* Map & Results Section */}
      {generationResult || resolvedLocation ? (
        <section
          aria-label={
            generationResult && targetEvent ? "Route results" : "Route map"
          }
          className="space-y-6 pt-2"
        >
          <div
            className={
              generationResult && targetEvent
                ? "grid grid-cols-1 gap-6 lg:grid-cols-12"
                : "grid grid-cols-1 gap-6"
            }
          >
            <div
              className={
                generationResult && targetEvent
                  ? "space-y-6 lg:col-span-7"
                  : "space-y-6"
              }
            >
              <RouteMap
                key="route-map"
                start={generationResult?.start ?? resolvedLocation!}
                routes={generationResult?.routes ?? []}
                selectedRouteId={selectedRouteId}
                onSelectRoute={(id) => {
                  setSelectedRouteId(id);
                  setHoveredNormDist(null);
                }}
                hoveredNormDist={hoveredNormDist}
                unit={unit}
              />

              {generationResult && targetEvent ? (
                <ElevationComparisonChart
                  targetEvent={targetEvent}
                  selectedRoute={selectedRoute}
                  unit={unit}
                  hoveredNormDist={hoveredNormDist}
                  onHoverNormDist={setHoveredNormDist}
                />
              ) : null}
            </div>

            {generationResult && targetEvent ? (
              <div className="lg:col-span-5">
                <RouteResultsList
                  targetEvent={targetEvent}
                  routes={generationResult.routes}
                  warnings={generationResult.warnings}
                  selectedRouteId={selectedRouteId}
                  onSelectRoute={(id) => {
                    setSelectedRouteId(id);
                    setHoveredNormDist(null);
                  }}
                  unit={unit}
                  onUnitChange={setUnit}
                  onDownloadGpx={handleDownloadGpx}
                />
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
    </main>
  );
}

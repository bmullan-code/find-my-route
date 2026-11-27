"use client";

import React, { useState } from "react";
import type { ApiError, LocationResult } from "@/lib/types";
import { formatLocationProvider } from "./formatUtils";
import { isValidCoordinate } from "./mapUtils";

export interface LocationInputPanelProps {
  queryText: string;
  onQueryTextChange: (text: string) => void;
  resolvedLocation: LocationResult | null;
  candidates: LocationResult[];
  isResolving: boolean;
  error: ApiError | null;
  onGeocodeQuery: (query: string) => Promise<LocationResult | null>;
  onSelectCandidate: (location: LocationResult) => void;
  onUseBrowserLocation: (location: LocationResult) => void;
  onLocationError: (error: ApiError | null) => void;
}

export default function LocationInputPanel({
  queryText,
  onQueryTextChange,
  resolvedLocation,
  candidates,
  isResolving,
  error,
  onGeocodeQuery,
  onSelectCandidate,
  onUseBrowserLocation,
  onLocationError,
}: LocationInputPanelProps) {
  const [isLocating, setIsLocating] = useState(false);

  function handleUseMyLocation(): void {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      onLocationError({
        code: "GEOLOCATION_UNSUPPORTED",
        message:
          "Browser geolocation is not supported in this environment. Please enter a city, address, or coordinates manually.",
      });
      return;
    }

    onLocationError(null);
    setIsLocating(true);

    navigator.geolocation.getCurrentPosition(
      (position) => {
        setIsLocating(false);
        const lat = position.coords.latitude;
        const lon = position.coords.longitude;
        if (!isValidCoordinate(lat, lon)) {
          onLocationError({
            code: "INVALID_COORDINATES",
            message: "Browser returned invalid coordinates.",
          });
          return;
        }
        onUseBrowserLocation({
          lat,
          lon,
          displayName: `My Location (${lat.toFixed(5)}, ${lon.toFixed(5)})`,
          provider: "coordinates",
        });
      },
      (geoError) => {
        setIsLocating(false);
        if (geoError.code === 1) {
          onLocationError({
            code: "PERMISSION_DENIED",
            message:
              "Location permission denied. Allow location access in your browser or enter a starting location manually.",
          });
        } else if (geoError.code === 2) {
          onLocationError({
            code: "POSITION_UNAVAILABLE",
            message:
              "Your current position is unavailable. Please enter a city, address, or coordinates manually.",
          });
        } else if (geoError.code === 3) {
          onLocationError({
            code: "TIMEOUT",
            message:
              "Location lookup timed out. Please try again or enter a starting location manually.",
          });
        } else {
          onLocationError({
            code: "GEOLOCATION_ERROR",
            message:
              geoError.message || "Unable to determine your browser location.",
          });
        }
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 60000,
      }
    );
  }

  async function handleFormSubmit(
    event: React.FormEvent<HTMLFormElement>
  ): Promise<void> {
    event.preventDefault();
    await onGeocodeQuery(queryText);
  }

  const busy = isResolving || isLocating;

  return (
    <section
      aria-label="Origin selection"
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2
            id="starting-location-heading"
            className="text-lg font-semibold text-slate-900"
          >
            2. Starting Location
          </h2>
          <p className="text-sm text-slate-600">
            Use your current GPS location or search by city, address, or lat,
            lon.
          </p>
        </div>

        <button
          type="button"
          disabled={busy}
          onClick={handleUseMyLocation}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isLocating ? "Locating..." : "Use My Location"}
        </button>
      </div>

      <form onSubmit={handleFormSubmit} className="mt-4 space-y-3">
        <div>
          <label
            htmlFor="starting-location-input"
            className="block text-sm font-medium text-slate-700"
          >
            Starting location
          </label>
          <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
            <input
              id="starting-location-input"
              type="text"
              value={queryText}
              onChange={(e) => onQueryTextChange(e.target.value)}
              disabled={busy}
              placeholder="City, address, or lat, lon"
              className="block w-full flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
            <button
              type="submit"
              disabled={busy}
              className="inline-flex shrink-0 items-center justify-center rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isResolving ? "Resolving..." : "Set Location"}
            </button>
          </div>
        </div>
      </form>

      {busy ? (
        <div
          role="status"
          className="mt-3 flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-800"
        >
          <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-blue-600 border-t-transparent" />
          <span>
            {isLocating
              ? "Requesting browser location..."
              : "Looking up starting location..."}
          </span>
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="mt-3 space-y-1 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
        >
          <p className="font-medium">{error.message}</p>
          {error.fallbackHint ? (
            <p className="text-xs text-red-700">{error.fallbackHint}</p>
          ) : null}
        </div>
      ) : null}

      {candidates.length > 1 ? (
        <div className="mt-4 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
          <p className="text-xs font-medium text-slate-700">
            Multiple matching locations found — select one:
          </p>
          <ul className="space-y-1.5">
            {candidates.map((cand, idx) => {
              const isSelected =
                resolvedLocation !== null &&
                resolvedLocation.lat === cand.lat &&
                resolvedLocation.lon === cand.lon &&
                resolvedLocation.displayName === cand.displayName;

              return (
                <li key={`${cand.lat}-${cand.lon}-${idx}`}>
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onSelectCandidate(cand)}
                    className={`flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs transition ${
                      isSelected
                        ? "border-blue-500 bg-blue-50 text-blue-900"
                        : "border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    <span className="font-medium">{cand.displayName}</span>
                    <span className="shrink-0 text-slate-500">
                      {cand.lat.toFixed(4)}, {cand.lon.toFixed(4)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {resolvedLocation ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/50 px-3.5 py-2.5 text-sm">
          <div>
            <p className="font-medium text-slate-900">
              {resolvedLocation.displayName}
            </p>
            <p className="text-xs text-slate-600">
              Coordinates: {resolvedLocation.lat.toFixed(5)},{" "}
              {resolvedLocation.lon.toFixed(5)}
            </p>
          </div>
          <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
            {formatLocationProvider(resolvedLocation.provider)}
          </span>
        </div>
      ) : null}
    </section>
  );
}

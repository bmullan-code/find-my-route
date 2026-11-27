"use client";

import React from "react";
import type { RouteCandidate, TargetEventProfile } from "@/lib/types";
import {
  type DisplayUnitSystem,
  formatDistance,
  formatDuration,
  formatElevation,
  formatRouteName,
  formatSignedPercent,
  formatStrategyLabel,
} from "./formatUtils";

export interface RouteResultsListProps {
  targetEvent: TargetEventProfile;
  routes: RouteCandidate[];
  warnings?: string[];
  selectedRouteId: string | null;
  onSelectRoute: (routeId: string) => void;
  unit: DisplayUnitSystem;
  onUnitChange: (unit: DisplayUnitSystem) => void;
  onDownloadGpx: (route: RouteCandidate) => void;
}

export default function RouteResultsList({
  targetEvent,
  routes,
  warnings,
  selectedRouteId,
  onSelectRoute,
  unit,
  onUnitChange,
  onDownloadGpx,
}: RouteResultsListProps) {
  return (
    <section
      aria-labelledby="matching-routes-heading"
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      {/* Header & Unit Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2
            id="matching-routes-heading"
            className="text-lg font-semibold text-slate-900"
          >
            Matching Routes
          </h2>
          <p className="text-xs text-slate-500">
            Ranked by distance, elevation gain/loss, and profile shape
            similarity.
          </p>
        </div>

        <div
          role="group"
          aria-label="Distance and elevation units"
          className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs"
        >
          <button
            type="button"
            aria-pressed={unit === "km"}
            onClick={() => onUnitChange("km")}
            className={`rounded-md px-3 py-1 font-semibold transition ${
              unit === "km"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            km
          </button>
          <button
            type="button"
            aria-pressed={unit === "mi"}
            onClick={() => onUnitChange("mi")}
            className={`rounded-md px-3 py-1 font-semibold transition ${
              unit === "mi"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            mi
          </button>
        </div>
      </div>

      {/* Target Event Reference Summary */}
      <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
        <span className="font-semibold text-slate-900">Target:</span>{" "}
        <span>{targetEvent.name}</span>{" "}
        <span className="text-slate-400">•</span>{" "}
        <span>{formatDistance(targetEvent.distanceMeters, unit)}</span>{" "}
        <span className="text-slate-400">•</span>{" "}
        <span>
          +{formatElevation(targetEvent.elevationGainMeters, unit)} / -
          {formatElevation(targetEvent.elevationLossMeters, unit)}
        </span>
      </div>

      {/* Generation Warnings */}
      {warnings && warnings.length > 0 ? (
        <div
          role="status"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"
        >
          <ul className="list-disc space-y-1 pl-4">
            {warnings.map((warning, idx) => (
              <li key={`${idx}-${warning.slice(0, 24)}`}>{warning}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Empty State */}
      {routes.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-6 text-center text-sm text-slate-600">
          No matching nearby routes were found for this starting location and
          target event. Try switching Route Type to &quot;Any&quot; or choosing
          a nearby road/trail starting point.
        </div>
      ) : (
        <ul className="space-y-3" aria-label="Candidate routes">
          {routes.map((route, index) => {
            const isSelected = route.id === selectedRouteId;
            const overallPct = Math.round(route.similarity.overallScore);
            const distDiff = formatSignedPercent(
              route.similarity.distanceDiffPercent
            );

            const displayName = formatRouteName(route, unit);

            return (
              <li key={route.id}>
                <article
                  aria-label={`Route ${index + 1}: ${displayName}`}
                  data-selected={isSelected ? "true" : "false"}
                  onClick={() => onSelectRoute(route.id)}
                  className={`cursor-pointer rounded-xl border p-4 transition ${
                    isSelected
                      ? "border-blue-500 bg-blue-50/40 ring-2 ring-blue-500/20"
                      : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/60"
                  }`}
                >
                  {/* Card Header */}
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex h-5 items-center rounded-full bg-slate-900 px-2 text-xs font-semibold text-white">
                          #{index + 1}
                        </span>
                        <h3 className="text-sm font-semibold text-slate-900">
                          {displayName}
                        </h3>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-medium">
                          {formatStrategyLabel(route.strategy)}
                        </span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5">
                          {route.routingProvider}
                        </span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5">
                          {route.elevationProvider}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectRoute(route.id);
                        }}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                          isSelected
                            ? "bg-blue-600 text-white"
                            : "border border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                        }`}
                      >
                        {isSelected ? "Selected" : "Select Route"}
                      </button>
                      <div className="rounded-lg bg-emerald-100 px-2.5 py-1 text-right">
                        <div className="text-[10px] font-medium uppercase tracking-wide text-emerald-800">
                          Similarity
                        </div>
                        <div className="text-sm font-bold text-emerald-900">
                          {overallPct}%
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Primary Metrics */}
                  <dl className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                    <div className="rounded-md bg-slate-50 p-2">
                      <dt className="text-slate-500">Distance</dt>
                      <dd className="font-semibold text-slate-900">
                        {formatDistance(route.distanceMeters, unit)}{" "}
                        <span className="font-normal text-slate-500">
                          ({distDiff})
                        </span>
                      </dd>
                    </div>
                    <div className="rounded-md bg-slate-50 p-2">
                      <dt className="text-slate-500">Elevation Gain</dt>
                      <dd className="font-semibold text-slate-900">
                        {formatElevation(route.elevationGainMeters, unit)}
                      </dd>
                    </div>
                    <div className="rounded-md bg-slate-50 p-2">
                      <dt className="text-slate-500">Elevation Loss</dt>
                      <dd className="font-semibold text-slate-900">
                        {formatElevation(route.elevationLossMeters, unit)}
                      </dd>
                    </div>
                    <div className="rounded-md bg-slate-50 p-2">
                      <dt className="text-slate-500">Est. Duration</dt>
                      <dd className="font-semibold text-slate-900">
                        {formatDuration(route.durationSeconds)}
                      </dd>
                    </div>
                  </dl>

                  {/* 4-Metric Similarity Breakdown & GPX Export */}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
                    <div className="grid flex-1 grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-slate-600 sm:grid-cols-4">
                      <span>
                        Dist:{" "}
                        <strong className="text-slate-800">
                          {Math.round(route.similarity.distanceScore)}%
                        </strong>
                      </span>
                      <span>
                        Gain:{" "}
                        <strong className="text-slate-800">
                          {Math.round(route.similarity.elevationGainScore)}%
                        </strong>
                      </span>
                      <span>
                        Loss:{" "}
                        <strong className="text-slate-800">
                          {Math.round(route.similarity.elevationLossScore)}%
                        </strong>
                      </span>
                      <span>
                        Shape:{" "}
                        <strong className="text-slate-800">
                          {Math.round(route.similarity.shapeScore)}%
                        </strong>
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDownloadGpx(route);
                      }}
                      className="inline-flex shrink-0 items-center rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 transition hover:bg-slate-100"
                    >
                      Download GPX
                    </button>
                  </div>
                </article>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

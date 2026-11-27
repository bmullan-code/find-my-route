"use client";

import React, { useMemo, useState } from "react";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type MouseHandlerDataParam,
} from "recharts";
import type { RouteCandidate, TargetEventProfile } from "@/lib/types";
import {
  type DisplayUnitSystem,
  distanceToUnit,
  elevationToUnit,
  formatRouteName,
} from "./formatUtils";

export type ElevationDisplayMode = "relative" | "absolute";

export interface ElevationComparisonChartProps {
  targetEvent: TargetEventProfile;
  selectedRoute: RouteCandidate | null;
  unit: DisplayUnitSystem;
  hoveredNormDist: number | null;
  onHoverNormDist?: (normDistPercent: number | null) => void;
}

export interface ComparisonChartDatum {
  normDistPercent: number;
  targetEle: number;
  candidateEle: number | null;
  targetDistFormatted: string;
  candidateDistFormatted: string | null;
}

interface ComparisonTooltipProps {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: ComparisonChartDatum }>;
  unit: DisplayUnitSystem;
  elevationMode: ElevationDisplayMode;
}

function ComparisonChartTooltip({
  active,
  payload,
  unit,
  elevationMode,
}: ComparisonTooltipProps) {
  if (!active || !payload || payload.length === 0) {
    return null;
  }
  const datum = payload[0]?.payload;
  if (!datum) {
    return null;
  }
  const eleSuffix = unit === "km" ? "m" : "ft";
  const prefix =
    elevationMode === "relative" && datum.targetEle > 0 ? "+" : "";
  const candPrefix =
    elevationMode === "relative" &&
    datum.candidateEle !== null &&
    datum.candidateEle > 0
      ? "+"
      : "";

  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs shadow-md">
      <div className="mb-1 font-semibold text-slate-800">
        {Math.round(datum.normDistPercent)}% of course
      </div>
      <div className="flex items-center justify-between gap-4 text-blue-700">
        <span>Target Event ({datum.targetDistFormatted}):</span>
        <span className="font-semibold">
          {prefix}
          {Math.round(datum.targetEle)} {eleSuffix}
        </span>
      </div>
      {datum.candidateEle !== null && datum.candidateDistFormatted !== null ? (
        <div className="flex items-center justify-between gap-4 text-emerald-700">
          <span>Candidate Route ({datum.candidateDistFormatted}):</span>
          <span className="font-semibold">
            {candPrefix}
            {Math.round(datum.candidateEle)} {eleSuffix}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function buildComparisonChartData(
  targetEvent: TargetEventProfile,
  selectedRoute: RouteCandidate | null,
  unit: DisplayUnitSystem,
  elevationMode: ElevationDisplayMode
): ComparisonChartDatum[] {
  if (selectedRoute && selectedRoute.comparisonSeries.length > 0) {
    return selectedRoute.comparisonSeries.map((pt) => {
      const rawTargetEle =
        elevationMode === "relative"
          ? pt.targetRelEleMeters
          : pt.targetEleMeters;
      const rawCandEle =
        elevationMode === "relative"
          ? pt.candidateRelEleMeters
          : pt.candidateEleMeters;

      return {
        normDistPercent: pt.normDistPercent,
        targetEle: Math.round(elevationToUnit(rawTargetEle, unit) * 10) / 10,
        candidateEle: Math.round(elevationToUnit(rawCandEle, unit) * 10) / 10,
        targetDistFormatted: `${distanceToUnit(pt.targetDistMeters, unit).toFixed(2)} ${unit}`,
        candidateDistFormatted: `${distanceToUnit(pt.candidateDistMeters, unit).toFixed(2)} ${unit}`,
      };
    });
  }

  const baseEle = targetEvent.profile[0]?.eleMeters ?? 0;
  return targetEvent.profile.map((sample) => {
    const rawEle =
      elevationMode === "relative"
        ? sample.eleMeters - baseEle
        : sample.eleMeters;
    return {
      normDistPercent: sample.normDist * 100,
      targetEle: Math.round(elevationToUnit(rawEle, unit) * 10) / 10,
      candidateEle: null,
      targetDistFormatted: `${distanceToUnit(sample.distMeters, unit).toFixed(2)} ${unit}`,
      candidateDistFormatted: null,
    };
  });
}

export default function ElevationComparisonChart({
  targetEvent,
  selectedRoute,
  unit,
  hoveredNormDist,
  onHoverNormDist,
}: ElevationComparisonChartProps) {
  const [elevationMode, setElevationMode] =
    useState<ElevationDisplayMode>("relative");

  const chartData = useMemo(
    () =>
      buildComparisonChartData(targetEvent, selectedRoute, unit, elevationMode),
    [targetEvent, selectedRoute, unit, elevationMode]
  );

  function handleMouseMove(state: MouseHandlerDataParam): void {
    const rawIdx = state?.activeTooltipIndex;
    if (rawIdx === null || rawIdx === undefined || rawIdx === "") {
      return;
    }
    const idx = Number(rawIdx);
    if (Number.isInteger(idx) && idx >= 0 && idx < chartData.length) {
      onHoverNormDist?.(chartData[idx].normDistPercent);
    }
  }

  function handleMouseLeave(): void {
    onHoverNormDist?.(null);
  }

  const eleUnitLabel = unit === "km" ? "m" : "ft";

  return (
    <section
      aria-label="Elevation profile comparison"
      className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-slate-900">
            Elevation Profile Comparison
          </h3>
          <p className="text-xs text-slate-500">
            {selectedRoute
              ? `Comparing ${targetEvent.name} against ${formatRouteName(selectedRoute, unit)}`
              : `Showing target profile for ${targetEvent.name}`}
          </p>
        </div>

        <div
          role="group"
          aria-label="Elevation baseline mode"
          className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs"
        >
          <button
            type="button"
            aria-pressed={elevationMode === "relative"}
            onClick={() => setElevationMode("relative")}
            className={`rounded-md px-2.5 py-1 font-medium transition ${
              elevationMode === "relative"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Relative Gain/Loss
          </button>
          <button
            type="button"
            aria-pressed={elevationMode === "absolute"}
            onClick={() => setElevationMode("absolute")}
            className={`rounded-md px-2.5 py-1 font-medium transition ${
              elevationMode === "absolute"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Absolute Altitude
          </button>
        </div>
      </div>

      <div className="mb-2 flex flex-wrap items-center gap-4 text-xs text-slate-600">
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-2.5 rounded-full bg-blue-600"
          />
          Target Event
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-600"
          />
          Candidate Route
        </span>
      </div>

      <div className="h-[280px] w-full">
        <ResponsiveContainer
          width="100%"
          height={280}
          initialDimension={{ width: 640, height: 280 }}
        >
          <ComposedChart
            data={chartData}
            margin={{ top: 10, right: 16, bottom: 10, left: 4 }}
            onMouseMove={handleMouseMove}
            onMouseLeave={handleMouseLeave}
          >
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis
              dataKey="normDistPercent"
              type="number"
              domain={[0, 100]}
              tick={{ fontSize: 11, fill: "#475569" }}
              tickFormatter={(value) => `${Math.round(Number(value))}%`}
            />
            <YAxis
              width={52}
              tick={{ fontSize: 11, fill: "#475569" }}
              tickFormatter={(value) => `${Math.round(Number(value))} ${eleUnitLabel}`}
            />
            <Tooltip
              content={
                <ComparisonChartTooltip
                  unit={unit}
                  elevationMode={elevationMode}
                />
              }
            />
            <Area
              type="monotone"
              dataKey="targetEle"
              name="Target Event"
              stroke="#2563eb"
              fill="#93c5fd"
              fillOpacity={0.3}
              strokeWidth={2}
              isAnimationActive={false}
            />
            <Line
              type="monotone"
              dataKey="candidateEle"
              name="Candidate Route"
              stroke="#059669"
              strokeWidth={2.5}
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
            {hoveredNormDist !== null ? (
              <ReferenceLine
                x={hoveredNormDist}
                stroke="#f59e0b"
                strokeDasharray="3 3"
                strokeWidth={2}
              />
            ) : null}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </section>
  );
}

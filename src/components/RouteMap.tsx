"use client";

import "leaflet/dist/leaflet.css";
import React, { useEffect, useMemo } from "react";
import {
  CircleMarker,
  MapContainer,
  Polyline,
  Popup,
  TileLayer,
  Tooltip,
  useMap,
} from "react-leaflet";
import type { LocationResult, RouteCandidate } from "@/lib/types";
import { type DisplayUnitSystem, formatRouteName } from "./formatUtils";
import {
  computeRouteBounds,
  interpolateCoordAtNormDist,
  type LatLngTuple,
} from "./mapUtils";

export interface RouteMapProps {
  start: LocationResult;
  routes: RouteCandidate[];
  selectedRouteId: string | null;
  onSelectRoute: (routeId: string) => void;
  hoveredNormDist: number | null;
  unit?: DisplayUnitSystem;
}

interface MapViewportUpdaterProps {
  start: LocationResult;
  routes: RouteCandidate[];
}

export interface ViewportMapLike {
  stop: () => unknown;
  invalidateSize: (options?: { animate?: boolean; pan?: boolean }) => unknown;
  setView: (
    center: LatLngTuple,
    zoom: number,
    options?: { animate?: boolean }
  ) => unknown;
  fitBounds: (
    bounds: [LatLngTuple, LatLngTuple],
    options?: {
      padding?: [number, number];
      maxZoom?: number;
      animate?: boolean;
    }
  ) => unknown;
}

export function syncMapViewport(
  map: ViewportMapLike,
  start: LocationResult,
  routes: RouteCandidate[]
): void {
  const bounds = computeRouteBounds(start, routes);
  if (!bounds) {
    return;
  }

  map.stop();
  map.invalidateSize({ animate: false, pan: false });

  const [[minLat, minLon], [maxLat, maxLon]] = bounds;
  const isSinglePoint =
    Math.abs(maxLat - minLat) < 1e-6 && Math.abs(maxLon - minLon) < 1e-6;

  if (isSinglePoint) {
    map.setView([start.lat, start.lon], 13, { animate: false });
  } else {
    map.fitBounds(bounds, {
      padding: [32, 32],
      maxZoom: 15,
      animate: false,
    });
  }
}

function MapViewportUpdater({ start, routes }: MapViewportUpdaterProps) {
  const map = useMap();

  useEffect(() => {
    try {
      syncMapViewport(map, start, routes);
    } catch {
      /* ignore unmount race */
    }

    return () => {
      try {
        map.stop();
      } catch {
        /* ignore unmount race */
      }
    };
  }, [map, start, routes]);

  return null;
}

const ACTIVE_POLYLINE_OPTIONS = {
  color: "#2563eb",
  weight: 5,
  opacity: 0.95,
};

const INACTIVE_POLYLINE_OPTIONS = {
  color: "#64748b",
  weight: 3,
  opacity: 0.65,
};

const START_MARKER_OPTIONS = {
  color: "#ffffff",
  weight: 2,
  fillColor: "#16a34a",
  fillOpacity: 1,
};

const HOVER_MARKER_OPTIONS = {
  color: "#ffffff",
  weight: 2,
  fillColor: "#f59e0b",
  fillOpacity: 1,
};

export default function RouteMap({
  start,
  routes,
  selectedRouteId,
  onSelectRoute,
  hoveredNormDist,
  unit = "km",
}: RouteMapProps) {
  const orderedRoutes = useMemo(() => {
    const inactive: RouteCandidate[] = [];
    const active: RouteCandidate[] = [];
    for (const route of routes) {
      if (route.id === selectedRouteId) {
        active.push(route);
      } else {
        inactive.push(route);
      }
    }
    return [...inactive, ...active];
  }, [routes, selectedRouteId]);

  const selectedRoute = useMemo(
    () => routes.find((r) => r.id === selectedRouteId) ?? null,
    [routes, selectedRouteId]
  );

  const hoverPoint = useMemo(() => {
    if (!selectedRoute || hoveredNormDist === null) {
      return null;
    }
    return interpolateCoordAtNormDist(
      selectedRoute.coordinates,
      hoveredNormDist
    );
  }, [selectedRoute, hoveredNormDist]);

  const initialCenter: LatLngTuple = [start.lat, start.lon];

  return (
    <div
      data-testid="route-map-container"
      aria-label="Interactive route map"
      className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm"
    >
      <MapContainer
        center={initialCenter}
        zoom={13}
        zoomAnimation={false}
        fadeAnimation={false}
        markerZoomAnimation={false}
        className="z-0 h-[420px] w-full"
      >
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />

        <MapViewportUpdater start={start} routes={routes} />

        {orderedRoutes.map((route) => {
          const isSelected = route.id === selectedRouteId;
          const positions: LatLngTuple[] = route.coordinates.map((pt) => [
            pt.lat,
            pt.lon,
          ]);
          if (positions.length < 2) {
            return null;
          }
          return (
            <Polyline
              key={route.id}
              positions={positions}
              pathOptions={
                isSelected
                  ? ACTIVE_POLYLINE_OPTIONS
                  : INACTIVE_POLYLINE_OPTIONS
              }
              eventHandlers={{
                click: () => onSelectRoute(route.id),
              }}
            >
              <Tooltip sticky>{formatRouteName(route, unit)}</Tooltip>
            </Polyline>
          );
        })}

        <CircleMarker
          center={[start.lat, start.lon]}
          radius={8}
          pathOptions={START_MARKER_OPTIONS}
        >
          <Popup>
            <span className="font-medium">Start: {start.displayName}</span>
          </Popup>
        </CircleMarker>

        {hoverPoint ? (
          <CircleMarker
            center={[hoverPoint.lat, hoverPoint.lon]}
            radius={7}
            pathOptions={HOVER_MARKER_OPTIONS}
          >
            <Tooltip permanent direction="top">
              {hoveredNormDist !== null
                ? `${Math.round(hoveredNormDist)}%`
                : "Point"}
            </Tooltip>
          </CircleMarker>
        ) : null}
      </MapContainer>
    </div>
  );
}

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const capturedMapContainerProps: Array<Record<string, unknown>> = [];

vi.mock("leaflet/dist/leaflet.css", () => ({}));
vi.mock("react-leaflet", () => ({
  MapContainer: ({
    children,
    ...props
  }: { children?: React.ReactNode } & Record<string, unknown>) => {
    capturedMapContainerProps.push(props);
    return React.createElement(
      "div",
      { "data-testid": "mock-leaflet-map" },
      children
    );
  },
  TileLayer: () => null,
  Polyline: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "mock-polyline" }, children),
  CircleMarker: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "mock-marker" }, children),
  Popup: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  Tooltip: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  useMap: () => ({
    stop: vi.fn(),
    invalidateSize: vi.fn(),
    setView: vi.fn(),
    fitBounds: vi.fn(),
  }),
}));

import ElevationComparisonChart from "@/components/ElevationComparisonChart";
import EventInputPanel from "@/components/EventInputPanel";
import FindMyRouteApp, {
  bumpRequestEpoch,
  createClearedGenerationState,
  isCurrentRequestEpoch,
} from "@/components/FindMyRouteApp";
import { formatRouteName } from "@/components/formatUtils";
import RouteMap, { syncMapViewport } from "@/components/RouteMap";
import RouteResultsList from "@/components/RouteResultsList";
import type {
  LocationResult,
  RouteCandidate,
  TargetEventProfile,
} from "@/lib/types";

function makeTarget(): TargetEventProfile {
  return {
    id: "evt-t5",
    name: "Boston 5K",
    sourceType: "gpx",
    isEstimated: false,
    distanceMeters: 5000,
    elevationGainMeters: 40,
    elevationLossMeters: 40,
    netElevationMeters: 0,
    minElevationMeters: 10,
    maxElevationMeters: 30,
    profile: Array.from({ length: 5 }, (_, i) => ({
      distMeters: (i / 4) * 5000,
      normDist: i / 4,
      eleMeters: 10 + i * 5,
    })),
  };
}

function makeRoute(overrides: Partial<RouteCandidate> = {}): RouteCandidate {
  return {
    id: "r-t5",
    name: "North 5.0 km Loop",
    strategy: "loop",
    routingProvider: "valhalla",
    elevationProvider: "valhalla-height",
    distanceMeters: 5000,
    durationSeconds: 1800,
    elevationGainMeters: 40,
    elevationLossMeters: 40,
    netElevationMeters: 0,
    coordinates: [
      { lat: 42.355, lon: -71.065, ele: 10 },
      { lat: 42.365, lon: -71.065, ele: 30 },
      { lat: 42.355, lon: -71.065, ele: 10 },
    ],
    profile: Array.from({ length: 5 }, (_, i) => ({
      distMeters: (i / 4) * 5000,
      normDist: i / 4,
      eleMeters: 10 + i * 5,
    })),
    comparisonSeries: Array.from({ length: 5 }, (_, i) => ({
      normDistPercent: i * 25,
      targetDistMeters: (i / 4) * 5000,
      candidateDistMeters: (i / 4) * 5000,
      targetEleMeters: 10 + i * 5,
      candidateEleMeters: 10 + i * 5,
      targetRelEleMeters: i * 5,
      candidateRelEleMeters: i * 5,
    })),
    similarity: {
      overallScore: 98,
      distanceScore: 100,
      elevationGainScore: 100,
      elevationLossScore: 100,
      shapeScore: 94,
      distanceDiffPercent: 0,
      gainDiffMeters: 0,
      lossDiffMeters: 0,
      rmseMeters: 0,
      correlation: 1,
    },
    ...overrides,
  };
}

describe("Tier 5 Adversarial Components Coverage (Gap 11)", () => {
  it("formatRouteName preserves km names verbatim and converts embedded km labels in mi mode", () => {
    const route = { name: "North 5.0 km Loop", distanceMeters: 5000 };
    expect(formatRouteName(route, "km")).toBe("North 5.0 km Loop");
    expect(formatRouteName(route, "mi")).toBe("North 3.1 mi Loop");
    expect(formatRouteName(route, "km")).toBe("North 5.0 km Loop");

    const customName = { name: "Charles River Loop", distanceMeters: 20800 };
    expect(formatRouteName(customName, "km")).toBe("Charles River Loop");
    expect(formatRouteName(customName, "mi")).toBe("Charles River Loop");
  });

  it("renders RouteResultsList & ElevationComparisonChart in mi mode without hardcoded 'km' and round-trips cleanly in km mode", () => {
    const target = makeTarget();
    const route = makeRoute();

    const miListHtml = renderToStaticMarkup(
      React.createElement(RouteResultsList, {
        targetEvent: target,
        routes: [route],
        selectedRouteId: route.id,
        onSelectRoute: vi.fn(),
        unit: "mi",
        onUnitChange: vi.fn(),
        onDownloadGpx: vi.fn(),
      })
    );
    expect(miListHtml).toContain("North 3.1 mi Loop");
    expect(miListHtml).toContain("3.11 mi");
    expect(miListHtml).not.toContain("5.0 km");

    const kmListHtml = renderToStaticMarkup(
      React.createElement(RouteResultsList, {
        targetEvent: target,
        routes: [route],
        selectedRouteId: route.id,
        onSelectRoute: vi.fn(),
        unit: "km",
        onUnitChange: vi.fn(),
        onDownloadGpx: vi.fn(),
      })
    );
    expect(kmListHtml).toContain("North 5.0 km Loop");
    expect(kmListHtml).toContain("5.00 km");

    const miChartHtml = renderToStaticMarkup(
      React.createElement(ElevationComparisonChart, {
        targetEvent: target,
        selectedRoute: route,
        unit: "mi",
        hoveredNormDist: null,
      })
    );
    expect(miChartHtml).toContain("Comparing Boston 5K against North 3.1 mi Loop");
    expect(miChartHtml).not.toContain("North 5.0 km Loop");
  });

  it("renders separated CSV dropdown IDs and empty optional Base / Source URL input in EventInputPanel paste tab", () => {
    const pasteHtml = renderToStaticMarkup(
      React.createElement(EventInputPanel, {
        targetEvent: null,
        unit: "km",
        onEventImported: vi.fn(),
        initialTab: "paste",
      })
    );
    expect(pasteHtml).toContain('id="paste-csv-dist-unit"');
    expect(pasteHtml).toContain('id="paste-csv-ele-unit"');
    expect(pasteHtml).toContain("Base / Source URL (optional, for relative links)");
    expect(pasteHtml).toContain('id="paste-source-url-input"');
  });

  it("FindMyRouteApp request-epoch and generation reset helpers invalidate stale async responses and clear stale results", () => {
    const epochRef = { current: 0 };
    const req1 = bumpRequestEpoch(epochRef);
    expect(req1).toBe(1);
    expect(isCurrentRequestEpoch(epochRef, req1)).toBe(true);

    // Location edit / new search bumps epoch -> req1 becomes stale
    const req2 = bumpRequestEpoch(epochRef);
    expect(req2).toBe(2);
    expect(isCurrentRequestEpoch(epochRef, req1)).toBe(false);
    expect(isCurrentRequestEpoch(epochRef, req2)).toBe(true);

    expect(createClearedGenerationState()).toEqual({
      generationResult: null,
      generationError: null,
      selectedRouteId: null,
      hoveredNormDist: null,
    });
  });

  it("RouteMap disables Leaflet zoom/fade animations and syncMapViewport stops active animations with animate: false", () => {
    capturedMapContainerProps.length = 0;
    const start: LocationResult = {
      lat: 42.355,
      lon: -71.0656,
      displayName: "Boston, MA",
      provider: "coordinates",
    };
    const route = makeRoute();

    const html = renderToStaticMarkup(
      React.createElement(RouteMap, {
        start,
        routes: [route],
        selectedRouteId: route.id,
        onSelectRoute: vi.fn(),
        hoveredNormDist: null,
        unit: "km",
      })
    );

    expect(html).toContain('data-testid="route-map-container"');
    expect(capturedMapContainerProps).toHaveLength(1);
    expect(capturedMapContainerProps[0].zoomAnimation).toBe(false);
    expect(capturedMapContainerProps[0].fadeAnimation).toBe(false);
    expect(capturedMapContainerProps[0].markerZoomAnimation).toBe(false);

    const callOrder: string[] = [];
    const fakeMap = {
      stop: vi.fn(() => callOrder.push("stop")),
      invalidateSize: vi.fn(() => callOrder.push("invalidateSize")),
      setView: vi.fn(() => callOrder.push("setView")),
      fitBounds: vi.fn(() => callOrder.push("fitBounds")),
    };

    syncMapViewport(fakeMap, start, []);
    expect(callOrder).toEqual(["stop", "invalidateSize", "setView"]);
    expect(fakeMap.setView).toHaveBeenCalledWith([start.lat, start.lon], 13, {
      animate: false,
    });

    callOrder.length = 0;
    syncMapViewport(fakeMap, start, [route]);
    expect(callOrder).toEqual(["stop", "invalidateSize", "fitBounds"]);
    expect(fakeMap.fitBounds).toHaveBeenCalledWith(expect.any(Array), {
      padding: [32, 32],
      maxZoom: 15,
      animate: false,
    });
  });

  it("FindMyRouteApp keeps RouteMap inside a stable grid wrapper hierarchy across resolvedLocation-only and generationResult states", () => {
    const start: LocationResult = {
      lat: 42.355,
      lon: -71.0656,
      displayName: "Boston, MA",
      provider: "coordinates",
    };
    const target = makeTarget();
    const route = makeRoute();

    const locationOnlyHtml = renderToStaticMarkup(
      React.createElement(FindMyRouteApp, {
        initialResolvedLocation: start,
      })
    );
    expect(locationOnlyHtml).toContain(
      '<section aria-label="Route map" class="space-y-6 pt-2"><div class="grid grid-cols-1 gap-6"><div class="space-y-6"><div aria-label="Loading interactive route map"'
    );
    expect(locationOnlyHtml).not.toContain('aria-label="Route results"');
    expect(locationOnlyHtml).not.toContain("Elevation Profile Comparison");
    expect(locationOnlyHtml).not.toContain("Download GPX");

    const resultsHtml = renderToStaticMarkup(
      React.createElement(FindMyRouteApp, {
        initialResolvedLocation: start,
        initialTargetEvent: target,
        initialGenerationResult: {
          start,
          routes: [route],
        },
      })
    );
    expect(resultsHtml).toContain(
      '<section aria-label="Route results" class="space-y-6 pt-2"><div class="grid grid-cols-1 gap-6 lg:grid-cols-12"><div class="space-y-6 lg:col-span-7"><div aria-label="Loading interactive route map"'
    );
    expect(resultsHtml).toContain("Elevation Profile Comparison");
    expect(resultsHtml).toContain("Download GPX");
  });
});

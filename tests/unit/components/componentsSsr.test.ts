import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import ElevationComparisonChart, {
  buildComparisonChartData,
} from "@/components/ElevationComparisonChart";
import EventInputPanel from "@/components/EventInputPanel";
import FindMyRouteApp from "@/components/FindMyRouteApp";
import LocationInputPanel from "@/components/LocationInputPanel";
import RouteResultsList from "@/components/RouteResultsList";
import type {
  LocationResult,
  RouteCandidate,
  TargetEventProfile,
} from "@/lib/types";

function makeTargetEvent(
  overrides: Partial<TargetEventProfile> = {}
): TargetEventProfile {
  return {
    id: "evt-1",
    name: "Covered Bridges Half Marathon",
    sourceType: "url",
    sourceUrl: "https://www.halfmarathons.net/races/covered-bridges-half-marathon/",
    isEstimated: false,
    distanceMeters: 21097.5,
    elevationGainMeters: 245,
    elevationLossMeters: 260,
    netElevationMeters: -15,
    minElevationMeters: 150,
    maxElevationMeters: 240,
    profile: Array.from({ length: 10 }, (_, idx) => ({
      distMeters: (idx / 9) * 21097.5,
      normDist: idx / 9,
      eleMeters: 160 + idx * 5,
    })),
    ...overrides,
  };
}

function makeCandidateRoute(
  overrides: Partial<RouteCandidate> = {}
): RouteCandidate {
  const comparisonSeries = Array.from({ length: 5 }, (_, idx) => ({
    normDistPercent: idx * 25,
    targetDistMeters: (idx / 4) * 21097.5,
    candidateDistMeters: (idx / 4) * 20800,
    targetEleMeters: 160 + idx * 10,
    candidateEleMeters: 40 + idx * 11,
    targetRelEleMeters: idx * 10,
    candidateRelEleMeters: idx * 11,
  }));

  return {
    id: "route-1",
    name: "Charles River Loop",
    strategy: "loop",
    routingProvider: "valhalla",
    elevationProvider: "valhalla-height",
    distanceMeters: 20800,
    durationSeconds: 6120,
    elevationGainMeters: 230,
    elevationLossMeters: 235,
    netElevationMeters: -5,
    coordinates: [
      { lat: 42.355, lon: -71.065, ele: 40 },
      { lat: 42.365, lon: -71.085, ele: 65 },
      { lat: 42.355, lon: -71.065, ele: 40 },
    ],
    profile: comparisonSeries.map((pt) => ({
      distMeters: pt.candidateDistMeters,
      normDist: pt.normDistPercent / 100,
      eleMeters: pt.candidateEleMeters,
    })),
    comparisonSeries,
    similarity: {
      overallScore: 91.4,
      distanceScore: 97.2,
      elevationGainScore: 92.0,
      elevationLossScore: 89.5,
      shapeScore: 87.1,
      distanceDiffPercent: -1.4,
      gainDiffMeters: -15,
      lossDiffMeters: -25,
      rmseMeters: 8.3,
      correlation: 0.94,
    },
    ...overrides,
  };
}

describe("M3 component SSR & XSS verification", () => {
  it("renders EventInputPanel semantic tabs, upload input, estimated badge, and safe URL", () => {
    const html = renderToStaticMarkup(
      React.createElement(EventInputPanel, {
        targetEvent: makeTargetEvent({
          isEstimated: true,
          warnings: ["Synthesized from summary stats."],
        }),
        unit: "mi",
        onEventImported: vi.fn(),
      })
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain("Upload File");
    expect(html).toContain("Paste Data");
    expect(html).toContain("Event URL");
    expect(html).toContain("Upload route file");
    expect(html).toContain('accept=".gpx,.tcx,.csv"');
    expect(html).toContain("Estimated Profile");
    expect(html).toContain("13.11 mi");
    expect(html).toContain(
      'href="https://www.halfmarathons.net/races/covered-bridges-half-marathon/"'
    );
    expect(html).toContain("Synthesized from summary stats.");
  });

  it("omits unsafe sourceUrl protocols and escapes XSS payloads in EventInputPanel", () => {
    const xssPayload = '<img src=x onerror="alert(1)">';
    const html = renderToStaticMarkup(
      React.createElement(EventInputPanel, {
        targetEvent: makeTargetEvent({
          name: xssPayload,
          sourceUrl: "javascript:alert(1)",
          warnings: [xssPayload],
        }),
        unit: "km",
        onEventImported: vi.fn(),
      })
    );

    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("renders LocationInputPanel controls, candidates, alert error, and escapes XSS", () => {
    const xssName = '<script>alert("xss")</script>Boston';
    const candidates: LocationResult[] = [
      {
        lat: 42.3551,
        lon: -71.0656,
        displayName: xssName,
        provider: "photon",
      },
      {
        lat: 42.3736,
        lon: -71.1097,
        displayName: "Cambridge, MA",
        provider: "nominatim",
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(LocationInputPanel, {
        queryText: "Boston",
        onQueryTextChange: vi.fn(),
        resolvedLocation: candidates[0],
        candidates,
        isResolving: false,
        error: {
          code: "TEST_ERR",
          message: "Sample error <img src=x onerror=alert(1)>",
          fallbackHint: "Try lat, lon",
        },
        onGeocodeQuery: vi.fn().mockResolvedValue(null),
        onSelectCandidate: vi.fn(),
        onUseBrowserLocation: vi.fn(),
        onLocationError: vi.fn(),
      })
    );

    expect(html).toContain("Use My Location");
    expect(html).toContain("Starting location");
    expect(html).toContain("Set Location");
    // Section landmark must not collide with <label for="starting-location-input">Starting location</label>
    expect(html).not.toContain('aria-labelledby="starting-location-heading"');
    expect(html).toContain('aria-label="Origin selection"');
    expect(html).toContain('<label for="starting-location-input"');
    expect(html).toContain("Multiple matching locations found");
    expect(html).toContain("Cambridge, MA");
    expect(html).toContain("Photon");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Try lat, lon");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
  });

  it("renders ElevationComparisonChart with both Target Event and Candidate Route series", () => {
    const targetEvent = makeTargetEvent();
    const route = makeCandidateRoute();

    const chartData = buildComparisonChartData(
      targetEvent,
      route,
      "mi",
      "relative"
    );
    expect(chartData).toHaveLength(5);
    expect(chartData[0].targetEle).toBe(0);
    expect(chartData[1].targetEle).toBeCloseTo(32.8, 1);
    expect(chartData[1].candidateEle).toBeCloseTo(36.1, 1);

    const absData = buildComparisonChartData(
      targetEvent,
      route,
      "km",
      "absolute"
    );
    expect(absData[0].targetEle).toBe(160);
    expect(absData[0].candidateEle).toBe(40);

    const html = renderToStaticMarkup(
      React.createElement(ElevationComparisonChart, {
        targetEvent,
        selectedRoute: route,
        unit: "km",
        hoveredNormDist: 50,
      })
    );

    expect(html).toContain("Elevation Profile Comparison");
    expect(html).toContain("Relative Gain/Loss");
    expect(html).toContain("Absolute Altitude");
    expect(html).toContain("Target Event");
    expect(html).toContain("Candidate Route");
    expect(html).toContain("recharts-responsive-container");
    expect(html).toContain("recharts-wrapper");
    // Recharts <Legend /> must not render extra SVG surfaces that shadow the main chart SVG
    expect(html).not.toContain("recharts-legend-wrapper");
    expect(html).not.toContain("recharts-legend-icon");
  });

  it("renders RouteResultsList metrics, unit toggle, Download GPX, empty state, and escapes XSS", () => {
    const xssRouteName = '<img src=x onerror=alert(1)>';
    const html = renderToStaticMarkup(
      React.createElement(RouteResultsList, {
        targetEvent: makeTargetEvent(),
        routes: [makeCandidateRoute({ name: xssRouteName })],
        warnings: ["Best-effort fallback <script>bad()</script>"],
        selectedRouteId: "route-1",
        onSelectRoute: vi.fn(),
        unit: "km",
        onUnitChange: vi.fn(),
        onDownloadGpx: vi.fn(),
      })
    );

    expect(html).toContain("Matching Routes");
    expect(html).toContain(">km</button>");
    expect(html).toContain(">mi</button>");
    expect(html).toContain("91%");
    expect(html).toContain("20.80 km");
    expect(html).toContain("(-1.4%)");
    expect(html).toContain("1h 42m");
    expect(html).toContain("Download GPX");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>bad()");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");

    const emptyHtml = renderToStaticMarkup(
      React.createElement(RouteResultsList, {
        targetEvent: makeTargetEvent(),
        routes: [],
        selectedRouteId: null,
        onSelectRoute: vi.fn(),
        unit: "mi",
        onUnitChange: vi.fn(),
        onDownloadGpx: vi.fn(),
      })
    );
    expect(emptyHtml).toContain("No matching nearby routes were found");
  });

  it("renders FindMyRouteApp initial layout cleanly without importing leaflet on server", () => {
    const html = renderToStaticMarkup(React.createElement(FindMyRouteApp));
    expect(html).toContain("Find My Route");
    expect(html).toContain("Upload File");
    expect(html).toContain("Paste Data");
    expect(html).toContain("Event URL");
    expect(html).toContain("Use My Location");
    expect(html).toContain("Starting location");
    expect(html).toContain("Set Location");
    expect(html).toContain("Route Type");
    expect(html).toContain("Find Matching Routes");
    expect(html).not.toContain('aria-label="Route map"');
  });

  it("renders RouteMap container when resolvedLocation is set even before route generation", () => {
    const html = renderToStaticMarkup(
      React.createElement(FindMyRouteApp, {
        initialResolvedLocation: {
          lat: 42.355,
          lon: -71.0656,
          displayName: "42.35500, -71.06560",
          provider: "coordinates",
        },
      })
    );
    expect(html).toContain('aria-label="Route map"');
    expect(html).toContain("Loading interactive route map");
    expect(html).not.toContain('aria-label="Route results"');
    expect(html).not.toContain("Elevation Profile Comparison");
  });

  it("renders noValidate on EventInputPanel URL and paste forms for custom alert validation", () => {
    const urlHtml = renderToStaticMarkup(
      React.createElement(EventInputPanel, {
        targetEvent: null,
        unit: "km",
        onEventImported: vi.fn(),
        initialTab: "url",
      })
    );
    expect(urlHtml).toContain('id="panel-url"');
    expect(urlHtml).toContain('noValidate=""');

    const pasteHtml = renderToStaticMarkup(
      React.createElement(EventInputPanel, {
        targetEvent: null,
        unit: "km",
        onEventImported: vi.fn(),
        initialTab: "paste",
      })
    );
    expect(pasteHtml).toContain('id="panel-paste"');
    expect(pasteHtml).toContain('noValidate=""');
  });

  it("renders Elevation Image tab controls, paste zone, and image source badge cleanly", () => {
    const imageTabHtml = renderToStaticMarkup(
      React.createElement(EventInputPanel, {
        targetEvent: makeTargetEvent({
          name: "Vermont 10 Miler",
          sourceType: "image",
          sourceUrl: undefined,
          isEstimated: true,
          warnings: [
            "Imputed approximate elevation profile from chart image (1-mile interval sampling with between-mile estimation).",
          ],
        }),
        unit: "mi",
        onEventImported: vi.fn(),
        initialTab: "image",
      })
    );

    expect(imageTabHtml).toContain("Elevation Image");
    expect(imageTabHtml).toContain('id="panel-image"');
    expect(imageTabHtml).toContain('id="event-image-input"');
    expect(imageTabHtml).toContain('id="image-paste-zone"');
    expect(imageTabHtml).toContain("Paste from Clipboard");
    expect(imageTabHtml).toContain("Estimated Profile");
    expect(imageTabHtml).toContain(">image</span>");
  });
});

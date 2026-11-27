import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearGeocoderCache,
  geocodeLocation,
  GeoServiceError,
  NOMINATIM_USER_AGENT,
  parseCoordinateQuery,
  resetNominatimThrottle,
} from "@/lib/geo/geocoder";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("geo/geocoder", () => {
  beforeEach(() => {
    clearGeocoderCache();
    resetNominatimThrottle();
  });

  it("parses direct lat, lon coordinates with zero network calls", async () => {
    const fetchSpy = vi.fn<typeof fetch>();

    const comma = await geocodeLocation("42.3551, -71.0656", {
      fetchFn: fetchSpy,
    });
    expect(comma).toEqual([
      {
        lat: 42.3551,
        lon: -71.0656,
        displayName: "42.35510, -71.06560",
        provider: "coordinates",
      },
    ]);

    const spaceDecimal = parseCoordinateQuery("  (43.6242 -72.5185) ");
    expect(spaceDecimal?.[0].provider).toBe("coordinates");
    expect(spaceDecimal?.[0].lat).toBe(43.6242);

    // Pure integers without comma should fall through to place search
    expect(parseCoordinateQuery("100 200")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects out-of-range coordinates with 400 INVALID_COORDINATES", async () => {
    await expect(geocodeLocation("95.0, -71.0656")).rejects.toMatchObject({
      code: "INVALID_COORDINATES",
      status: 400,
    });
    await expect(geocodeLocation("42.35, 190.5")).rejects.toMatchObject({
      code: "INVALID_COORDINATES",
      status: 400,
    });
  });

  it("validates empty or overly long queries", async () => {
    await expect(geocodeLocation("   ")).rejects.toMatchObject({
      code: "INVALID_INPUT",
      status: 400,
    });
    await expect(geocodeLocation("a".repeat(301))).rejects.toMatchObject({
      code: "INVALID_INPUT",
      status: 400,
    });
  });

  it("queries Photon first, parses [lon, lat] GeoJSON, and caches results", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { coordinates: [-72.5189791, 43.6247646] },
            properties: {
              name: "Woodstock",
              city: "Woodstock",
              state: "Vermont",
              country: "United States",
            },
          },
        ],
      })
    );

    const first = await geocodeLocation("Woodstock, VT", {
      fetchFn: fetchMock,
    });
    expect(first).toHaveLength(1);
    expect(first[0]).toEqual({
      lat: 43.6247646,
      lon: -72.5189791,
      displayName: "Woodstock, Vermont, United States",
      provider: "photon",
    });

    // Second call hits in-memory cache
    const second = await geocodeLocation("  woodstock,   vt ", {
      fetchFn: fetchMock,
    });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to Nominatim when Photon errors or returns empty, sending User-Agent and throttling", async () => {
    let clock = 10_000;
    const sleeps: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("photon.komoot.io")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBe(NOMINATIM_USER_AGENT);
      return jsonResponse([
        {
          lat: "42.3520635",
          lon: "-71.0653398",
          display_name: "100 Boylston Street, Boston, MA",
        },
      ]);
    });

    const res1 = await geocodeLocation("100 Boylston St, Boston, MA", {
      fetchFn: fetchMock,
      bypassCache: true,
      nowFn: () => clock,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    expect(res1[0]).toEqual({
      lat: 42.3520635,
      lon: -71.0653398,
      displayName: "100 Boylston Street, Boston, MA",
      provider: "nominatim",
    });

    // Advance clock only 200ms before second Nominatim request -> throttle must sleep >= 850ms
    clock += 200;
    await geocodeLocation("200 Boylston St, Boston, MA", {
      fetchFn: fetchMock,
      bypassCache: true,
      nowFn: () => clock,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(850);
  });

  it("throws 404 LOCATION_NOT_FOUND when providers succeed with zero results and 502 GEOCODER_UNAVAILABLE when all fail", async () => {
    const emptyFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("photon.komoot.io")) {
        return jsonResponse({ type: "FeatureCollection", features: [] });
      }
      return jsonResponse([]);
    });

    await expect(
      geocodeLocation("Atlantis Nowhere XYZ", {
        fetchFn: emptyFetch,
        sleepFn: async () => {},
      })
    ).rejects.toMatchObject({
      code: "LOCATION_NOT_FOUND",
      status: 404,
    });

    const failingFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("ECONNREFUSED"));

    try {
      await geocodeLocation("Boston, MA", {
        fetchFn: failingFetch,
        bypassCache: true,
        sleepFn: async () => {},
      });
      expect.unreachable("Should throw GEOCODER_UNAVAILABLE");
    } catch (err) {
      expect(err).toBeInstanceOf(GeoServiceError);
      expect((err as GeoServiceError).code).toBe("GEOCODER_UNAVAILABLE");
      expect((err as GeoServiceError).status).toBe(502);
    }
  });

  it("does not reflect raw XSS query strings in 404 LOCATION_NOT_FOUND and returns 502 when Photon returns [] and Nominatim fails", async () => {
    const emptyFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("photon.komoot.io")) {
        return jsonResponse({ type: "FeatureCollection", features: [] });
      }
      return jsonResponse([]);
    });

    const xssPayload = "<script>alert(1)</script>";
    try {
      await geocodeLocation(xssPayload, {
        fetchFn: emptyFetch,
        bypassCache: true,
        sleepFn: async () => {},
      });
      expect.unreachable("Should throw LOCATION_NOT_FOUND");
    } catch (err) {
      expect(err).toBeInstanceOf(GeoServiceError);
      const geoErr = err as GeoServiceError;
      expect(geoErr.code).toBe("LOCATION_NOT_FOUND");
      expect(geoErr.status).toBe(404);
      expect(geoErr.message).not.toContain(xssPayload);
      expect(geoErr.message).not.toContain("<script>");
    }

    // Photon returns [] and Nominatim returns 503 -> must return 502 GEOCODER_UNAVAILABLE, not 404
    const photonEmptyNominatimDown = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("photon.komoot.io")) {
        return jsonResponse({ type: "FeatureCollection", features: [] });
      }
      return jsonResponse({ error: "overloaded" }, 503);
    });

    await expect(
      geocodeLocation("Atlantis Fallback Fail", {
        fetchFn: photonEmptyNominatimDown,
        bypassCache: true,
        sleepFn: async () => {},
      })
    ).rejects.toMatchObject({
      code: "GEOCODER_UNAVAILABLE",
      status: 502,
    });
  });

  it("retries Nominatim once on transient timeout and succeeds with 404 LOCATION_NOT_FOUND", async () => {
    let nominatimCalls = 0;
    const timeoutThenEmptyFetch = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("photon.komoot.io")) {
        return jsonResponse({ type: "FeatureCollection", features: [] });
      }
      nominatimCalls++;
      if (nominatimCalls === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return jsonResponse([]);
    });

    await expect(
      geocodeLocation("Transient Timeout Gibberish", {
        fetchFn: timeoutThenEmptyFetch,
        bypassCache: true,
        timeoutMs: 30,
        sleepFn: async () => {},
      })
    ).rejects.toMatchObject({
      code: "LOCATION_NOT_FOUND",
      status: 404,
    });
    expect(nominatimCalls).toBe(2);
  });
});

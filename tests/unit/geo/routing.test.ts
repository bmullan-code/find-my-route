import zlib from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearElevationCache,
  decodePolyline6,
  decodeTerrariumPng,
  fetchDemElevations,
  fetchOpenMeteoElevations,
  latLonToTerrariumTilePixel,
  resetDemThrottles,
  resetProviderCooldowns,
  routeAndEnrich,
  routeWithBRouter,
  routeWithFossgisOsrm,
  routeWithValhalla,
  sampleTerrariumElevation,
} from "@/lib/geo/routing";
import { GeoServiceError } from "@/lib/geo/geocoder";

function encodePolyline6(coords: Array<{ lat: number; lon: number }>): string {
  let prevLat = 0;
  let prevLon = 0;
  let out = "";

  const encodeValue = (v: number): void => {
    let shifted = v < 0 ? ~(v << 1) : v << 1;
    while (shifted >= 0x20) {
      out += String.fromCharCode((0x20 | (shifted & 0x1f)) + 63);
      shifted >>= 5;
    }
    out += String.fromCharCode(shifted + 63);
  };

  for (const pt of coords) {
    const latE6 = Math.round(pt.lat * 1e6);
    const lonE6 = Math.round(pt.lon * 1e6);
    encodeValue(latE6 - prevLat);
    encodeValue(lonE6 - prevLon);
    prevLat = latE6;
    prevLon = lonE6;
  }

  return out;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildTestTerrariumPng(opts: {
  width?: number;
  height?: number;
  colorType?: 2 | 6;
  interlace?: 0 | 1;
  filterType?: 0 | 1 | 2 | 3 | 4;
  pixelFn?: (x: number, y: number) => [number, number, number, number?];
}): Buffer {
  const width = opts.width ?? 256;
  const height = opts.height ?? 256;
  const colorType = opts.colorType ?? 2;
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const filterType = opts.filterType ?? 0;

  const pixels = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = opts.pixelFn ? opts.pixelFn(x, y) : [128, 200, 0, 255];
      const idx = (y * width + x) * channels;
      pixels[idx] = r & 0xff;
      pixels[idx + 1] = g & 0xff;
      pixels[idx + 2] = b & 0xff;
      if (channels === 4) {
        pixels[idx + 3] = a & 0xff;
      }
    }
  }

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  const scanlines = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rawRow = y * (1 + stride);
    const pxRow = y * stride;
    scanlines[rawRow] = filterType;
    for (let i = 0; i < stride; i++) {
      const x = pixels[pxRow + i];
      const a = i >= channels ? pixels[pxRow + i - channels] : 0;
      const b = y > 0 ? pixels[pxRow - stride + i] : 0;
      const c = y > 0 && i >= channels ? pixels[pxRow - stride + i - channels] : 0;
      let filtered: number;
      if (filterType === 1) filtered = (x - a) & 0xff;
      else if (filterType === 2) filtered = (x - b) & 0xff;
      else if (filterType === 3) filtered = (x - ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) filtered = (x - paeth(a, b, c)) & 0xff;
      else filtered = x;
      scanlines[rawRow + 1 + i] = filtered;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filterMethod
  ihdr[12] = opts.interlace ?? 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", zlib.deflateSync(scanlines)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function elevationToTerrariumRgb(eleMeters: number): [number, number, number] {
  const v = eleMeters + 32768;
  const r = Math.floor(v / 256);
  const rem = v - r * 256;
  const g = Math.floor(rem);
  const b = Math.round((rem - g) * 256) & 0xff;
  return [r, g, b];
}

describe("geo/routing", () => {
  beforeEach(() => {
    resetProviderCooldowns();
    clearElevationCache();
    resetDemThrottles();
  });
  it("decodes polyline6 with 1e-6 precision and rejects truncated payloads", () => {
    const original = [
      { lat: 42.355149, lon: -71.065628 },
      { lat: 42.360012, lon: -71.060123 },
      { lat: 42.355149, lon: -71.065628 },
    ];
    const encoded = encodePolyline6(original);
    const decoded = decodePolyline6(encoded);

    expect(decoded).toHaveLength(3);
    expect(decoded[0].lat).toBeCloseTo(original[0].lat, 6);
    expect(decoded[0].lon).toBeCloseTo(original[0].lon, 6);
    expect(decoded[1].lat).toBeCloseTo(original[1].lat, 6);
    expect(decoded[1].lon).toBeCloseTo(original[1].lon, 6);

    expect(decodePolyline6("")).toEqual([]);
    expect(() => decodePolyline6(encoded.slice(0, encoded.length - 2))).toThrow(
      GeoServiceError
    );
  });

  it("chunks Open-Meteo Elevation strictly <= 100 coordinates per request and interpolates nulls", async () => {
    const pts = Array.from({ length: 205 }, (_, i) => ({
      lat: 43.6 + i * 0.0005,
      lon: -72.5,
    }));

    const batchSizes: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const parsed = new URL(String(url));
      const lats = parsed.searchParams.get("latitude")?.split(",") ?? [];
      batchSizes.push(lats.length);
      const elevation = lats.map((_, idx) =>
        batchSizes.length === 1 && idx === 2 ? null : 100 + idx
      );
      return jsonResponse({ elevation });
    });

    const elevations = await fetchOpenMeteoElevations(pts, {
      fetchFn: fetchMock,
    });

    expect(batchSizes).toEqual([100, 100, 5]);
    expect(elevations).toHaveLength(205);
    expect(elevations[2]).toBe(102); // interpolated between 101 and 103
  });

  it("routes loop via Valhalla pedestrian (through intermediates) + /height WITHOUT resample_distance", async () => {
    const loopCoords = [
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.36, lon: -71.06 },
      { lat: 42.36, lon: -71.07 },
      { lat: 42.3551, lon: -71.0656 },
    ];
    const encoded = encodePolyline6(loopCoords);
    let capturedRouteBody: Record<string, unknown> | null = null;
    let capturedHeightBody: Record<string, unknown> | null = null;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/route")) {
        capturedRouteBody = JSON.parse(String(init?.body));
        return jsonResponse({
          trip: {
            summary: { length: 2.67, time: 1936 },
            legs: [{ shape: encoded }],
          },
        });
      }
      if (urlStr.endsWith("/height")) {
        capturedHeightBody = JSON.parse(String(init?.body));
        return jsonResponse({
          range_height: [
            [0, 10],
            [900, 22],
            [1800, 18],
            [2670, 10],
          ],
        });
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const res = await routeWithValhalla(
      loopCoords,
      { isOutAndBack: false, useHills: 0.7 },
      { fetchFn: fetchMock }
    );

    expect(res.routingProvider).toBe("valhalla");
    expect(res.elevationProvider).toBe("valhalla-height");
    expect(res.distanceMeters).toBe(2670);
    expect(res.coordinates.map((c) => c.ele)).toEqual([10, 22, 18, 10]);

    // Verify break -> through -> through -> break for loops
    const locs = (capturedRouteBody as { locations: Array<{ type: string }> } | null)
      ?.locations;
    expect(locs?.map((l) => l.type)).toEqual([
      "break",
      "through",
      "through",
      "break",
    ]);

    // CRITICAL: verify resample_distance is NOT passed to /height
    expect(capturedHeightBody).not.toHaveProperty("resample_distance");
    expect(capturedHeightBody).toHaveProperty("encoded_polyline", encoded);
    expect(capturedHeightBody).toHaveProperty("range", true);
  });

  it("stitches multi-leg Valhalla out-and-back routes with boundary deduplication and shape /height", async () => {
    const leg1 = encodePolyline6([
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.365, lon: -71.055 },
    ]);
    const leg2 = encodePolyline6([
      { lat: 42.365, lon: -71.055 }, // duplicate boundary point
      { lat: 42.3551, lon: -71.0656 },
    ]);

    let capturedRouteBody: Record<string, unknown> | null = null;
    let capturedHeightBody: Record<string, unknown> | null = null;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/route")) {
        capturedRouteBody = JSON.parse(String(init?.body));
        return jsonResponse({
          trip: {
            summary: { length: 3.22, time: 2300 },
            legs: [{ shape: leg1 }, { shape: leg2 }],
          },
        });
      }
      if (urlStr.endsWith("/height")) {
        capturedHeightBody = JSON.parse(String(init?.body));
        return jsonResponse({
          range_height: [
            [0, 12],
            [1610, 45],
            [3220, 12],
          ],
        });
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const res = await routeWithValhalla(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.365, lon: -71.055 },
        { lat: 42.3551, lon: -71.0656 },
      ],
      { isOutAndBack: true },
      { fetchFn: fetchMock }
    );

    const locs = (capturedRouteBody as { locations: Array<{ type: string }> } | null)
      ?.locations;
    expect(locs?.map((l) => l.type)).toEqual(["break", "break", "break"]);
    expect(res.coordinates).toHaveLength(3); // 4 raw leg pts -> 3 deduplicated
    expect(capturedHeightBody).toHaveProperty("shape");
    expect(capturedHeightBody).not.toHaveProperty("resample_distance");
  });

  it("routes with BRouter using valid hiking-mountain profile and 3D GeoJSON coordinates", async () => {
    let requestedUrl = "";
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      requestedUrl = String(url);
      return jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [-71.0656, 42.3551, 13],
                [-71.06, 42.36, 25],
                [-71.0656, 42.3551, 13],
              ],
            },
            properties: {
              "track-length": "2788",
              "total-time": "2025",
            },
          },
        ],
      });
    });

    const res = await routeWithBRouter(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
        { lat: 42.3551, lon: -71.0656 },
      ],
      { bRouterProfile: "hiking-mountain", alternativeIdx: 1 },
      { fetchFn: fetchMock }
    );

    expect(requestedUrl).toContain("profile=hiking-mountain");
    expect(requestedUrl).toContain("alternativeidx=1");
    expect(res.routingProvider).toBe("brouter");
    expect(res.elevationProvider).toBe("brouter");
    expect(res.distanceMeters).toBe(2788);
    expect(res.durationSeconds).toBe(2025);
    expect(res.coordinates.map((c) => c.ele)).toEqual([13, 25, 13]);
  });

  it("falls back through Valhalla -> BRouter -> FOSSGIS OSRM Foot + Open-Meteo", async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      urls.push(u);
      if (u.includes("valhalla1.openstreetmap.de")) {
        return jsonResponse({ error: "busy" }, 503);
      }
      if (u.includes("brouter.de")) {
        return new Response("server overloaded", { status: 503 });
      }
      if (u.includes("routing.openstreetmap.de/routed-foot")) {
        return jsonResponse({
          code: "Ok",
          routes: [
            {
              distance: 2669.5,
              duration: 2137.3,
              geometry: {
                coordinates: [
                  [-71.0656, 42.3551],
                  [-71.06, 42.36],
                  [-71.0656, 42.3551],
                ],
              },
            },
          ],
        });
      }
      if (u.includes("api.open-meteo.com/v1/elevation")) {
        return jsonResponse({ elevation: [10, 28, 10] });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const directOsrm = await routeWithFossgisOsrm(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
      ],
      { fetchFn: fetchMock }
    );
    expect(directOsrm.routingProvider).toBe("fossgis-osrm");
    expect(directOsrm.elevationProvider).toBe("open-meteo");

    urls.length = 0;
    const res = await routeAndEnrich(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
        { lat: 42.3551, lon: -71.0656 },
      ],
      {},
      { fetchFn: fetchMock }
    );

    expect(urls.some((u) => u.includes("valhalla1.openstreetmap.de"))).toBe(true);
    expect(urls.some((u) => u.includes("brouter.de"))).toBe(true);
    expect(urls.some((u) => u.includes("routing.openstreetmap.de/routed-foot"))).toBe(
      true
    );
    expect(urls.some((u) => u.includes("api.open-meteo.com"))).toBe(true);
    expect(res.routingProvider).toBe("fossgis-osrm");
    expect(res.elevationProvider).toBe("open-meteo");
    expect(res.coordinates[2].distMeters).toBeGreaterThan(0);
  });

  it("classifies OSRM InvalidOptions/InvalidQuery, <=10m degenerate routes, and >2000m start-snap routes as 422 ROUTING_UNROUTABLE", async () => {
    const waypoints = [
      { lat: 0, lon: 0 },
      { lat: 0.02, lon: 0.02 },
      { lat: 0, lon: 0 },
    ];

    // 1. OSRM HTTP 200 InvalidOptions (Null Island) and InvalidQuery
    for (const code of ["InvalidOptions", "InvalidQuery"]) {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        jsonResponse({ message: `OSRM ${code}`, code }, 200)
      );
      await expect(
        routeWithFossgisOsrm(waypoints, { fetchFn: fetchMock })
      ).rejects.toMatchObject({
        code: "ROUTING_UNROUTABLE",
        status: 422,
      });
    }

    // 2. OSRM HTTP 400 InvalidOptions / InvalidQuery
    const osrm400Fetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ message: "InvalidQuery", code: "InvalidQuery" }, 400)
    );
    await expect(
      routeWithFossgisOsrm(waypoints, { fetchFn: osrm400Fetch })
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // 3. OSRM (89.9, 0) Svalbard 1216 km snap + 0m degenerate route (must NOT call Open-Meteo)
    const polarFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("open-meteo.com")) {
        throw new Error("Should not call Open-Meteo for unroutable geometry");
      }
      return jsonResponse({
        code: "Ok",
        routes: [
          {
            distance: 0,
            duration: 0,
            geometry: {
              coordinates: [
                [11.477983, 78.972536],
                [11.477983, 78.972536],
                [11.477983, 78.972536],
              ],
            },
          },
        ],
      });
    });
    await expect(
      routeWithFossgisOsrm(
        [
          { lat: 89.9, lon: 0 },
          { lat: 89.91, lon: 0.01 },
          { lat: 89.9, lon: 0 },
        ],
        { fetchFn: polarFetch }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // 4. OSRM <= 10m degenerate route near start
    const tinyOsrmFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        code: "Ok",
        routes: [
          {
            distance: 5,
            duration: 4,
            geometry: {
              coordinates: [
                [-71.0656, 42.3551],
                [-71.06558, 42.35512],
              ],
            },
          },
        ],
      })
    );
    await expect(
      routeWithFossgisOsrm(
        [
          { lat: 42.3551, lon: -71.0656 },
          { lat: 42.36, lon: -71.06 },
        ],
        { fetchFn: tinyOsrmFetch }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // 5. Valhalla >2000m start snap and <=10m degenerate route
    const farStartEncoded = encodePolyline6([
      { lat: 42.4, lon: -71.0656 }, // ~5 km north of start
      { lat: 42.41, lon: -71.0656 },
    ]);
    const valhallaFarSnapFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        trip: {
          summary: { length: 2.0, time: 1400 },
          legs: [{ shape: farStartEncoded }],
        },
      })
    );
    await expect(
      routeWithValhalla(
        [
          { lat: 42.3551, lon: -71.0656 },
          { lat: 42.36, lon: -71.06 },
        ],
        {},
        { fetchFn: valhallaFarSnapFetch }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    const tinyValhallaEncoded = encodePolyline6([
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.35512, lon: -71.0656 },
    ]);
    const valhallaTinyFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        trip: {
          summary: { length: 0.005, time: 4 },
          legs: [{ shape: tinyValhallaEncoded }],
        },
      })
    );
    await expect(
      routeWithValhalla(
        [
          { lat: 42.3551, lon: -71.0656 },
          { lat: 42.36, lon: -71.06 },
        ],
        {},
        { fetchFn: valhallaTinyFetch }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // 6. BRouter >2000m start snap and <=10m degenerate route
    const brouterFarSnapFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [-71.0656, 42.42, 10],
                [-71.06, 42.43, 20],
              ],
            },
            properties: { "track-length": "2500", "total-time": "1800" },
          },
        ],
      })
    );
    await expect(
      routeWithBRouter(
        [
          { lat: 42.3551, lon: -71.0656 },
          { lat: 42.36, lon: -71.06 },
        ],
        {},
        { fetchFn: brouterFarSnapFetch }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    const brouterTinyFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [-71.0656, 42.3551, 10],
                [-71.06561, 42.35511, 10],
              ],
            },
            properties: { "track-length": "3", "total-time": "2" },
          },
        ],
      })
    );
    await expect(
      routeWithBRouter(
        [
          { lat: 42.3551, lon: -71.0656 },
          { lat: 42.36, lon: -71.06 },
        ],
        {},
        { fetchFn: brouterTinyFetch }
      )
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // 7. routeAndEnrich preserves ROUTING_UNROUTABLE when all 3 providers report unroutable
    const allUnroutableFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("valhalla1.openstreetmap.de")) {
        return jsonResponse(
          { error_code: 171, error: "No suitable edges near location" },
          400
        );
      }
      if (u.includes("brouter.de")) {
        return new Response("datafile E0_N0.rd5 not found", { status: 400 });
      }
      return jsonResponse({ message: "Welcome to Null Island", code: "InvalidOptions" });
    });
    await expect(
      routeAndEnrich(waypoints, {}, { fetchFn: allUnroutableFetch })
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });
  });

  it("classifies BRouter HTTP 500 unroutable errors and Valhalla 170/442 errors as 422 ROUTING_UNROUTABLE, and guards summary.time === 0", async () => {
    const waypoints = [
      { lat: 24.5551, lon: -81.78 },
      { lat: 24.6, lon: -81.75 },
    ];

    // 1. BRouter HTTP 500 "position not mapped in existing datafile" -> 422 ROUTING_UNROUTABLE
    const brouter500Fetch = vi.fn<typeof fetch>(
      async () =>
        new Response("position not mapped in existing datafile", { status: 500 })
    );
    await expect(
      routeWithBRouter(waypoints, {}, { fetchFn: brouter500Fetch })
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // 2. BRouter HTTP 503 overload remains 502 ROUTING_UNAVAILABLE
    const brouter503Fetch = vi.fn<typeof fetch>(
      async () => new Response("server overloaded", { status: 503 })
    );
    await expect(
      routeWithBRouter(waypoints, {}, { fetchFn: brouter503Fetch })
    ).rejects.toMatchObject({
      code: "ROUTING_UNAVAILABLE",
      status: 502,
    });

    // 3. Valhalla error_code 170 and 442 -> 422 ROUTING_UNROUTABLE
    for (const errPayload of [
      { error_code: 170, error: "No route found" },
      { error_code: 442, error: "No path could be found for input" },
    ]) {
      const valhallaErrFetch = vi.fn<typeof fetch>(async () =>
        jsonResponse(errPayload, 400)
      );
      await expect(
        routeWithValhalla(waypoints, {}, { fetchFn: valhallaErrFetch })
      ).rejects.toMatchObject({
        code: "ROUTING_UNROUTABLE",
        status: 422,
      });
    }

    // 4. Valhalla summary.time === 0 falls back to distanceMeters / 1.35 instead of 0
    const bostonWaypoints = [
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.36, lon: -71.06 },
    ];
    const encoded = encodePolyline6(bostonWaypoints);
    const valhallaZeroTimeFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/route")) {
        return jsonResponse({
          trip: {
            summary: { length: 1.35, time: 0 },
            legs: [{ shape: encoded }],
          },
        });
      }
      return jsonResponse({
        range_height: [
          [0, 10],
          [1350, 20],
        ],
      });
    });

    const zeroTimeRes = await routeWithValhalla(
      bostonWaypoints,
      {},
      { fetchFn: valhallaZeroTimeFetch }
    );
    expect(zeroTimeRes.durationSeconds).toBeCloseTo(1350 / 1.35, 1);
  });

  it("decodes Terrarium RGB & RGBA PNGs across filters 0..4, samples bilinearly, and rejects corrupt/unsupported PNGs", () => {
    const targetRgb = elevationToTerrariumRgb(214.25);
    for (const filterType of [0, 1, 2, 3, 4] as const) {
      for (const colorType of [2, 6] as const) {
        const png = buildTestTerrariumPng({
          colorType,
          filterType,
          pixelFn: (x, y) => {
            if (x === 0 && y === 0) return [targetRgb[0], targetRgb[1], targetRgb[2], 255];
            const [r, g, b] = elevationToTerrariumRgb(100 + (x % 10) + (y % 5));
            return [r, g, b, 255];
          },
        });
        const decoded = decodeTerrariumPng(png);
        expect(decoded.width).toBe(256);
        expect(decoded.height).toBe(256);
        expect(decoded.channels).toBe(colorType === 6 ? 4 : 3);
        expect(sampleTerrariumElevation(decoded, 0.5, 0.5)).toBeCloseTo(214.25, 2);
      }
    }

    // Verify bilinear interpolation & edge clamping
    const gradientPng = buildTestTerrariumPng({
      colorType: 2,
      filterType: 4,
      pixelFn: (x, y) => elevationToTerrariumRgb(100 + x * 2 + y * 4),
    });
    const gradTile = decodeTerrariumPng(gradientPng);
    // At pixel center (1.5, 1.5), ele = 100 + 1*2 + 1*4 = 106
    expect(sampleTerrariumElevation(gradTile, 1.5, 1.5)).toBeCloseTo(106, 2);
    // Halfway between (0,0)=100 and (1,0)=102 at (1.0, 0.5) => 101
    expect(sampleTerrariumElevation(gradTile, 1.0, 0.5)).toBeCloseTo(101, 2);
    // Clamped edges: (0, 0) and (255.9, 255.9)
    expect(sampleTerrariumElevation(gradTile, 0, 0)).toBeCloseTo(100, 2);
    expect(sampleTerrariumElevation(gradTile, 255.9, 255.9)).toBeCloseTo(
      100 + 255 * 2 + 255 * 4,
      2
    );

    // Reject corrupt / invalid PNGs cleanly
    expect(() => decodeTerrariumPng(Buffer.from("not-a-png"))).toThrow(GeoServiceError);
    expect(() =>
      decodeTerrariumPng(buildTestTerrariumPng({ interlace: 1 }))
    ).toThrow(GeoServiceError);
    const validPng = buildTestTerrariumPng({});
    expect(() => decodeTerrariumPng(validPng.subarray(0, 40))).toThrow(GeoServiceError);
  });

  it("caches and deduplicates concurrent Terrarium tiles and quantized grid cells when useCache is true", async () => {
    const png = buildTestTerrariumPng({
      pixelFn: () => elevationToTerrariumRgb(321.5),
    });
    let tileFetches = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("api.open-meteo.com")) {
        return jsonResponse({ error: true, reason: "Daily limit" }, 429);
      }
      if (u.includes("s3.amazonaws.com/elevation-tiles-prod/terrarium")) {
        tileFetches++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(new Uint8Array(png), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const p1 = { lat: 43.6242, lon: -72.5185 };
    const p2 = { lat: 43.62425, lon: -72.51852 }; // within 0.0004° grid cell of p1
    const p3 = { lat: 43.628, lon: -72.515 }; // same z=13 tile, different grid cell

    const [res1, res2] = await Promise.all([
      fetchDemElevations([p1], {
        fetchFn: fetchMock,
        useCache: true,
        useCircuitBreaker: true,
        skipValhallaHeight: true,
      }),
      fetchDemElevations([p3], {
        fetchFn: fetchMock,
        useCache: true,
        useCircuitBreaker: true,
        skipValhallaHeight: true,
      }),
    ]);

    expect(res1.elevationProvider).toBe("aws-terrarium");
    expect(res2.elevationProvider).toBe("aws-terrarium");
    expect(res1.elevations[0]).toBeCloseTo(321.5, 2);
    expect(tileFetches).toBe(1); // concurrent tile request deduplicated!

    // Nearby p2 hits quantized grid cache with 0 remote calls
    const res3 = await fetchDemElevations([p2], {
      fetchFn: fetchMock,
      useCache: true,
      useCircuitBreaker: true,
      skipValhallaHeight: true,
    });
    expect(res3.elevationProvider).toBe("aws-terrarium");
    expect(res3.elevations[0]).toBeCloseTo(321.5, 2);
    expect(tileFetches).toBe(1);
  });

  it("falls back across DEM tiers (Open-Meteo 429 -> AWS Terrarium -> OpenTopoData) and caps sampled points at <=100 for OpenTopoData", async () => {
    const terrariumPng = buildTestTerrariumPng({
      pixelFn: () => elevationToTerrariumRgb(215),
    });

    // 1. Open-Meteo 429 -> AWS Terrarium 200 in routeWithFossgisOsrm
    const fossgisTerrariumFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("routed-foot")) {
        return jsonResponse({
          code: "Ok",
          routes: [
            {
              distance: 1500,
              duration: 1100,
              geometry: {
                coordinates: [
                  [-72.5185, 43.6242],
                  [-72.51, 43.628],
                ],
              },
            },
          ],
        });
      }
      if (u.includes("api.open-meteo.com")) {
        return new Response(
          JSON.stringify({ error: true, reason: "Daily API request limit exceeded." }),
          { status: 429, headers: { "Retry-After": "1800" } }
        );
      }
      if (u.includes("s3.amazonaws.com/elevation-tiles-prod/terrarium")) {
        return new Response(new Uint8Array(terrariumPng), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const terrariumRoute = await routeWithFossgisOsrm(
      [
        { lat: 43.6242, lon: -72.5185 },
        { lat: 43.628, lon: -72.51 },
      ],
      { fetchFn: fossgisTerrariumFetch }
    );
    expect(terrariumRoute.routingProvider).toBe("fossgis-osrm");
    expect(terrariumRoute.elevationProvider).toBe("aws-terrarium");
    expect(terrariumRoute.coordinates[0].ele).toBeCloseTo(215, 2);

    // 2. Open-Meteo 429 -> Terrarium 503 -> OpenTopoData 200, and verify <=100-pt cap when both in cooldown
    resetProviderCooldowns();
    let openTopoPayloadLen = 0;
    const denseCoords = Array.from({ length: 180 }, (_, i) => [
      -72.5185 + i * 0.0001,
      43.6242 + i * 0.0001,
    ]);

    const topoFallbackFetch = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.includes("routed-foot")) {
        return jsonResponse({
          code: "Ok",
          routes: [
            {
              distance: 2500,
              duration: 1800,
              geometry: { coordinates: denseCoords },
            },
          ],
        });
      }
      if (u.includes("api.open-meteo.com")) {
        return jsonResponse({ error: true, reason: "Daily limit" }, 429);
      }
      if (u.includes("s3.amazonaws.com/elevation-tiles-prod/terrarium")) {
        return new Response("s3 error", { status: 503 });
      }
      if (u.includes("api.opentopodata.org/v1/mapzen")) {
        const body = JSON.parse(String(init?.body)) as { locations: string };
        const pts = body.locations.split("|");
        openTopoPayloadLen = pts.length;
        return jsonResponse({
          status: "OK",
          results: pts.map((_, idx) => ({ elevation: 200 + idx })),
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    // First call trips open-meteo and aws-terrarium cooldowns, then succeeds via opentopodata
    const resA = await routeWithFossgisOsrm(
      [
        { lat: 43.6242, lon: -72.5185 },
        { lat: 43.642, lon: -72.501 },
      ],
      { fetchFn: topoFallbackFetch, useCircuitBreaker: true }
    );
    expect(resA.elevationProvider).toBe("opentopodata");
    expect(resA.coordinates).toHaveLength(180);

    // Second call sees open-meteo & aws-terrarium in cooldown -> caps sampled points at 100
    openTopoPayloadLen = 0;
    const resB = await routeWithFossgisOsrm(
      [
        { lat: 43.6242, lon: -72.5185 },
        { lat: 43.642, lon: -72.501 },
      ],
      { fetchFn: topoFallbackFetch, useCircuitBreaker: true }
    );
    expect(resB.elevationProvider).toBe("opentopodata");
    expect(openTopoPayloadLen).toBe(100);

    // Also verify latLonToTerrariumTilePixel generates valid z=13 tile coordinates
    const tileInfo = latLonToTerrariumTilePixel(43.6242, -72.5185, 13);
    expect(tileInfo.tileX).toBeGreaterThan(0);
    expect(tileInfo.tileY).toBeGreaterThan(0);
  });

  it("falls back to brouter.m11n.de mirror on 403 and tracks independent mirror cooldowns", async () => {
    const calledHosts: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const u = new URL(String(url));
      calledHosts.push(u.hostname);
      if (u.hostname === "brouter.de") {
        return new Response("Please, retry later!", { status: 403 });
      }
      if (u.hostname === "brouter.m11n.de") {
        return jsonResponse({
          type: "FeatureCollection",
          features: [
            {
              geometry: {
                type: "LineString",
                coordinates: [
                  [-71.0656, 42.3551, 12],
                  [-71.06, 42.36, 22],
                ],
              },
              properties: { "track-length": "1200", "total-time": "900" },
            },
          ],
        });
      }
      throw new Error(`Unexpected host: ${u.hostname}`);
    });

    const res1 = await routeWithBRouter(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
      ],
      {},
      { fetchFn: fetchMock, useCircuitBreaker: true }
    );
    expect(res1.routingProvider).toBe("brouter");
    expect(res1.elevationProvider).toBe("brouter");
    expect(calledHosts).toEqual(["brouter.de", "brouter.m11n.de"]);

    // Second call skips cooled-down brouter.de and hits brouter.m11n.de directly
    calledHosts.length = 0;
    const res2 = await routeWithBRouter(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
      ],
      {},
      { fetchFn: fetchMock, useCircuitBreaker: true }
    );
    expect(res2.routingProvider).toBe("brouter");
    expect(calledHosts).toEqual(["brouter.m11n.de"]);

    // Guards BRouter INT32_MAX total-time sentinel (2147483647) -> falls back to pedestrian pace
    resetProviderCooldowns();
    const sentinelFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [-71.0656, 42.3551, 10],
                [-71.06, 42.36, 20],
              ],
            },
            properties: {
              "track-length": "20000",
              "total-time": "2147483647",
            },
          },
        ],
      })
    );
    const sentinelRes = await routeWithBRouter(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
      ],
      {},
      { fetchFn: sentinelFetch }
    );
    expect(sentinelRes.durationSeconds).toBeCloseTo(20000 / 1.35, 1);
  });

  it("trips cooldown on transient/rate-limit errors, skips cooled-down Valhalla, respects deadlineMs, and never trips on 422 ROUTING_UNROUTABLE", async () => {
    let now = 10_000;
    const calledUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      calledUrls.push(u);
      if (u.includes("valhalla1.openstreetmap.de")) {
        return jsonResponse({ error: "gateway timeout" }, 504);
      }
      if (u.includes("brouter.m11n.de") || u.includes("brouter.de")) {
        return jsonResponse({
          type: "FeatureCollection",
          features: [
            {
              geometry: {
                type: "LineString",
                coordinates: [
                  [-71.0656, 42.3551, 10],
                  [-71.06, 42.36, 18],
                ],
              },
              properties: { "track-length": "1100", "total-time": "800" },
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    await routeAndEnrich(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
      ],
      {},
      { fetchFn: fetchMock, useCircuitBreaker: true, nowFn: () => now }
    );
    expect(calledUrls.some((u) => u.includes("valhalla1"))).toBe(true);

    // Within 60s cooldown, Valhalla is skipped completely
    calledUrls.length = 0;
    now += 15_000;
    await routeAndEnrich(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
      ],
      {},
      { fetchFn: fetchMock, useCircuitBreaker: true, nowFn: () => now }
    );
    expect(calledUrls.some((u) => u.includes("valhalla1"))).toBe(false);

    // 422 ROUTING_UNROUTABLE must NOT trip cooldown
    resetProviderCooldowns();
    let valhalla422Calls = 0;
    const unroutableValhalla = vi.fn<typeof fetch>(async () => {
      valhalla422Calls++;
      return jsonResponse({ error_code: 171, error: "No suitable edges" }, 400);
    });
    for (let i = 0; i < 2; i++) {
      await expect(
        routeWithValhalla(
          [
            { lat: 0, lon: 0 },
            { lat: 0.01, lon: 0.01 },
          ],
          {},
          { fetchFn: unroutableValhalla, useCircuitBreaker: true, nowFn: () => now }
        )
      ).rejects.toMatchObject({ code: "ROUTING_UNROUTABLE", status: 422 });
    }
    expect(valhalla422Calls).toBe(2);

    // Exhausted deadlineMs aborts cleanly without network call
    let networkCalled = false;
    await expect(
      routeAndEnrich(
        [
          { lat: 42.3551, lon: -71.0656 },
          { lat: 42.36, lon: -71.06 },
        ],
        {},
        {
          fetchFn: async () => {
            networkCalled = true;
            return jsonResponse({});
          },
          nowFn: () => 5_000,
          deadlineMs: 5_000,
        }
      )
    ).rejects.toMatchObject({ code: "ROUTING_UNAVAILABLE", status: 502 });
    expect(networkCalled).toBe(false);
  });

  it("sanitizes unquoted Unicode infinity (∞) in BRouter GeoJSON responses while preserving string literals", async () => {
    const rawGeoJsonWithInfinity = `{
      "type": "FeatureCollection",
      "features": [{
        "geometry": {
          "type": "LineString",
          "coordinates": [[-71.0656, 42.3551, 10], [-71.0600, 42.3600, 18]]
        },
        "properties": {
          "track-length": "1200",
          "total-time": "800",
          "messages": [
            ["1127.396", ∞, -∞, "label:∞"]
          ]
        }
      }]
    }`;

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(rawGeoJsonWithInfinity, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const res = await routeWithBRouter(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
      ],
      {},
      { fetchFn: fetchMock }
    );
    expect(res.routingProvider).toBe("brouter");
    expect(res.distanceMeters).toBe(1200);
    expect(res.coordinates).toHaveLength(2);
  });

  it("classifies BRouter target island HTTP 400 and 1-point track-length=0 as 422 ROUTING_UNROUTABLE without tripping cooldown", async () => {
    const calledHosts: string[] = [];
    let callIdx = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const u = new URL(String(url));
      calledHosts.push(u.hostname);
      if (u.hostname === "brouter.de") {
        return new Response("Please, retry later!", { status: 403 });
      }
      callIdx++;
      if (callIdx === 1) {
        return new Response("target island detected for section 0\n", {
          status: 400,
        });
      }
      if (callIdx === 2) {
        return jsonResponse({
          type: "FeatureCollection",
          features: [
            {
              geometry: {
                type: "LineString",
                coordinates: [[-70.71813, 42.207942, 2.5]],
              },
              properties: { "track-length": "0", "total-time": "0" },
            },
          ],
        });
      }
      return jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [-71.0656, 42.3551, 10],
                [-71.06, 42.36, 15],
              ],
            },
            properties: { "track-length": "1200", "total-time": "800" },
          },
        ],
      });
    });

    const deps = { fetchFn: fetchMock, useCircuitBreaker: true };
    const waypoints = [
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.36, lon: -71.06 },
    ];

    await expect(routeWithBRouter(waypoints, {}, deps)).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });
    await expect(routeWithBRouter(waypoints, {}, deps)).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // brouter-m11n must NOT be in cooldown after two 422 responses
    const ok = await routeWithBRouter(waypoints, {}, deps);
    expect(ok.routingProvider).toBe("brouter");
    expect(calledHosts.filter((h) => h === "brouter.m11n.de")).toHaveLength(3);
  });

  it("does not trip valhalla cooldown when AbortController fires due to deadlineMs clamping", async () => {
    const now = 10_000;
    let routeCalls = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/route")) {
        routeCalls++;
        if (routeCalls === 1) {
          // Hang until aborted by deadlineMs-clamped timer (30ms < 5000ms timeoutMs)
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return jsonResponse({
          trip: {
            summary: {
              length: 1.2,
              time: 900,
            },
            legs: [
              {
                shape: encodePolyline6([
                  { lat: 42.3551, lon: -71.0656 },
                  { lat: 42.36, lon: -71.06 },
                ]),
              },
            ],
          },
        });
      }
      return jsonResponse({
        range_height: [
          [0, 10],
          [1200, 15],
        ],
      });
    });

    // First call has remaining = 30ms < timeoutMs = 5000ms -> clampedByDeadline = true
    await expect(
      routeWithValhalla(
        [
          { lat: 42.3551, lon: -71.0656 },
          { lat: 42.36, lon: -71.06 },
        ],
        {},
        {
          fetchFn: fetchMock,
          useCircuitBreaker: true,
          timeoutMs: 5_000,
          nowFn: () => now,
          deadlineMs: now + 30,
        }
      )
    ).rejects.toMatchObject({ code: "ROUTING_UNAVAILABLE", status: 502 });

    // Second call with fresh budget must still hit valhalla (not cooled down)
    const ok = await routeWithValhalla(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
      ],
      {},
      {
        fetchFn: fetchMock,
        useCircuitBreaker: true,
        timeoutMs: 5_000,
        nowFn: () => now + 100,
      }
    );
    expect(ok.routingProvider).toBe("valhalla");
    expect(ok.elevationProvider).toBe("valhalla-height");
    expect(routeCalls).toBe(2);
  });

  it("requires 3 consecutive failures for brouter-m11n and fossgis-osrm 15s cooldown and resets streak on 200", async () => {
    let now = 50_000;
    let m11nMode: "ok" | "503" = "503";
    let m11nCalls = 0;

    const brouterFetch = vi.fn<typeof fetch>(async (url) => {
      const u = new URL(String(url));
      if (u.hostname === "brouter.de") {
        return new Response("forbidden", { status: 403 });
      }
      m11nCalls++;
      if (m11nMode === "503") {
        return new Response("overloaded", { status: 503 });
      }
      return jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [-71.0656, 42.3551, 10],
                [-71.06, 42.36, 20],
              ],
            },
            properties: { "track-length": "1200", "total-time": "800" },
          },
        ],
      });
    });

    const wps = [
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.36, lon: -71.06 },
    ];
    const deps = {
      fetchFn: brouterFetch,
      useCircuitBreaker: true,
      nowFn: () => now,
    };

    // Two 503s must NOT trip cooldown; 3rd call (when 200) succeeds and resets streak
    await expect(routeWithBRouter(wps, {}, deps)).rejects.toMatchObject({
      status: 502,
    });
    await expect(routeWithBRouter(wps, {}, deps)).rejects.toMatchObject({
      status: 502,
    });
    m11nMode = "ok";
    const recovered = await routeWithBRouter(wps, {}, deps);
    expect(recovered.routingProvider).toBe("brouter");
    expect(m11nCalls).toBe(3);

    // After streak reset, needs 3 consecutive failures again to trip 15_000 ms cooldown
    m11nMode = "503";
    for (let i = 0; i < 3; i++) {
      await expect(routeWithBRouter(wps, {}, deps)).rejects.toMatchObject({
        status: 502,
      });
    }
    expect(m11nCalls).toBe(6);

    // At now + 10_000, brouter-m11n is in cooldown (0 calls made)
    now += 10_000;
    m11nMode = "ok";
    await expect(routeWithBRouter(wps, {}, deps)).rejects.toMatchObject({
      message: "All BRouter mirrors are in cooldown.",
    });
    expect(m11nCalls).toBe(6);

    // At now + 5_000 (total 15_000 ms elapsed), cooldown has expired
    now += 5_000;
    const afterExpiry = await routeWithBRouter(wps, {}, deps);
    expect(afterExpiry.routingProvider).toBe("brouter");
    expect(m11nCalls).toBe(7);

    // Same 3-strike behavior for fossgis-osrm
    resetProviderCooldowns();
    let osrmMode: "ok" | "429" = "429";
    let osrmCalls = 0;
    const osrmFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("routed-foot")) {
        osrmCalls++;
        if (osrmMode === "429") {
          return new Response("Bandwidth limit exceeded", { status: 429 });
        }
        return jsonResponse({
          code: "Ok",
          routes: [
            {
              distance: 1200,
              duration: 850,
              geometry: {
                coordinates: [
                  [-71.0656, 42.3551],
                  [-71.06, 42.36],
                ],
              },
            },
          ],
        });
      }
      return jsonResponse({ elevation: [10, 20] });
    });

    const osrmDeps = {
      fetchFn: osrmFetch,
      useCircuitBreaker: true,
      nowFn: () => now,
    };
    await expect(routeWithFossgisOsrm(wps, osrmDeps)).rejects.toMatchObject({
      status: 429,
    });
    await expect(routeWithFossgisOsrm(wps, osrmDeps)).rejects.toMatchObject({
      status: 429,
    });
    osrmMode = "ok";
    const osrmRecovered = await routeWithFossgisOsrm(wps, osrmDeps);
    expect(osrmRecovered.routingProvider).toBe("fossgis-osrm");
    expect(osrmCalls).toBe(3);

    osrmMode = "429";
    for (let i = 0; i < 3; i++) {
      await expect(routeWithFossgisOsrm(wps, osrmDeps)).rejects.toMatchObject({
        status: 429,
      });
    }
    expect(osrmCalls).toBe(6);

    await expect(routeWithFossgisOsrm(wps, osrmDeps)).rejects.toMatchObject({
      message: "FOSSGIS OSRM routing provider is in cooldown.",
    });
    expect(osrmCalls).toBe(6);
  });

  it("probes earliest-expiring provider half-open when all routing providers are in cooldown and skips probing when deadlineMs is exhausted", async () => {
    let now = 100_000;
    const wps = [
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.36, lon: -71.06 },
    ];

    // Trip valhalla (45s), brouter (60s), brouter-m11n (15s), and fossgis-osrm (15s)
    const tripAllFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("valhalla1")) return jsonResponse({}, 504);
      if (u.includes("brouter.de")) return new Response("403", { status: 403 });
      if (u.includes("brouter.m11n.de")) return new Response("503", { status: 503 });
      if (u.includes("routed-foot")) return new Response("429", { status: 429 });
      throw new Error(`Unexpected URL: ${u}`);
    });

    const tripDeps = {
      fetchFn: tripAllFetch,
      useCircuitBreaker: true,
      nowFn: () => now,
    };

    await expect(routeWithValhalla(wps, {}, tripDeps)).rejects.toThrow();
    for (let i = 0; i < 3; i++) {
      await expect(routeWithBRouter(wps, {}, tripDeps)).rejects.toThrow();
      await expect(routeWithFossgisOsrm(wps, tripDeps)).rejects.toThrow();
    }

    // Advance 1_000 ms so all 4 are still in cooldown; brouter-m11n has earliest cooldownUntil (now + 14s)
    now += 1_000;
    const probeHosts: string[] = [];
    const halfOpenOkFetch = vi.fn<typeof fetch>(async (url) => {
      const u = new URL(String(url));
      probeHosts.push(u.hostname);
      if (u.hostname === "brouter.m11n.de") {
        return jsonResponse({
          type: "FeatureCollection",
          features: [
            {
              geometry: {
                type: "LineString",
                coordinates: [
                  [-71.0656, 42.3551, 10],
                  [-71.06, 42.36, 20],
                ],
              },
              properties: { "track-length": "1200", "total-time": "800" },
            },
          ],
        });
      }
      throw new Error(`Unexpected probe host: ${u.hostname}`);
    });

    const res = await routeAndEnrich(
      wps,
      {},
      {
        fetchFn: halfOpenOkFetch,
        useCircuitBreaker: true,
        nowFn: () => now,
        deadlineMs: now + 10_000,
      }
    );
    expect(res.routingProvider).toBe("brouter");
    expect(probeHosts).toEqual(["brouter.m11n.de"]);

    // Verify brouter-m11n cooldown was cleared while valhalla remains in cooldown
    probeHosts.length = 0;
    await routeAndEnrich(
      wps,
      {},
      {
        fetchFn: halfOpenOkFetch,
        useCircuitBreaker: true,
        nowFn: () => now,
      }
    );
    expect(probeHosts).toEqual(["brouter.m11n.de"]);

    // When all are in cooldown AND brouter-m11n (earliest) fails half-open, cascades to fossgis-osrm
    for (let i = 0; i < 3; i++) {
      await expect(routeWithBRouter(wps, {}, tripDeps)).rejects.toThrow();
    }
    // Re-trip fossgis-osrm slightly later so brouter-m11n still has the earliest cooldownUntil
    now += 500;
    await expect(
      routeWithFossgisOsrm(wps, {
        ...tripDeps,
        halfOpenProbeProvider: "fossgis-osrm",
      })
    ).rejects.toThrow();
    const cascadeHosts: string[] = [];
    const cascadeFetch = vi.fn<typeof fetch>(async (url) => {
      const u = new URL(String(url));
      cascadeHosts.push(u.hostname);
      if (u.hostname === "brouter.m11n.de") {
        return new Response("503", { status: 503 });
      }
      if (u.hostname === "routing.openstreetmap.de") {
        return jsonResponse({
          code: "Ok",
          routes: [
            {
              distance: 1200,
              duration: 850,
              geometry: {
                coordinates: [
                  [-71.0656, 42.3551],
                  [-71.06, 42.36],
                ],
              },
            },
          ],
        });
      }
      if (u.hostname === "api.open-meteo.com") {
        return jsonResponse({ elevation: [10, 20] });
      }
      throw new Error(`Unexpected cascade host: ${u.hostname}`);
    });

    const cascaded = await routeAndEnrich(
      wps,
      {},
      {
        fetchFn: cascadeFetch,
        useCircuitBreaker: true,
        nowFn: () => now,
        deadlineMs: now + 10_000,
      }
    );
    expect(cascaded.routingProvider).toBe("fossgis-osrm");
    expect(cascadeHosts).toEqual([
      "brouter.m11n.de",
      "routing.openstreetmap.de",
      "api.open-meteo.com",
    ]);

    // When deadlineMs is exhausted, 0 network calls are made even when providers are in cooldown
    let calledOnExhausted = false;
    await expect(
      routeAndEnrich(
        wps,
        {},
        {
          fetchFn: async () => {
            calledOnExhausted = true;
            return jsonResponse({});
          },
          useCircuitBreaker: true,
          nowFn: () => now,
          deadlineMs: now,
        }
      )
    ).rejects.toMatchObject({ code: "ROUTING_UNAVAILABLE", status: 502 });
    expect(calledOnExhausted).toBe(false);
  });

  it("enforces [0.8, 4.5] m/s pedestrian speed bounds in resolvePedestrianDurationSeconds", async () => {
    const wps = [
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.36, lon: -71.06 },
    ];
    const encoded = encodePolyline6(wps);

    const makeValhallaFetch = (reportedSeconds: number) =>
      vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/route")) {
          return jsonResponse({
            trip: {
              summary: { length: 1.35, time: reportedSeconds },
              legs: [{ shape: encoded }],
            },
          });
        }
        return jsonResponse({
          range_height: [
            [0, 10],
            [1350, 20],
          ],
        });
      });

    // 1350m / 2250s = 0.60 m/s (< 0.8) -> fallback to 1350 / 1.35 = 1000s
    const tooSlow = await routeWithValhalla(
      wps,
      {},
      { fetchFn: makeValhallaFetch(2250) }
    );
    expect(tooSlow.durationSeconds).toBeCloseTo(1350 / 1.35, 1);

    // 1350m / 270s = 5.00 m/s (> 4.5) -> fallback to 1350 / 1.35 = 1000s
    const tooFast = await routeWithValhalla(
      wps,
      {},
      { fetchFn: makeValhallaFetch(270) }
    );
    expect(tooFast.durationSeconds).toBeCloseTo(1350 / 1.35, 1);

    // 1350m / 1500s = 0.90 m/s (in [0.8, 4.5]) -> preserved
    const validSlow = await routeWithValhalla(
      wps,
      {},
      { fetchFn: makeValhallaFetch(1500) }
    );
    expect(validSlow.durationSeconds).toBe(1500);

    // 1350m / 310s = 4.35 m/s (in [0.8, 4.5]) -> preserved
    const validFast = await routeWithValhalla(
      wps,
      {},
      { fetchFn: makeValhallaFetch(310) }
    );
    expect(validFast.durationSeconds).toBe(310);
  });

  it("rejects bathymetric (<-500m median) routes with 422 ROUTING_UNROUTABLE without tripping cooldown", async () => {
    const wps = [
      { lat: 0, lon: 0 },
      { lat: 0.011, lon: 0.011 },
      { lat: 0, lon: 0 },
    ];

    // 1. BRouter mirror returning >1km route at -4934m bathymetry -> 422, no brouter-m11n cooldown
    let m11nCall = 0;
    const brouterBathymetryFetch = vi.fn<typeof fetch>(async (url) => {
      const u = new URL(String(url));
      if (u.hostname === "brouter.de") {
        return new Response("Please, retry later!", { status: 403 });
      }
      m11nCall++;
      if (m11nCall === 1) {
        return jsonResponse({
          type: "FeatureCollection",
          features: [
            {
              geometry: {
                type: "LineString",
                coordinates: [
                  [0.001196, 0.004033, -4934],
                  [0.011, 0.011, -4934],
                  [0.001196, 0.004033, -4934],
                ],
              },
              properties: { "track-length": "3600", "total-time": "2500" },
            },
          ],
        });
      }
      // Subsequent valid land request must still hit brouter.m11n.de (not in cooldown)
      return jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [-71.0656, 42.3551, 10],
                [-71.06, 42.36, 15],
              ],
            },
            properties: { "track-length": "1200", "total-time": "800" },
          },
        ],
      });
    });

    const deps = { fetchFn: brouterBathymetryFetch, useCircuitBreaker: true };
    await expect(routeWithBRouter(wps, {}, deps)).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    const okAfterBathymetry = await routeWithBRouter(
      [
        { lat: 42.3551, lon: -71.0656 },
        { lat: 42.36, lon: -71.06 },
      ],
      {},
      deps
    );
    expect(okAfterBathymetry.routingProvider).toBe("brouter");
    expect(m11nCall).toBe(2);

    // 2. Valhalla + /height returning <-500m median -> 422 ROUTING_UNROUTABLE
    const valhallaBathymetryFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/route")) {
        return jsonResponse({
          trip: {
            summary: { length: 3.6, time: 2500 },
            legs: [{ shape: encodePolyline6(wps) }],
          },
        });
      }
      return jsonResponse({
        range_height: [
          [0, -4934],
          [1800, -4930],
          [3600, -4934],
        ],
      });
    });
    await expect(
      routeWithValhalla(wps, {}, { fetchFn: valhallaBathymetryFetch })
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });

    // 3. FOSSGIS OSRM + Open-Meteo returning <-500m median -> 422 ROUTING_UNROUTABLE
    const osrmBathymetryFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("routed-foot")) {
        return jsonResponse({
          code: "Ok",
          routes: [
            {
              distance: 3600,
              duration: 2500,
              geometry: {
                coordinates: [
                  [0, 0],
                  [0.011, 0.011],
                  [0, 0],
                ],
              },
            },
          ],
        });
      }
      return jsonResponse({ elevation: [-1200, -1250, -1200] });
    });
    await expect(
      routeWithFossgisOsrm(wps, { fetchFn: osrmBathymetryFetch })
    ).rejects.toMatchObject({
      code: "ROUTING_UNROUTABLE",
      status: 422,
    });
  });

  it("rejects collapsed micro-routes before DEM calls with 422 and avoids false positives on Dead Sea / 0m / Key West shoreline routes", async () => {
    // 3.9 km waypoint span (Null Island 5km triangle)
    const nullIslandWps = [
      { lat: 0, lon: 0 },
      { lat: 0.01, lon: 0.008 },
      { lat: 0.01, lon: -0.008 },
      { lat: 0, lon: 0 },
    ];
    const microLoopCoords = [
      { lat: 0.004033, lon: 0.001196 },
      { lat: 0.0046, lon: 0.0016 },
      { lat: 0.004033, lon: 0.001196 },
    ];

    // 1. Collapsed 178m loop at 0m elevation -> rejected BEFORE DEM calls, no cooldown
    let demCalled = false;
    const microBRouterFetch = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("open-meteo.com") || u.includes("terrarium") || u.includes("opentopodata")) {
        demCalled = true;
        return jsonResponse({ elevation: [0, 0, 0] });
      }
      if (u.includes("brouter.de")) {
        return new Response("Please, retry later!", { status: 403 });
      }
      return jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              // Omit Z to verify DEM is never even called
              coordinates: microLoopCoords.map((p) => [p.lon, p.lat]),
            },
            properties: { "track-length": "178", "total-time": "120" },
          },
        ],
      });
    });

    await expect(
      routeWithBRouter(nullIslandWps, {}, { fetchFn: microBRouterFetch, useCircuitBreaker: true })
    ).rejects.toMatchObject({ code: "ROUTING_UNROUTABLE", status: 422 });
    expect(demCalled).toBe(false);

    let valhallaHeightCalled = false;
    const microValhallaFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/height")) {
        valhallaHeightCalled = true;
        return jsonResponse({ range_height: [] });
      }
      return jsonResponse({
        trip: {
          summary: { length: 0.178, time: 120 },
          legs: [{ shape: encodePolyline6(microLoopCoords) }],
        },
      });
    });
    await expect(
      routeWithValhalla(nullIslandWps, {}, { fetchFn: microValhallaFetch })
    ).rejects.toMatchObject({ code: "ROUTING_UNROUTABLE", status: 422 });
    expect(valhallaHeightCalled).toBe(false);

    // 2. Zero false positive: Dead Sea (-430m) and 0m routes pass cleanly
    const deadSeaWps = [
      { lat: 31.5, lon: 35.47 },
      { lat: 31.508, lon: 35.478 },
      { lat: 31.5, lon: 35.47 },
    ];
    const deadSeaFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [35.47, 31.5, -430],
                [35.478, 31.508, -425],
                [35.47, 31.5, -430],
              ],
            },
            properties: { "track-length": "2500", "total-time": "1800" },
          },
        ],
      })
    );
    const deadSeaRoute = await routeWithBRouter(deadSeaWps, {}, { fetchFn: deadSeaFetch });
    expect(deadSeaRoute.distanceMeters).toBe(2500);
    expect(deadSeaRoute.coordinates[0].ele).toBe(-430);

    // 3. Zero false positive: Key West-style 3,114m shoreline route on 16,470m waypoint span (ratio = 0.189)
    const keyWestStart = { lat: 24.5551, lon: -81.78 };
    const keyWestOffshoreTurnaround = { lat: 24.481, lon: -81.78 }; // ~8.24 km south -> ~16,470 m span
    const keyWestShoreTurnaround = { lat: 24.5411, lon: -81.78 }; // ~1.557 km south -> ~3,114 m OAB
    const keyWestWps = [keyWestStart, keyWestOffshoreTurnaround, keyWestStart];
    const keyWestFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: {
              type: "LineString",
              coordinates: [
                [keyWestStart.lon, keyWestStart.lat, 1],
                [keyWestShoreTurnaround.lon, keyWestShoreTurnaround.lat, 2.75],
                [keyWestStart.lon, keyWestStart.lat, 0],
              ],
            },
            properties: { "track-length": "3114", "total-time": "2300" },
          },
        ],
      })
    );
    const keyWestRoute = await routeWithBRouter(keyWestWps, {}, { fetchFn: keyWestFetch });
    expect(keyWestRoute.distanceMeters).toBe(3114);
  });

  it("recovers mid-call expired cooldown provider in routeAndEnrich half-open probe", async () => {
    let now = 10_000;
    const wps = [
      { lat: 42.3551, lon: -71.0656 },
      { lat: 42.36, lon: -71.06 },
    ];

    // Trip valhalla cooldown at now = 10_000 -> cooldownUntil = 55_000 (45_000ms transient)
    const tripValhallaFetch = vi.fn<typeof fetch>(async () => jsonResponse({}, 504));
    await expect(
      routeWithValhalla(wps, {}, {
        fetchFn: tripValhallaFetch,
        useCircuitBreaker: true,
        nowFn: () => now,
      })
    ).rejects.toThrow();

    // Advance to 54_990 (valhalla still in cooldown by 10ms at start of routeAndEnrich)
    now = 54_990;
    const calledHosts: string[] = [];
    const recoveryFetch = vi.fn<typeof fetch>(async (url) => {
      const u = new URL(String(url));
      calledHosts.push(u.hostname);
      if (u.hostname === "brouter.de") {
        now = 55_005; // valhalla's 55_000 cooldown expires mid-call!
        return new Response("overloaded", { status: 503 });
      }
      if (u.hostname === "brouter.m11n.de") {
        now = 55_010;
        return new Response("overloaded", { status: 503 });
      }
      if (u.hostname === "routing.openstreetmap.de") {
        return new Response("429", { status: 429 });
      }
      if (u.hostname === "valhalla1.openstreetmap.de") {
        if (u.pathname.endsWith("/route")) {
          return jsonResponse({
            trip: {
              summary: { length: 1.2, time: 900 },
              legs: [{ shape: encodePolyline6(wps) }],
            },
          });
        }
        return jsonResponse({
          range_height: [
            [0, 10],
            [1200, 20],
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const recovered = await routeAndEnrich(
      wps,
      {},
      {
        fetchFn: recoveryFetch,
        useCircuitBreaker: true,
        nowFn: () => now,
        deadlineMs: now + 10_000,
      }
    );

    expect(recovered.routingProvider).toBe("valhalla");
    expect(calledHosts).toEqual([
      "brouter.de",
      "brouter.m11n.de",
      "routing.openstreetmap.de",
      "valhalla1.openstreetmap.de",
      "valhalla1.openstreetmap.de",
    ]);
  });
});

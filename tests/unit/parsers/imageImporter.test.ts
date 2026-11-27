import fs from "node:fs";
import path from "node:path";
import { GoogleAuth } from "google-auth-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as importEventPost } from "@/app/api/import-event/route";
import { alignComparisonSeries } from "@/lib/matching/profile";
import { scoreRouteSimilarity } from "@/lib/matching/similarity";
import {
  callVertexGeminiForElevationChart,
  detectImageMimeTypeFromBytes,
  GeminiElevationExtraction,
  importEventFromImage,
  imputeElevationProfileFromGemini,
  MAX_IMAGE_BYTES,
  parseBase64ImageInput,
  validateImageInput,
} from "@/lib/parsers/imageImporter";
import { EventImportError } from "@/lib/types";

const exampleChartPath = path.resolve(
  process.cwd(),
  "examples/vermont-10-miler-elevation-profile.png"
);

function makeVermontExtraction(): GeminiElevationExtraction {
  return {
    isElevationChart: true,
    eventName: "Vermont 10 Miler",
    distanceUnit: "mi",
    elevationUnit: "ft",
    totalDistanceInChartUnits: 9.9,
    totalDistanceMiles: 9.9,
    mileSamples: [
      { mile: 0, elevation: 725 },
      { mile: 1, elevation: 960 },
      { mile: 2, elevation: 1155 },
      { mile: 3, elevation: 1310 },
      { mile: 4, elevation: 1320 },
      { mile: 5, elevation: 1285 },
      { mile: 6, elevation: 1035 },
      { mile: 7, elevation: 800 },
      { mile: 8, elevation: 755 },
      { mile: 9, elevation: 725 },
      { mile: 9.9, elevation: 700 },
    ],
    betweenMileSegments: [
      {
        fromMile: 0,
        toMile: 1,
        elevationChange: 235,
        imputedGain: 245,
        imputedLoss: 10,
        intermediateSamples: [
          { mile: 0.5, elevation: 765 },
          { mile: 0.85, elevation: 825 },
        ],
      },
      {
        fromMile: 1,
        toMile: 2,
        elevationChange: 195,
        imputedGain: 245,
        imputedLoss: 50,
        intermediateSamples: [
          { mile: 1.5, elevation: 1135 },
          { mile: 1.85, elevation: 1205 },
        ],
      },
      {
        fromMile: 2,
        toMile: 3,
        elevationChange: 155,
        imputedGain: 250,
        imputedLoss: 95,
        intermediateSamples: [
          { mile: 2.35, elevation: 1065 },
          { mile: 2.8, elevation: 1200 },
        ],
      },
      {
        fromMile: 3,
        toMile: 4,
        elevationChange: 10,
        imputedGain: 90,
        imputedLoss: 80,
        intermediateSamples: [
          { mile: 3.2, elevation: 1355 },
          { mile: 3.55, elevation: 1365 },
        ],
      },
      {
        fromMile: 4,
        toMile: 5,
        elevationChange: -35,
        imputedGain: 70,
        imputedLoss: 105,
        intermediateSamples: [
          { mile: 4.35, elevation: 1365 },
          { mile: 4.75, elevation: 1350 },
        ],
      },
      {
        fromMile: 5,
        toMile: 6,
        elevationChange: -250,
        imputedGain: 35,
        imputedLoss: 285,
        intermediateSamples: [
          { mile: 5.5, elevation: 1165 },
          { mile: 5.75, elevation: 1195 },
        ],
      },
      {
        fromMile: 6,
        toMile: 7,
        elevationChange: -235,
        imputedGain: 0,
        imputedLoss: 235,
        intermediateSamples: [{ mile: 6.45, elevation: 865 }],
      },
      {
        fromMile: 7,
        toMile: 8,
        elevationChange: -45,
        imputedGain: 0,
        imputedLoss: 45,
      },
      {
        fromMile: 8,
        toMile: 9,
        elevationChange: -30,
        imputedGain: 0,
        imputedLoss: 30,
      },
      {
        fromMile: 9,
        toMile: 9.9,
        elevationChange: -25,
        imputedGain: 0,
        imputedLoss: 25,
      },
    ],
  };
}

describe("elevation image validation & Gemini profile imputation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("detects PNG, JPEG, WEBP, and GIF magic bytes and rejects non-images", () => {
    const pngBytes = fs.readFileSync(exampleChartPath);
    expect(detectImageMimeTypeFromBytes(pngBytes)).toBe("image/png");
    expect(
      validateImageInput(pngBytes, { mimeType: "application/octet-stream" }).mimeType
    ).toBe("image/png");

    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    expect(detectImageMimeTypeFromBytes(jpegBytes)).toBe("image/jpeg");

    const webpBytes = Buffer.from("RIFF\x24\x00\x00\x00WEBP", "ascii");
    expect(detectImageMimeTypeFromBytes(webpBytes)).toBe("image/webp");

    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00", "ascii");
    expect(detectImageMimeTypeFromBytes(gifBytes)).toBe("image/gif");

    expect(detectImageMimeTypeFromBytes(Buffer.from("<gpx></gpx>"))).toBeNull();
    expect(detectImageMimeTypeFromBytes(Buffer.from("<svg></svg>"))).toBeNull();

    expect(() => validateImageInput(Buffer.alloc(0))).toThrowError(EventImportError);
    try {
      validateImageInput(Buffer.alloc(0));
    } catch (err) {
      expect((err as EventImportError).code).toBe("EMPTY_INPUT");
      expect((err as EventImportError).status).toBe(400);
    }

    try {
      validateImageInput(Buffer.from("plain text pretending to be png"), {
        filename: "fake.png",
      });
      expect.unreachable("Should reject non-image bytes");
    } catch (err) {
      expect((err as EventImportError).code).toBe("UNSUPPORTED_FORMAT");
      expect((err as EventImportError).status).toBe(400);
    }

    try {
      validateImageInput(Buffer.from("<svg></svg>"), {
        mimeType: "image/svg+xml",
      });
      expect.unreachable("Should reject SVG mime type");
    } catch (err) {
      expect((err as EventImportError).code).toBe("UNSUPPORTED_FORMAT");
    }

    const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    oversized[0] = 0x89;
    try {
      validateImageInput(oversized);
      expect.unreachable("Should reject >10MB image");
    } catch (err) {
      expect((err as EventImportError).code).toBe("FILE_TOO_LARGE");
      expect((err as EventImportError).status).toBe(413);
    }
  });

  it("parses base64 and data URL image payloads and rejects malformed base64", () => {
    const pngBytes = fs.readFileSync(exampleChartPath);
    const dataUrl = `data:image/png;base64,${pngBytes.toString("base64")}`;
    const parsed = parseBase64ImageInput(dataUrl);
    expect(parsed.mimeType).toBe("image/png");
    expect(parsed.buffer.equals(pngBytes)).toBe(true);

    const dataUrlWithParams = `data:image/png;charset=utf-8;base64,${pngBytes.toString("base64")}`;
    const parsedWithParams = parseBase64ImageInput(dataUrlWithParams);
    expect(parsedWithParams.mimeType).toBe("image/png");
    expect(parsedWithParams.buffer.equals(pngBytes)).toBe(true);

    expect(() => parseBase64ImageInput("   ")).toThrowError(EventImportError);
    expect(() => parseBase64ImageInput("not!valid!base64")).toThrowError(
      EventImportError
    );

    // Exact 10 MB (with '==' base64 padding) must be accepted; 10 MB + 1 byte must fail with 413
    const exactMaxPng = Buffer.alloc(MAX_IMAGE_BYTES);
    exactMaxPng[0] = 0x89;
    exactMaxPng[1] = 0x50;
    exactMaxPng[2] = 0x4e;
    exactMaxPng[3] = 0x47;
    const parsedExactMax = parseBase64ImageInput(exactMaxPng.toString("base64"));
    expect(parsedExactMax.buffer.byteLength).toBe(MAX_IMAGE_BYTES);

    const overMaxPng = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    expect(() => parseBase64ImageInput(overMaxPng.toString("base64"))).toThrowError(
      /10 MB size limit/
    );
  });

  it("ignores generic clipboard placeholder filenames when Gemini omits eventName", () => {
    const extractionNoName = makeVermontExtraction();
    delete extractionNoName.eventName;

    expect(
      imputeElevationProfileFromGemini(extractionNoName, {
        filename: "pasted-elevation-chart.png",
      }).name
    ).toBe("Elevation Chart Profile");

    expect(
      imputeElevationProfileFromGemini(extractionNoName, {
        filename: "clipboard-chart.png",
      }).name
    ).toBe("Elevation Chart Profile");

    expect(
      imputeElevationProfileFromGemini(extractionNoName, {
        filename: "vermont-10-miler-elevation-profile.png",
      }).name
    ).toBe("vermont-10-miler-elevation-profile");
  });

  it("imputes a valid monotonic 100-point profile from 1-mile samples & between-mile changes", () => {
    const event = imputeElevationProfileFromGemini(makeVermontExtraction());

    expect(event.name).toBe("Vermont 10 Miler");
    expect(event.sourceType).toBe("image");
    expect(event.isEstimated).toBe(true);
    expect(event.distanceMeters).toBeCloseTo(9.9 * 1609.344, 0);
    expect(event.minElevationMeters).toBeCloseTo(700 * 0.3048, 1);
    expect(event.maxElevationMeters).toBeCloseTo(1365 * 0.3048, 1);
    expect(event.elevationGainMeters).toBeGreaterThan(220);
    expect(event.elevationLossMeters).toBeGreaterThan(230);
    expect(event.profile).toHaveLength(100);
    expect(event.profile[0].distMeters).toBe(0);
    expect(event.profile[99].normDist).toBe(1);

    for (let i = 1; i < event.profile.length; i++) {
      expect(event.profile[i].distMeters).toBeGreaterThan(
        event.profile[i - 1].distMeters
      );
      expect(Number.isFinite(event.profile[i].eleMeters)).toBe(true);
    }

    // Compatible with existing matching pipeline
    const similarity = scoreRouteSimilarity(
      event,
      event.profile,
      event.distanceMeters,
      event.elevationGainMeters,
      event.elevationLossMeters
    );
    expect(similarity.overallScore).toBeCloseTo(100, 1);

    const comparison = alignComparisonSeries(
      event.profile,
      event.profile,
      event.distanceMeters,
      event.distanceMeters
    );
    expect(comparison).toHaveLength(100);
  });

  it("converts metric km/m charts accurately and fixes un-converted totalDistanceMiles", () => {
    const metricExtraction: GeminiElevationExtraction = {
      isElevationChart: true,
      eventName: "Alpine 10K",
      distanceUnit: "km",
      elevationUnit: "m",
      totalDistanceInChartUnits: 10,
      // Intentionally simulate Gemini echoing 10 instead of 6.2137
      totalDistanceMiles: 10,
      mileSamples: [
        { mile: 0, elevation: 500 },
        { mile: 1, elevation: 550 },
        { mile: 2, elevation: 620 },
        { mile: 3, elevation: 580 },
        { mile: 4, elevation: 640 },
        { mile: 5, elevation: 610 },
        { mile: 6, elevation: 530 },
        { mile: 6.2137, elevation: 510 },
      ],
    };

    const event = imputeElevationProfileFromGemini(metricExtraction);
    expect(event.distanceMeters).toBeCloseTo(10_000, -1);
    expect(event.minElevationMeters).toBe(500);
    expect(event.maxElevationMeters).toBe(640);
    expect(event.elevationGainMeters).toBeCloseTo(180, 1);
    expect(event.elevationLossMeters).toBeCloseTo(170, 1);
  });

  it("synthesizes intra-mile peaks when betweenMileSegments only provide imputedGain/imputedLoss", () => {
    const extraction: GeminiElevationExtraction = {
      isElevationChart: true,
      distanceUnit: "mi",
      elevationUnit: "ft",
      totalDistanceInChartUnits: 2,
      totalDistanceMiles: 2,
      mileSamples: [
        { mile: 0, elevation: 500 },
        { mile: 1, elevation: 500 },
        { mile: 2, elevation: 500 },
      ],
      betweenMileSegments: [
        {
          fromMile: 0,
          toMile: 1,
          elevationChange: 0,
          imputedGain: 200,
          imputedLoss: 200,
        },
        {
          fromMile: 1,
          toMile: 2,
          elevationChange: 0,
          imputedGain: 0,
          imputedLoss: 0,
        },
      ],
    };

    const event = imputeElevationProfileFromGemini(extraction);
    expect(event.maxElevationMeters).toBeCloseTo(700 * 0.3048, 1);
    expect(event.elevationGainMeters).toBeCloseTo(200 * 0.3048, 1);
    expect(event.elevationLossMeters).toBeCloseTo(200 * 0.3048, 1);
  });

  it("rejects non-chart images, insufficient samples, and out-of-range distances", () => {
    expect(() =>
      imputeElevationProfileFromGemini({
        isElevationChart: false,
        rejectionReason: "Photo of a dog, not an elevation chart.",
        distanceUnit: "mi",
        elevationUnit: "ft",
        totalDistanceInChartUnits: 0,
        totalDistanceMiles: 0,
        mileSamples: [],
      })
    ).toThrowError(/Photo of a dog/);

    expect(() =>
      imputeElevationProfileFromGemini({
        isElevationChart: true,
        distanceUnit: "mi",
        elevationUnit: "ft",
        totalDistanceInChartUnits: 1,
        totalDistanceMiles: 1,
        mileSamples: [{ mile: 0, elevation: 100 }],
      })
    ).toThrowError(EventImportError);

    expect(() =>
      imputeElevationProfileFromGemini({
        isElevationChart: true,
        distanceUnit: "mi",
        elevationUnit: "ft",
        totalDistanceInChartUnits: 0.01,
        totalDistanceMiles: 0.01,
        mileSamples: [
          { mile: 0, elevation: 100 },
          { mile: 0.01, elevation: 110 },
        ],
      })
    ).toThrowError(/outside the supported range/);
  });

  it("calls Vertex AI Gemini with vermont-10-miler-elevation-profile.png and maps errors cleanly", async () => {
    const pngBytes = fs.readFileSync(exampleChartPath);
    const extraction = makeVermontExtraction();

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      expect(String(input)).toContain(
        "https://us-central1-aiplatform.googleapis.com/v1/projects/test-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent"
      );
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer fake-token-123");

      const body = JSON.parse(String(init?.body)) as {
        contents: Array<{
          parts: Array<{ inlineData?: { mimeType: string; data: string } }>;
        }>;
        generationConfig: { responseMimeType: string };
      };
      expect(body.contents[0].parts[0].inlineData?.mimeType).toBe("image/png");
      expect(body.contents[0].parts[0].inlineData?.data).toBe(
        pngBytes.toString("base64")
      );
      expect(body.generationConfig.responseMimeType).toBe("application/json");

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(extraction) }],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const event = await importEventFromImage(
      pngBytes,
      { filename: "vermont-10-miler-elevation-profile.png", mimeType: "image/png" },
      {
        fetchFn: mockFetch,
        getAuthCredentials: async () => ({
          token: "fake-token-123",
          projectId: "test-proj",
        }),
      }
    );

    expect(event.name).toBe("Vermont 10 Miler");
    expect(event.sourceType).toBe("image");
    expect(event.isEstimated).toBe(true);
    expect(event.profile).toHaveLength(100);

    // Missing credentials -> 503 CREDENTIALS_UNAVAILABLE
    await expect(
      callVertexGeminiForElevationChart(pngBytes, "image/png", {
        getAuthCredentials: async () => {
          throw new EventImportError(
            "CREDENTIALS_UNAVAILABLE",
            "Missing credentials",
            503
          );
        },
      })
    ).rejects.toMatchObject({
      code: "CREDENTIALS_UNAVAILABLE",
      status: 503,
    });

    // Upstream 403 -> 503 CREDENTIALS_UNAVAILABLE
    await expect(
      callVertexGeminiForElevationChart(pngBytes, "image/png", {
        getAuthCredentials: async () => ({
          token: "secret-should-not-leak",
          projectId: "test-proj",
        }),
        fetchFn: async () => new Response("Forbidden", { status: 403 }),
      })
    ).rejects.toMatchObject({
      code: "CREDENTIALS_UNAVAILABLE",
      status: 503,
    });

    // Upstream 500 -> 502 GEMINI_REQUEST_FAILED
    await expect(
      callVertexGeminiForElevationChart(pngBytes, "image/png", {
        getAuthCredentials: async () => ({
          token: "tok",
          projectId: "test-proj",
        }),
        fetchFn: async () => new Response("Server Error", { status: 500 }),
      })
    ).rejects.toMatchObject({
      code: "GEMINI_REQUEST_FAILED",
      status: 502,
    });

    // Timeout -> 504 GEMINI_TIMEOUT
    await expect(
      callVertexGeminiForElevationChart(pngBytes, "image/png", {
        getAuthCredentials: async () => ({
          token: "tok",
          projectId: "test-proj",
        }),
        fetchFn: async () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        },
      })
    ).rejects.toMatchObject({
      code: "GEMINI_TIMEOUT",
      status: 504,
    });
  });

  it("handles multipart, JSON, and missing-credential error paths on POST /api/import-event", async () => {
    const pngBytes = fs.readFileSync(exampleChartPath);
    const extraction = makeVermontExtraction();

    const projectIdSpy = vi
      .spyOn(GoogleAuth.prototype, "getProjectId")
      .mockImplementation(async () => "mock-gcp-project");
    const clientSpy = vi
      .spyOn(GoogleAuth.prototype, "getClient")
      .mockResolvedValue({
        getAccessToken: async () => ({ token: "mock-oauth-token" }),
      } as unknown as Awaited<ReturnType<GoogleAuth["getClient"]>>);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: JSON.stringify(extraction) }] } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    // 1. Valid multipart image upload through POST /api/import-event
    const okForm = new FormData();
    okForm.append("mode", "image");
    okForm.append(
      "file",
      new File([pngBytes], "vermont-10-miler-elevation-profile.png", {
        type: "image/png",
      })
    );
    const okRes = await importEventPost(
      new Request("http://localhost:3000/api/import-event", {
        method: "POST",
        body: okForm,
      })
    );
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.event.sourceType).toBe("image");
    expect(okJson.event.isEstimated).toBe(true);
    expect(okJson.event.profile).toHaveLength(100);
    expect(okJson.event.distanceMeters).toBeCloseTo(9.9 * 1609.344, 0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 2. Valid JSON mode: "image" with base64 data URL
    const jsonRes = await importEventPost(
      new Request("http://localhost:3000/api/import-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: "image",
          name: "Custom Chart Name",
          content: `data:image/png;base64,${pngBytes.toString("base64")}`,
        }),
      })
    );
    expect(jsonRes.status).toBe(200);
    const jsonBody = await jsonRes.json();
    expect(jsonBody.event.name).toBe("Custom Chart Name");
    expect(jsonBody.event.sourceType).toBe("image");
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // 3. Non-image disguised as .png rejected before Gemini call
    const badForm = new FormData();
    badForm.append("mode", "image");
    badForm.append(
      "file",
      new File(["not an image"], "fake.png", { type: "text/plain" })
    );
    const badReq = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      body: badForm,
    });
    const badRes = await importEventPost(badReq);
    expect(badRes.status).toBe(400);
    const badJson = await badRes.json();
    expect(badJson.error.code).toBe("UNSUPPORTED_FORMAT");
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // 4. Empty JSON image payload rejected with 400 EMPTY_INPUT
    const emptyJsonReq = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "image", content: "   " }),
    });
    const emptyJsonRes = await importEventPost(emptyJsonReq);
    expect(emptyJsonRes.status).toBe(400);
    expect((await emptyJsonRes.json()).error.code).toBe("EMPTY_INPUT");

    // 5. Missing credentials -> clean 503 CREDENTIALS_UNAVAILABLE (no unhandled exception)
    const origEnv = {
      VERTEX_AI_PROJECT: process.env.VERTEX_AI_PROJECT,
      GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
      GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
      GCP_PROJECT: process.env.GCP_PROJECT,
    };
    delete process.env.VERTEX_AI_PROJECT;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GCLOUD_PROJECT;
    delete process.env.GCP_PROJECT;
    projectIdSpy.mockImplementationOnce(async () => "");
    clientSpy.mockRejectedValueOnce(new Error("Could not load default credentials"));

    try {
      const noCredForm = new FormData();
      noCredForm.append("mode", "image");
      noCredForm.append(
        "file",
        new File([pngBytes], "vermont.png", { type: "image/png" })
      );
      const noCredRes = await importEventPost(
        new Request("http://localhost:3000/api/import-event", {
          method: "POST",
          body: noCredForm,
        })
      );
      expect(noCredRes.status).toBe(503);
      const noCredJson = await noCredRes.json();
      expect(noCredJson.error.code).toBe("CREDENTIALS_UNAVAILABLE");
      expect(noCredJson.error.message).not.toContain("mock-oauth-token");
    } finally {
      for (const [k, v] of Object.entries(origEnv)) {
        if (v !== undefined) process.env[k] = v;
      }
    }
  });

  it.skipIf(process.env.RUN_LIVE_VERTEX_CHECK !== "1")(
    "LIVE CHECK: extracts elevation profile from examples/vermont-10-miler-elevation-profile.png via Vertex AI Gemini",
    async () => {
      const pngBytes = fs.readFileSync(exampleChartPath);
      const event = await importEventFromImage(pngBytes, {
        filename: "vermont-10-miler-elevation-profile.png",
        mimeType: "image/png",
      });
      expect(event.sourceType).toBe("image");
      expect(event.isEstimated).toBe(true);
      expect(event.distanceMeters).toBeGreaterThan(14_000);
      expect(event.distanceMeters).toBeLessThan(18_000);
      expect(event.elevationGainMeters).toBeGreaterThan(150);
      expect(event.profile).toHaveLength(100);
    }
  );
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as geocodeGet, POST as geocodePost } from "@/app/api/geocode/route";
import { GeoServiceError } from "@/lib/geo/geocoder";
import * as routeGeneratorModule from "@/lib/geo/routeGenerator";
import { POST as generateRoutesPost } from "@/app/api/generate-routes/route";
import { POST as importEventPost } from "@/app/api/import-event/route";

describe("Tier 5 Adversarial API Route Coverage (Gap 10)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("/api/import-event boundaries", () => {
    it("rejects unsupported content-type with 415 UNSUPPORTED_CONTENT_TYPE", async () => {
      const req = new Request("http://localhost:3000/api/import-event", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "plain body",
      });
      const res = await importEventPost(req);
      expect(res.status).toBe(415);
      expect((await res.json()).error.code).toBe("UNSUPPORTED_CONTENT_TYPE");
    });

    it("rejects corrupt multipart body with 400 and missing/empty file with 400 EMPTY_INPUT", async () => {
      const corruptReq = new Request("http://localhost:3000/api/import-event", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=bad" },
        body: "not valid multipart",
      });
      const corruptRes = await importEventPost(corruptReq);
      expect(corruptRes.status).toBe(400);

      const noFileForm = new FormData();
      noFileForm.append("name", "NoFile");
      const noFileRes = await importEventPost(
        new Request("http://localhost:3000/api/import-event", {
          method: "POST",
          body: noFileForm,
        })
      );
      expect(noFileRes.status).toBe(400);
      expect((await noFileRes.json()).error.code).toBe("EMPTY_INPUT");

      const emptyFileForm = new FormData();
      emptyFileForm.append(
        "file",
        new File([""], "empty.gpx", { type: "application/gpx+xml" })
      );
      const emptyFileRes = await importEventPost(
        new Request("http://localhost:3000/api/import-event", {
          method: "POST",
          body: emptyFileForm,
        })
      );
      expect(emptyFileRes.status).toBe(400);
      expect((await emptyFileRes.json()).error.code).toBe("EMPTY_INPUT");
    });

    it("rejects invalid JSON, missing url, empty html, unknown mode, and >10MB JSON content", async () => {
      const badJsonRes = await importEventPost(
        new Request("http://localhost:3000/api/import-event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{bad",
        })
      );
      expect(badJsonRes.status).toBe(400);
      expect((await badJsonRes.json()).error.code).toBe("INVALID_JSON");

      const missingUrlRes = await importEventPost(
        new Request("http://localhost:3000/api/import-event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "url", url: "   " }),
        })
      );
      expect(missingUrlRes.status).toBe(400);
      expect((await missingUrlRes.json()).error.code).toBe("INVALID_URL");

      const emptyHtmlRes = await importEventPost(
        new Request("http://localhost:3000/api/import-event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "html", content: "   " }),
        })
      );
      expect(emptyHtmlRes.status).toBe(400);
      expect((await emptyHtmlRes.json()).error.code).toBe("EMPTY_INPUT");

      const unknownModeRes = await importEventPost(
        new Request("http://localhost:3000/api/import-event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "ftp", content: "x" }),
        })
      );
      expect(unknownModeRes.status).toBe(400);
      expect((await unknownModeRes.json()).error.code).toBe("INVALID_INPUT");

      const hugeContent = "A".repeat(10 * 1024 * 1024 + 100);
      const hugeRes = await importEventPost(
        new Request("http://localhost:3000/api/import-event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "text", content: hugeContent }),
        })
      );
      expect(hugeRes.status).toBe(413);
      expect((await hugeRes.json()).error.code).toBe("FILE_TOO_LARGE");
    });

    it("strips whitespace-only url so event.sourceUrl is omitted in mode: 'html' and mode: 'text'", async () => {
      const html = "<html><body><h1>Test 5K</h1><p>5 km flat</p></body></html>";

      for (const mode of ["html", "text"] as const) {
        const res = await importEventPost(
          new Request("http://localhost:3000/api/import-event", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode, url: "   ", content: html }),
          })
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.event.sourceUrl).toBeUndefined();
      }
    });
  });

  describe("/api/geocode boundaries", () => {
    it("rejects whitespace q in GET & POST and non-string q in POST with 400 INVALID_INPUT", async () => {
      const getWs = await geocodeGet(
        new Request("http://localhost:3000/api/geocode?q=%20%20%20")
      );
      expect(getWs.status).toBe(400);
      expect((await getWs.json()).error.code).toBe("INVALID_INPUT");

      const postWs = await geocodePost(
        new Request("http://localhost:3000/api/geocode", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ q: "   " }),
        })
      );
      expect(postWs.status).toBe(400);
      expect((await postWs.json()).error.code).toBe("INVALID_INPUT");

      const postNonStr = await geocodePost(
        new Request("http://localhost:3000/api/geocode", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ q: 42.35 }),
        })
      );
      expect(postNonStr.status).toBe(400);
      expect((await postNonStr.json()).error.code).toBe("INVALID_INPUT");
    });
  });

  describe("/api/generate-routes boundaries & error propagation", () => {
    const validTarget = {
      distanceMeters: 5000,
      elevationGainMeters: 50,
      elevationLossMeters: 50,
      profile: [
        { distMeters: 0, normDist: 0, eleMeters: 10 },
        { distMeters: 5000, normDist: 1, eleMeters: 20 },
      ],
    };

    it("rejects invalid preferences and negative gain/loss with 400 INVALID_INPUT", async () => {
      for (const badPrefs of [
        "loop",
        [],
        { maxResults: 0 },
        { maxResults: "two" },
      ]) {
        const res = await generateRoutesPost(
          new Request("http://localhost:3000/api/generate-routes", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              start: { lat: 42.355, lon: -71.065 },
              targetEvent: validTarget,
              preferences: badPrefs,
            }),
          })
        );
        expect(res.status).toBe(400);
        expect((await res.json()).error.code).toBe("INVALID_INPUT");
      }

      for (const negTarget of [
        { ...validTarget, elevationGainMeters: -5 },
        { ...validTarget, elevationLossMeters: -1 },
      ]) {
        const res = await generateRoutesPost(
          new Request("http://localhost:3000/api/generate-routes", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              start: { lat: 42.355, lon: -71.065 },
              targetEvent: negTarget,
            }),
          })
        );
        expect(res.status).toBe(400);
        expect((await res.json()).error.code).toBe("INVALID_INPUT");
      }
    });

    it("accepts omitted netElevationMeters and propagates 422 / 502 GeoServiceError status", async () => {
      const spy = vi
        .spyOn(routeGeneratorModule, "generateRoutes")
        .mockRejectedValueOnce(
          new GeoServiceError("ROUTING_UNROUTABLE", "No roads", 422, "Move inland")
        )
        .mockRejectedValueOnce(
          new GeoServiceError("ROUTING_UNAVAILABLE", "Providers down", 502)
        );

      const reqPayload = JSON.stringify({
        start: { lat: 42.355, lon: -71.065 },
        targetEvent: validTarget, // note netElevationMeters omitted intentionally
      });

      const res422 = await generateRoutesPost(
        new Request("http://localhost:3000/api/generate-routes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: reqPayload,
        })
      );
      expect(res422.status).toBe(422);
      expect((await res422.json()).error).toMatchObject({
        code: "ROUTING_UNROUTABLE",
        fallbackHint: "Move inland",
      });

      const res502 = await generateRoutesPost(
        new Request("http://localhost:3000/api/generate-routes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: reqPayload,
        })
      );
      expect(res502.status).toBe(502);
      expect((await res502.json()).error.code).toBe("ROUTING_UNAVAILABLE");
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });
});

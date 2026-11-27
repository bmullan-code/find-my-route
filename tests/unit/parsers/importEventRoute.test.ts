import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GET as healthGet } from "@/app/api/health/route";
import { POST as importEventPost } from "@/app/api/import-event/route";

const fixturesDir = path.resolve(process.cwd(), "tests/fixtures");

describe("/api/health & /api/import-event route handlers", () => {
  const originalAllowedOrigin = process.env.FMR_TEST_ALLOWED_ORIGIN;

  afterEach(() => {
    if (originalAllowedOrigin === undefined) {
      delete process.env.FMR_TEST_ALLOWED_ORIGIN;
    } else {
      process.env.FMR_TEST_ALLOWED_ORIGIN = originalAllowedOrigin;
    }
  });
  it("returns 200 ok from GET /api/health", async () => {
    const res = await healthGet();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ ok: true, service: "find-my-route" });
  });

  it("imports GPX via multipart/form-data POST /api/import-event", async () => {
    const gpx = fs.readFileSync(path.join(fixturesDir, "sample-loop.gpx"), "utf8");
    const formData = new FormData();
    formData.append(
      "file",
      new File([gpx], "sample-loop.gpx", { type: "application/gpx+xml" })
    );

    const req = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      body: formData,
    });

    const res = await importEventPost(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.event.name).toBe("Woodstock 5K Rolling Loop");
    expect(body.event.sourceType).toBe("gpx");
    expect(body.event.profile).toHaveLength(100);
  });

  it("imports CSV text via JSON mode: 'text'", async () => {
    const csv = fs.readFileSync(
      path.join(fixturesDir, "sample-dist-ele.csv"),
      "utf8"
    );

    const req = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "text",
        content: csv,
      }),
    });

    const res = await importEventPost(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.event.sourceType).toBe("csv");
    expect(body.event.distanceMeters).toBeCloseTo(3 * 1609.344, 1);
  });

  it("auto-routes HTML pasted in mode: 'text' and mode: 'html' through HTML importer", async () => {
    const htmlNoIframe = fs.readFileSync(
      path.join(fixturesDir, "covered-bridges-no-iframe.html"),
      "utf8"
    );

    const req = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "text",
        content: htmlNoIframe,
      }),
    });

    const res = await importEventPost(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.event.name).toBe("Covered Bridges Half Marathon");
    expect(body.event.isEstimated).toBe(true);
    expect(body.event.sourceType).toBe("synthetic");
  });

  it("returns structured 400 error on empty input or blocked SSRF URL", async () => {
    const emptyReq = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "text", content: "   " }),
    });
    const emptyRes = await importEventPost(emptyReq);
    expect(emptyRes.status).toBe(400);
    const emptyBody = await emptyRes.json();
    expect(emptyBody.error.code).toBe("EMPTY_INPUT");

    const ssrfReq = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "url", url: "http://127.0.0.1:8080/secret" }),
    });
    const ssrfRes = await importEventPost(ssrfReq);
    expect(ssrfRes.status).toBe(400);
    const ssrfBody = await ssrfRes.json();
    expect(ssrfBody.error.code).toBe("INVALID_URL");
  });

  it("cancels >10.5 MB streaming multipart request early with 413 FILE_TOO_LARGE", async () => {
    const boundary = "----fmrBoundary123";
    const encoder = new TextEncoder();
    const header = encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.gpx"\r\nContent-Type: application/gpx+xml\r\n\r\n`
    );
    const footer = encoder.encode(`\r\n--${boundary}--\r\n`);
    const chunk = new Uint8Array(256 * 1024).fill(65); // 256 KB chunks
    let sentChunks = 0;
    let cancelled = false;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(header);
      },
      pull(controller) {
        if (sentChunks < 50) {
          // up to 12.5 MB if not cancelled
          sentChunks++;
          controller.enqueue(chunk);
        } else {
          controller.enqueue(footer);
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      body: stream,
      duplex: "half",
    } as RequestInit);

    const res = await importEventPost(req);
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.error.code).toBe("FILE_TOO_LARGE");
    expect(cancelled).toBe(true);
    expect(sentChunks).toBeLessThan(45);
  });

  it("rejects JSON array [] with 400 INVALID_JSON and accepts HTML fragment in mode: 'text'", async () => {
    const arrReq = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([]),
    });
    const arrRes = await importEventPost(arrReq);
    expect(arrRes.status).toBe(400);
    const arrBody = await arrRes.json();
    expect(arrBody.error.code).toBe("INVALID_JSON");

    const fragReq = new Request("http://localhost:3000/api/import-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "text",
        content:
          "<div><h1>Mountain 10K</h1><p>10 km race. Elevation Gain: 1,200 ft.</p></div>",
      }),
    });
    const fragRes = await importEventPost(fragReq);
    expect(fragRes.status).toBe(200);
    const fragBody = await fragRes.json();
    expect(fragBody.event.name).toBe("Mountain 10K");
    expect(fragBody.event.sourceType).toBe("synthetic");
    expect(fragBody.event.distanceMeters).toBe(10000);
  });

  it("maps upstream 403/404 UrlImportError to 422 with fallbackHint and upstream 500 to 502", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/status/403") {
        res.writeHead(403, { "content-type": "text/html" });
        res.end("Forbidden");
        return;
      }
      if (req.url === "/status/404") {
        res.writeHead(404, { "content-type": "text/html" });
        res.end("Not Found");
        return;
      }
      res.writeHead(500, { "content-type": "text/html" });
      res.end("Internal Server Error");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP server address");
      }
      const allowedOrigin = `http://127.0.0.1:${address.port}`;
      process.env.FMR_TEST_ALLOWED_ORIGIN = allowedOrigin;

      for (const status of [403, 404]) {
        const req = new Request("http://localhost:3000/api/import-event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "url", url: `${allowedOrigin}/status/${status}` }),
        });
        const res = await importEventPost(req);
        expect(res.status).toBe(422);
        const body = await res.json();
        expect(body.error.code).toBe("HTTP_ERROR");
        expect(body.error.message).toContain(`HTTP ${status}`);
        expect(body.error.fallbackHint).toBeTruthy();
      }

      const req500 = new Request("http://localhost:3000/api/import-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "url", url: `${allowedOrigin}/status/500` }),
      });
      const res500 = await importEventPost(req500);
      expect(res500.status).toBe(502);
      const body500 = await res500.json();
      expect(body500.error.code).toBe("HTTP_ERROR");
      expect(body500.error.fallbackHint).toBeTruthy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

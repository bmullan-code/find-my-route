import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  CurlRunner,
  DnsLookupFn,
  importEventFromHtml,
  importEventFromUrl,
  SsrfFetcher,
  UrlImportError,
  validatePublicUrl,
} from "@/lib/parsers/urlImporter";
import { EventImportError } from "@/lib/types";

const fixturesDir = path.resolve(process.cwd(), "tests/fixtures");

const publicDns: DnsLookupFn = async () => [
  { address: "93.184.216.34", family: 4 },
];

describe("urlImporter", () => {
  const originalAllowedOrigin = process.env.FMR_TEST_ALLOWED_ORIGIN;

  afterEach(() => {
    if (originalAllowedOrigin === undefined) {
      delete process.env.FMR_TEST_ALLOWED_ORIGIN;
    } else {
      process.env.FMR_TEST_ALLOWED_ORIGIN = originalAllowedOrigin;
    }
  });

  it("extracts exact Covered Bridges metrics from RunningAHEAD iframe (Stage 1)", async () => {
    const parentHtml = fs.readFileSync(
      path.join(fixturesDir, "covered-bridges-half-marathon.html")
    );
    const raHtml = fs.readFileSync(
      path.join(fixturesDir, "runningahead-covered-bridges.html")
    );

    const fetcher: SsrfFetcher = async (url) => {
      if (url.includes("halfmarathons.net")) {
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: parentHtml,
        };
      }
      if (url.includes("runningahead.com/scripts/maps/")) {
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: raHtml,
        };
      }
      return { status: 404, headers: {} as Record<string, string>, body: Buffer.alloc(0) };
    };

    const event = await importEventFromUrl(
      "https://www.halfmarathons.net/races/covered-bridges-half-marathon/",
      { fetcher, dnsLookup: publicDns }
    );

    expect(event.name).toBe("Covered Bridges Half Marathon");
    expect(event.sourceType).toBe("url");
    expect(event.isEstimated).toBe(false);
    expect(event.distanceMeters).toBe(21200);
    expect(event.elevationGainMeters).toBeCloseTo(194.97, 1);
    expect(event.elevationLossMeters).toBeCloseTo(253.2, 1);
    expect(event.netElevationMeters).toBeCloseTo(-58.23, 1);
    expect(event.rawPoints).toHaveLength(148);
    expect(event.profile).toHaveLength(100);
  });

  it("extracts direct .gpx links from event HTML pages (Stage 2)", async () => {
    const pageHtml = fs.readFileSync(
      path.join(fixturesDir, "gpx-event-page.html")
    );
    const gpxBytes = fs.readFileSync(path.join(fixturesDir, "sample-loop.gpx"));

    const fetcher: SsrfFetcher = async (url) => {
      if (url.endsWith("/woodstock-5k.gpx")) {
        return {
          status: 200,
          headers: { "content-type": "application/gpx+xml" },
          body: gpxBytes,
        };
      }
      return {
        status: 200,
        headers: { "content-type": "text/html" },
        body: pageHtml,
      };
    };

    const event = await importEventFromUrl("https://example.com/race", {
      fetcher,
      dnsLookup: publicDns,
    });

    expect(event.isEstimated).toBe(false);
    expect(event.distanceMeters).toBeGreaterThan(3800);
    expect(event.rawPoints).toHaveLength(9);
  });

  it("synthesizes an estimated profile from HTML metadata & prose when iframe is absent (Stage 3)", async () => {
    const htmlNoIframe = fs.readFileSync(
      path.join(fixturesDir, "covered-bridges-no-iframe.html"),
      "utf8"
    );

    const event = await importEventFromHtml(htmlNoIframe);

    expect(event.name).toBe("Covered Bridges Half Marathon");
    expect(event.sourceType).toBe("synthetic");
    expect(event.isEstimated).toBe(true);
    expect(event.distanceMeters).toBeCloseTo(21097.5, 0);
    // Starts at 740 ft (~225.55m), drops 200 ft (~-60.96m)
    expect(event.profile[0].eleMeters).toBeCloseTo(740 * 0.3048, 0);
    expect(event.netElevationMeters).toBeCloseTo(-200 * 0.3048, 0);
    expect(event.profile).toHaveLength(100);
    expect(event.warnings?.length).toBeGreaterThan(0);
  });

  it("returns structured errors with fallbackHint for binary, empty-viewer, and HTTP failures (Stage 4)", async () => {
    const jpegFetcher: SsrfFetcher = async () => ({
      status: 200,
      headers: { "content-type": "image/jpeg" },
      body: Buffer.from([0xff, 0xd8, 0xff]),
    });

    await expect(
      importEventFromUrl("https://example.com/profile.jpg", {
        fetcher: jpegFetcher,
        dnsLookup: publicDns,
      })
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_CONTENT_TYPE",
      status: 415,
      statusCode: 415,
    });

    const emptyPageFetcher: SsrfFetcher = async () => ({
      status: 200,
      headers: { "content-type": "text/html" },
      body: Buffer.from(
        "<html><head><title>Elevation.jpg - Google Drive</title></head><body>Sign in</body></html>"
      ),
    });

    await expect(
      importEventFromUrl("https://drive.google.com/file/d/abc/view", {
        fetcher: emptyPageFetcher,
        dnsLookup: publicDns,
      })
    ).rejects.toMatchObject({
      code: "NO_ROUTE_DATA_FOUND",
      status: 422,
    });

    const forbiddenFetcher: SsrfFetcher = async () => ({
      status: 403,
      headers: { "content-type": "text/html" },
      body: Buffer.from("Forbidden"),
    });

    try {
      await importEventFromUrl("https://example.com/blocked", {
        fetcher: forbiddenFetcher,
        dnsLookup: publicDns,
      });
      expect.unreachable("Should throw HTTP_ERROR");
    } catch (err) {
      expect(err).toBeInstanceOf(EventImportError);
      expect(err).toBeInstanceOf(UrlImportError);
      const uErr = err as UrlImportError;
      expect(uErr.code).toBe("HTTP_ERROR");
      expect(uErr.status).toBe(502);
      expect(uErr.fallbackHint).toBeTruthy();
    }
  });

  it("blocks private, loopback, link-local, non-http schemes, DNS rebinding, and SSRF redirects", async () => {
    const blockedUrls = [
      "file:///etc/passwd",
      "ftp://example.com/route.gpx",
      "http://user:pass@example.com/route.gpx",
      "http://127.0.0.1/",
      "http://0x7f000001/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://localhost:3000/api/health",
    ];

    for (const u of blockedUrls) {
      await expect(
        importEventFromUrl(u, { dnsLookup: publicDns })
      ).rejects.toMatchObject({
        code: "INVALID_URL",
        status: 400,
      });
    }

    // DNS resolving to private 10.0.0.5
    const privateDns: DnsLookupFn = async () => [
      { address: "10.0.0.5", family: 4 },
    ];
    await expect(
      importEventFromUrl("https://rebind.example.com/", {
        dnsLookup: privateDns,
      })
    ).rejects.toMatchObject({ code: "INVALID_URL" });

    // Redirect hop to 127.0.0.1
    const redirectFetcher: SsrfFetcher = async () => ({
      status: 302,
      headers: { location: "http://127.0.0.1/secret" },
      body: Buffer.alloc(0),
    });
    await expect(
      importEventFromUrl("https://example.com/redirect", {
        fetcher: redirectFetcher,
        dnsLookup: publicDns,
      })
    ).rejects.toMatchObject({ code: "INVALID_URL" });
  });

  it("allows exact FMR_TEST_ALLOWED_ORIGIN match while blocking other loopback ports/hosts", async () => {
    const pageHtml = fs.readFileSync(
      path.join(fixturesDir, "gpx-event-page.html"),
      "utf8"
    );
    const gpxText = fs.readFileSync(
      path.join(fixturesDir, "sample-loop.gpx"),
      "utf8"
    );

    const server = http.createServer((req, res) => {
      if (req.url === "/files/woodstock-5k.gpx") {
        res.writeHead(200, { "content-type": "application/gpx+xml" });
        res.end(gpxText);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(pageHtml);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP server address");
      }
      const port = address.port;
      const allowedOrigin = `http://127.0.0.1:${port}`;
      process.env.FMR_TEST_ALLOWED_ORIGIN = allowedOrigin;

      // Exact origin match succeeds (including relative .gpx follow-up fetch on same origin)
      const event = await importEventFromUrl(`${allowedOrigin}/race.html`);
      expect(event.name).toBe("Woodstock 5K Rolling Loop");
      expect(event.distanceMeters).toBeGreaterThan(3800);

      // Different loopback port, different loopback hostname, credentials, and non-http scheme MUST still fail
      await expect(
        validatePublicUrl(`http://127.0.0.1:${port + 1}/race.html`)
      ).rejects.toMatchObject({ code: "INVALID_URL" });

      await expect(
        validatePublicUrl("http://127.0.0.1:80/race.html")
      ).rejects.toMatchObject({ code: "INVALID_URL" });

      await expect(
        validatePublicUrl(`http://localhost:${port}/race.html`)
      ).rejects.toMatchObject({ code: "INVALID_URL" });

      await expect(
        validatePublicUrl(`http://user:pass@127.0.0.1:${port}/race.html`)
      ).rejects.toMatchObject({ code: "INVALID_URL" });

      await expect(
        validatePublicUrl("file:///etc/passwd")
      ).rejects.toMatchObject({ code: "INVALID_URL" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("scans past guard/empty RA.Sections.Maps.Viewer blocks in Stage 1", async () => {
    const raHtml = fs.readFileSync(
      path.join(fixturesDir, "runningahead-covered-bridges.html"),
      "utf8"
    );
    const modifiedRaHtml = raHtml.replace(
      'RA.UI.create("m_viewer", RA.Sections.Maps.Viewer,',
      'if (window.RA && RA.Sections.Maps.Viewer) { /* init guard */ } const _unused = RA.Sections.Maps.Viewer && {}; RA.UI.create("m_viewer", RA.Sections.Maps.Viewer,'
    );

    const event = await importEventFromHtml(modifiedRaHtml);
    expect(event.distanceMeters).toBe(21200);
    expect(event.elevationGainMeters).toBeCloseTo(194.97, 1);
    expect(event.rawPoints).toHaveLength(148);
  });

  it("falls back across broken Stage 2 links, synthesizes Stage 3 on 404, and interpolates KML elevations", async () => {
    const gpxText = fs.readFileSync(
      path.join(fixturesDir, "sample-loop.gpx"),
      "utf8"
    );

    // 1. First .gpx 404s -> second .gpx succeeds
    const multiLinkHtml = `<html><head><title>Multi Link Race</title></head><body>
      <a href="/broken.gpx">Broken GPX</a>
      <a href="/working.gpx">Working GPX</a>
    </body></html>`;
    const multiFetcher: SsrfFetcher = async (url) => {
      if (url.endsWith("/broken.gpx")) {
        return {
          status: 404,
          headers: {} as Record<string, string>,
          body: Buffer.from("Not Found"),
        };
      }
      if (url.endsWith("/working.gpx")) {
        return {
          status: 200,
          headers: { "content-type": "application/gpx+xml" },
          body: Buffer.from(gpxText),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from(multiLinkHtml),
      };
    };
    const multiEvent = await importEventFromUrl("https://example.com/multi", {
      fetcher: multiFetcher,
      dnsLookup: publicDns,
    });
    expect(multiEvent.rawPoints).toHaveLength(9);
    expect(multiEvent.distanceMeters).toBeGreaterThan(3800);

    // 2. Only .gpx link 404s -> falls through to Stage 3 prose synthesis
    const fallbackHtml = `<html><head><title>Fallback 10K</title></head><body>
      <a href="/missing.gpx">Download GPX</a>
      <p>10 km race. Elevation Gain: 1,200 ft.</p>
    </body></html>`;
    const fallbackFetcher: SsrfFetcher = async (url) => {
      if (url.endsWith("/missing.gpx")) {
        return {
          status: 404,
          headers: {} as Record<string, string>,
          body: Buffer.from("Not Found"),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from(fallbackHtml),
      };
    };
    const fallbackEvent = await importEventFromUrl(
      "https://example.com/fallback",
      {
        fetcher: fallbackFetcher,
        dnsLookup: publicDns,
      }
    );
    expect(fallbackEvent.sourceType).toBe("synthetic");
    expect(fallbackEvent.distanceMeters).toBe(10000);

    // 3. KML with trailing empty comma and missing middle elevation interpolates linearly
    const kmlText = `<?xml version="1.0" encoding="UTF-8"?>
      <kml xmlns="http://www.opengis.net/kml/2.2">
        <Placemark><LineString><coordinates>
          -72.5,43.6,100
          -72.5,43.605,
          -72.5,43.61,200
        </coordinates></LineString></Placemark>
      </kml>`;
    const kmlPage = `<html><head><title>KML Course</title></head><body><a href="/course.kml">KML</a></body></html>`;
    const kmlFetcher: SsrfFetcher = async (url) => {
      if (url.endsWith("/course.kml")) {
        return {
          status: 200,
          headers: { "content-type": "application/vnd.google-earth.kml+xml" },
          body: Buffer.from(kmlText),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from(kmlPage),
      };
    };
    const kmlEvent = await importEventFromUrl("https://example.com/kml", {
      fetcher: kmlFetcher,
      dnsLookup: publicDns,
    });
    expect(kmlEvent.rawPoints).toHaveLength(3);
    expect(kmlEvent.rawPoints?.[1].ele).toBe(150);
    expect(kmlEvent.elevationGainMeters).toBe(100);
    expect(kmlEvent.warnings).toContain(
      "Interpolated 1 missing KML elevation values"
    );
  });

  it("handles Stage 3 block boundaries, colon Gain/Loss prose, and combined Gain+Loss net delta", async () => {
    const html =
      "<div><h1>Alpine Classic</h1><p>10 km race. Elevation Gain: 1,200 ft. Elevation Loss: 800 ft.</p></div>";
    const event = await importEventFromHtml(html);

    expect(event.name).toBe("Alpine Classic");
    expect(event.sourceType).toBe("synthetic");
    expect(event.distanceMeters).toBe(10000);
    expect(event.elevationGainMeters).toBeGreaterThan(0);
    expect(event.netElevationMeters).toBeCloseTo(400 * 0.3048, 1);
  });

  it("executes real curl --http1.1 fallback over IPv6 --resolve and re-validates curl redirects", async () => {
    const gpxText = fs.readFileSync(
      path.join(fixturesDir, "sample-loop.gpx"),
      "utf8"
    );
    let requestCount = 0;
    const server = http.createServer((_req, res) => {
      requestCount++;
      if (requestCount === 1) {
        res.writeHead(403, {
          "content-type": "text/html",
          server: "cloudflare",
        });
        res.end("Just a moment...");
        return;
      }
      res.writeHead(200, { "content-type": "application/gpx+xml" });
      res.end(gpxText);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "::1", () => resolve());
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP server address");
      }
      const port = address.port;
      process.env.FMR_TEST_ALLOWED_ORIGIN = `http://cf-test.example:${port}`;
      const ipv6Dns: DnsLookupFn = async () => [{ address: "::1", family: 6 }];

      const event = await importEventFromUrl(
        `http://cf-test.example:${port}/course.gpx`,
        { dnsLookup: ipv6Dns }
      );
      expect(requestCount).toBe(2);
      expect(event.name).toBe("Woodstock 5K Rolling Loop");
      expect(event.rawPoints).toHaveLength(9);

      // Verify curlRunner 302 redirect to private IP still triggers SSRF INVALID_URL
      requestCount = 0;
      const redirectCurlRunner: CurlRunner = async () => ({
        status: 302,
        headers: { location: "http://127.0.0.1/internal" },
        body: Buffer.alloc(0),
      });
      await expect(
        importEventFromUrl(`http://cf-test.example:${port}/course.gpx`, {
          dnsLookup: ipv6Dns,
          curlRunner: redirectCurlRunner,
        })
      ).rejects.toMatchObject({ code: "INVALID_URL" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("sends TLS SNI hostname and validates certificate when connecting via pinned IP", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });
    const certPem = execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-x509",
        "-key",
        "/dev/stdin",
        "-subj",
        "/CN=sni-test.example",
        "-days",
        "1",
      ],
      { input: keyPem, encoding: "utf8" }
    );

    let observedSni: string | undefined;
    const tlsServer = tls.createServer(
      {
        key: keyPem,
        cert: certPem,
        SNICallback: (servername, cb) => {
          observedSni = servername;
          cb(null, tls.createSecureContext({ key: keyPem, cert: certPem }));
        },
      },
      (socket) => {
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
      }
    );

    await new Promise<void>((resolve) => {
      tlsServer.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = tlsServer.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP server address");
      }
      const port = address.port;
      process.env.FMR_TEST_ALLOWED_ORIGIN = `https://sni-test.example:${port}`;
      const v4Dns: DnsLookupFn = async () => [
        { address: "127.0.0.1", family: 4 },
      ];

      await expect(
        importEventFromUrl(`https://sni-test.example:${port}/test`, {
          dnsLookup: v4Dns,
        })
      ).rejects.toMatchObject({ code: "UNREACHABLE", status: 502 });

      expect(observedSni).toBe("sni-test.example");
    } finally {
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    }
  });

  it("extracts RunningAHEAD viewer iframe on FMR_TEST_ALLOWED_ORIGIN while blocking private-IP iframes", async () => {
    const raHtml = fs.readFileSync(
      path.join(fixturesDir, "runningahead-covered-bridges.html"),
      "utf8"
    );

    let allowedOrigin = "";
    let blockedIframeRequested = false;

    const server = http.createServer((req, res) => {
      if (req.url === "/runningahead-viewer.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(raHtml);
        return;
      }
      if (req.url === "/blocked-check") {
        blockedIframeRequested = true;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Covered Bridges</title></head><body>
        <h1>Covered Bridges Half Marathon</h1>
        <iframe src="http://127.0.0.1:1/blocked-check" title="Map"></iframe>
        <iframe src="${allowedOrigin}/runningahead-viewer.html" title="Course Map"></iframe>
      </body></html>`);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP server address");
      }
      allowedOrigin = `http://127.0.0.1:${address.port}`;
      process.env.FMR_TEST_ALLOWED_ORIGIN = allowedOrigin;

      const event = await importEventFromUrl(`${allowedOrigin}/race.html`);
      expect(blockedIframeRequested).toBe(false);
      expect(event.isEstimated).toBe(false);
      expect(event.distanceMeters).toBe(21200);
      expect(event.elevationGainMeters).toBeCloseTo(194.97, 1);
      expect(event.elevationLossMeters).toBeCloseTo(253.2, 1);
      expect(event.rawPoints).toHaveLength(148);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("calibrates Stage 3 prose synthesis gain and loss to match explicit elevation cues", async () => {
    const html = `<!doctype html><html><head><title>River Valley 10K</title></head><body>
      <h1>River Valley 10K</h1>
      <p>Join us for a 10K road race featuring 450 ft elevation gain and 450 ft elevation loss through scenic backroads.</p>
    </body></html>`;

    const event = await importEventFromHtml(html);
    const expectedMeters = 450 * 0.3048; // 137.16m
    expect(event.sourceType).toBe("synthetic");
    expect(event.distanceMeters).toBe(10000);
    expect(event.elevationGainMeters).toBeCloseTo(expectedMeters, 0);
    expect(event.elevationLossMeters).toBeCloseTo(expectedMeters, 0);
    expect(event.netElevationMeters).toBeCloseTo(0, 1);
  });

  it("enforces wall-clock timeout in defaultNodeFetch on hung and slow-trickling responses", async () => {
    const timers: ReturnType<typeof setInterval>[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === "/trickle") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.write("<html><body>");
        const iv = setInterval(() => {
          if (!res.destroyed) {
            res.write("x");
          }
        }, 40);
        timers.push(iv);
        req.on("close", () => clearInterval(iv));
        return;
      }
      // /hang never sends headers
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

      await expect(
        importEventFromUrl(`${allowedOrigin}/hang`, { timeoutMs: 120 })
      ).rejects.toMatchObject({
        code: "UNREACHABLE",
        status: 502,
      });

      await expect(
        importEventFromUrl(`${allowedOrigin}/trickle`, { timeoutMs: 120 })
      ).rejects.toMatchObject({
        code: "UNREACHABLE",
        status: 502,
      });
    } finally {
      for (const iv of timers) clearInterval(iv);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

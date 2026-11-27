import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { parseEventInput } from "@/lib/parsers";
import { parseCsv } from "@/lib/parsers/csv";
import { computeElevationMetrics, resampleProfile } from "@/lib/parsers/geo";
import { parseGpx } from "@/lib/parsers/gpx";
import { parseTcx } from "@/lib/parsers/tcx";
import {
  type DnsLookupFn,
  importEventFromHtml,
  importEventFromUrl,
  parseCurlOutput,
  type SsrfFetcher,
  UrlImportError,
  validatePublicUrl,
} from "@/lib/parsers/urlImporter";
import { EventImportError } from "@/lib/types";

const publicDns: DnsLookupFn = async () => [
  { address: "93.184.216.34", family: 4 },
];

describe("Tier 5 Adversarial Parsers Coverage (Gaps 1-5)", () => {
  const originalAllowedOrigin = process.env.FMR_TEST_ALLOWED_ORIGIN;

  afterEach(() => {
    if (originalAllowedOrigin === undefined) {
      delete process.env.FMR_TEST_ALLOWED_ORIGIN;
    } else {
      process.env.FMR_TEST_ALLOWED_ORIGIN = originalAllowedOrigin;
    }
  });

  // Gap 1: gpx.ts
  describe("gpx.ts boundary & adversarial cases", () => {
    it("rejects empty and BOM-only GPX with 400 INVALID_INPUT", () => {
      for (const empty of ["", "   \n\t ", "\uFEFF", "\uFEFF   "]) {
        expect(() => parseGpx(empty)).toThrowError(EventImportError);
        try {
          parseGpx(empty);
        } catch (err) {
          expect((err as EventImportError).status).toBe(400);
          expect((err as EventImportError).code).toBe("INVALID_INPUT");
        }
      }
    });

    it("rejects missing <gpx> root with 400 MALFORMED_XML, but self-closing <gpx/> with 422 NO_TRACK_POINTS", () => {
      try {
        parseGpx("<xml><foo/></xml>");
        expect.unreachable("Expected 400 MALFORMED_XML");
      } catch (err) {
        expect(err).toBeInstanceOf(EventImportError);
        expect((err as EventImportError).status).toBe(400);
        expect((err as EventImportError).code).toBe("MALFORMED_XML");
      }

      try {
        parseGpx("<gpx/>");
        expect.unreachable("Expected 422 NO_TRACK_POINTS");
      } catch (err) {
        expect(err).toBeInstanceOf(EventImportError);
        expect((err as EventImportError).status).toBe(422);
        expect((err as EventImportError).code).toBe("NO_TRACK_POINTS");
      }
    });

    it("rejects <2 points across trkpt, rtept, and wpt with 422 NO_TRACK_POINTS", () => {
      const singleTrk = `<gpx version="1.1"><trk><trkseg><trkpt lat="43.6" lon="-72.5"><ele>100</ele></trkpt></trkseg></trk></gpx>`;
      const singleRte = `<gpx version="1.1"><rte><rtept lat="43.6" lon="-72.5"><ele>100</ele></rtept></rte></gpx>`;
      const singleWpt = `<gpx version="1.1"><wpt lat="43.6" lon="-72.5"><ele>100</ele></wpt></gpx>`;
      for (const xml of [singleTrk, singleRte, singleWpt]) {
        try {
          parseGpx(xml);
          expect.unreachable("Expected 422 NO_TRACK_POINTS");
        } catch (err) {
          expect((err as EventImportError).status).toBe(422);
          expect((err as EventImportError).code).toBe("NO_TRACK_POINTS");
        }
      }
    });

    it("does not emit inter-segment gap warning when segment gap is <= 50m", () => {
      // Gap between seg1 end (43.6050) and seg2 start (43.6052) is ~22m <= 50m
      const gpx = `<?xml version="1.0" encoding="UTF-8"?>
        <gpx version="1.1"><trk><name>Close Segments</name>
          <trkseg>
            <trkpt lat="43.6000" lon="-72.5000"><ele>100</ele></trkpt>
            <trkpt lat="43.6050" lon="-72.5000"><ele>110</ele></trkpt>
          </trkseg>
          <trkseg>
            <trkpt lat="43.6052" lon="-72.5000"><ele>112</ele></trkpt>
            <trkpt lat="43.6100" lon="-72.5000"><ele>120</ele></trkpt>
          </trkseg>
        </trk></gpx>`;
      const event = parseGpx(gpx);
      expect(
        event.warnings?.some((w) => w.includes("inter-segment gaps excluded")) ??
          false
      ).toBe(false);
    });

    it("rejects invalid <rtept> coordinates with 422 INVALID_COORDINATES", () => {
      const badRte = `<gpx version="1.1"><rte>
        <rtept lat="43.6" lon="-72.5"><ele>100</ele></rtept>
        <rtept lat="91.5" lon="-72.5"><ele>110</ele></rtept>
      </rte></gpx>`;
      try {
        parseGpx(badRte);
        expect.unreachable("Expected 422 INVALID_COORDINATES");
      } catch (err) {
        expect((err as EventImportError).status).toBe(422);
        expect((err as EventImportError).code).toBe("INVALID_COORDINATES");
      }
    });
  });

  // Gap 2: tcx.ts
  describe("tcx.ts boundary & adversarial cases", () => {
    it("rejects empty TCX with 400 INVALID_INPUT and malformed/missing root with 400 MALFORMED_XML", () => {
      try {
        parseTcx("  \uFEFF ");
        expect.unreachable("Expected 400 INVALID_INPUT");
      } catch (err) {
        expect((err as EventImportError).status).toBe(400);
        expect((err as EventImportError).code).toBe("INVALID_INPUT");
      }

      try {
        parseTcx("<TrainingCenterDatabase><Broken>");
        expect.unreachable("Expected 400 MALFORMED_XML");
      } catch (err) {
        expect((err as EventImportError).status).toBe(400);
        expect((err as EventImportError).code).toBe("MALFORMED_XML");
      }

      try {
        parseTcx("<OtherRoot/>");
        expect.unreachable("Expected 400 MALFORMED_XML");
      } catch (err) {
        expect((err as EventImportError).status).toBe(400);
        expect((err as EventImportError).code).toBe("MALFORMED_XML");
      }
    });

    it("rejects self-closing <TrainingCenterDatabase/> and <2 trackpoints with 422 NO_TRACK_POINTS", () => {
      for (const xml of [
        "<TrainingCenterDatabase/>",
        `<TrainingCenterDatabase><Courses><Course><Name>One</Name><Track>
          <Trackpoint><DistanceMeters>0</DistanceMeters><AltitudeMeters>100</AltitudeMeters></Trackpoint>
        </Track></Course></Courses></TrainingCenterDatabase>`,
      ]) {
        try {
          parseTcx(xml);
          expect.unreachable("Expected 422 NO_TRACK_POINTS");
        } catch (err) {
          expect((err as EventImportError).status).toBe(422);
          expect((err as EventImportError).code).toBe("NO_TRACK_POINTS");
        }
      }
    });

    it("rejects invalid <Position> coordinates with 422 INVALID_COORDINATES", () => {
      const badLat = `<TrainingCenterDatabase><Courses><Course><Name>Bad</Name><Track>
        <Trackpoint><Position><LatitudeDegrees>43.6</LatitudeDegrees><LongitudeDegrees>-72.5</LongitudeDegrees></Position><AltitudeMeters>100</AltitudeMeters></Trackpoint>
        <Trackpoint><Position><LatitudeDegrees>95.0</LatitudeDegrees><LongitudeDegrees>-72.5</LongitudeDegrees></Position><AltitudeMeters>110</AltitudeMeters></Trackpoint>
      </Track></Course></Courses></TrainingCenterDatabase>`;
      const partialPos = `<TrainingCenterDatabase><Courses><Course><Name>Partial</Name><Track>
        <Trackpoint><Position><LatitudeDegrees>43.6</LatitudeDegrees></Position><AltitudeMeters>100</AltitudeMeters></Trackpoint>
        <Trackpoint><Position><LatitudeDegrees>43.61</LatitudeDegrees><LongitudeDegrees>-72.5</LongitudeDegrees></Position><AltitudeMeters>110</AltitudeMeters></Trackpoint>
      </Track></Course></Courses></TrainingCenterDatabase>`;
      for (const xml of [badLat, partialPos]) {
        try {
          parseTcx(xml);
          expect.unreachable("Expected 422 INVALID_COORDINATES");
        } catch (err) {
          expect((err as EventImportError).status).toBe(422);
          expect((err as EventImportError).code).toBe("INVALID_COORDINATES");
        }
      }
    });

    it("accumulates continuous distance on intra-lap <DistanceMeters> reset (>10m drop inside same lap)", () => {
      const intraLapTcx = `<?xml version="1.0" encoding="UTF-8"?>
        <TrainingCenterDatabase>
          <Activities><Activity><Id>IntraLapReset</Id>
            <Lap><Track>
              <Trackpoint><DistanceMeters>0</DistanceMeters><AltitudeMeters>100</AltitudeMeters></Trackpoint>
              <Trackpoint><DistanceMeters>1000</DistanceMeters><AltitudeMeters>120</AltitudeMeters></Trackpoint>
              <Trackpoint><DistanceMeters>0</DistanceMeters><AltitudeMeters>120</AltitudeMeters></Trackpoint>
              <Trackpoint><DistanceMeters>500</DistanceMeters><AltitudeMeters>135</AltitudeMeters></Trackpoint>
            </Track></Lap>
          </Activity></Activities>
        </TrainingCenterDatabase>`;
      const event = parseTcx(intraLapTcx);
      expect(event.distanceMeters).toBe(1500);
      expect(event.elevationGainMeters).toBe(35);
      expect(event.warnings).toContain(
        "Detected <DistanceMeters> lap reset; accumulated continuous total distance"
      );
    });
  });

  // Gap 3: csv.ts
  describe("csv.ts boundary & adversarial cases", () => {
    it("rejects empty/comment-only CSV, missing columns, and 1-col headerless CSV with 400 INVALID_INPUT", () => {
      for (const input of [
        "# comment only\n   \n# another",
        "time,heart_rate\n0,140\n60,150",
        "100\n200\n300",
      ]) {
        try {
          parseCsv(input);
          expect.unreachable(`Expected 400 INVALID_INPUT for: ${input}`);
        } catch (err) {
          expect(err).toBeInstanceOf(EventImportError);
          expect((err as EventImportError).status).toBe(400);
          expect((err as EventImportError).code).toBe("INVALID_INPUT");
        }
      }
    });

    it("rejects invalid lat/lon in CSV with 422 INVALID_COORDINATES", () => {
      const csv = "lat,lon,elevation_m\n43.6,-72.5,100\n43.6,-190.5,120";
      try {
        parseCsv(csv);
        expect.unreachable("Expected 422 INVALID_COORDINATES");
      } catch (err) {
        expect((err as EventImportError).status).toBe(422);
        expect((err as EventImportError).code).toBe("INVALID_COORDINATES");
      }
    });

    it("parses TSV (\\t) and escaped quotes (\"\") accurately", () => {
      const tsv =
        'distance_km\televation_m\tnotes\n0\t100\t"Start ""Gate"""\n2.5\t140\t"Mid, ""Hill"""\n5.0\t110\t"Finish"';
      const event = parseCsv(tsv);
      expect(event.distanceMeters).toBe(5000);
      expect(event.elevationGainMeters).toBe(40);
      expect(event.elevationLossMeters).toBe(30);
    });

    it("parses headerless 3-column GPS coordinates (lat, lon, ele) and populates rawPoints", () => {
      const gpsHeaderless = "43.6000,-72.5000,100\n43.6050,-72.5000,125\n43.6100,-72.5000,115";
      const event = parseCsv(gpsHeaderless);
      expect(event.rawPoints).toHaveLength(3);
      expect(event.distanceMeters).toBeGreaterThan(1100);
      expect(event.distanceMeters).toBeLessThan(1125);
      expect(event.elevationGainMeters).toBe(25);
      expect(event.elevationLossMeters).toBe(10);
    });
  });

  // Gap 4: urlImporter.ts
  describe("urlImporter.ts boundary, redirect, KML, curl & defaultNodeFetch coverage", () => {
    it("rejects empty HTML in importEventFromHtml with 400", async () => {
      await expect(importEventFromHtml("   \n  ")).rejects.toMatchObject({
        code: "NO_ROUTE_DATA_FOUND",
        status: 400,
      });
    });

    it("enforces maxRedirects and wraps malformed redirect Location header in 502 UrlImportError", async () => {
      const loopFetcher: SsrfFetcher = async () => ({
        status: 302,
        headers: { location: "https://example.com/next" },
        body: Buffer.alloc(0),
      });
      await expect(
        importEventFromUrl("https://example.com/start", {
          fetcher: loopFetcher,
          dnsLookup: publicDns,
          maxRedirects: 2,
        })
      ).rejects.toMatchObject({
        code: "HTTP_ERROR",
        status: 502,
      });

      const badRedirectFetcher: SsrfFetcher = async () => ({
        status: 302,
        headers: { location: "http://[::invalid" },
        body: Buffer.alloc(0),
      });
      try {
        await importEventFromUrl("https://example.com/start", {
          fetcher: badRedirectFetcher,
          dnsLookup: publicDns,
        });
        expect.unreachable("Expected UrlImportError");
      } catch (err) {
        expect(err).toBeInstanceOf(UrlImportError);
        expect((err as UrlImportError).code).toBe("HTTP_ERROR");
        expect((err as UrlImportError).status).toBe(502);
      }

      // Also malformed Location from curl fallback
      const server = http.createServer((_req, res) => {
        res.writeHead(403, {
          "content-type": "text/html",
          server: "cloudflare",
          "cf-ray": "abc123",
        });
        res.end("Cloudflare challenge");
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve())
      );
      try {
        const addr = server.address();
        if (!addr || typeof addr === "string") throw new Error("No port");
        const origin = `http://127.0.0.1:${addr.port}`;
        process.env.FMR_TEST_ALLOWED_ORIGIN = origin;
        await expect(
          importEventFromUrl(`${origin}/cf`, {
            curlRunner: async () => ({
              status: 302,
              headers: { location: "http://[::bad" },
              body: Buffer.alloc(0),
            }),
          })
        ).rejects.toBeInstanceOf(UrlImportError);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("imports direct .tcx, .csv, and .kml URLs as well as text/plain HTML and Stage 2 .tcx links", async () => {
      const tcxBody = `<?xml version="1.0"?><TrainingCenterDatabase><Courses><Course><Name>Direct TCX</Name><Track>
        <Trackpoint><DistanceMeters>0</DistanceMeters><AltitudeMeters>100</AltitudeMeters></Trackpoint>
        <Trackpoint><DistanceMeters>1000</DistanceMeters><AltitudeMeters>130</AltitudeMeters></Trackpoint>
      </Track></Course></Courses></TrainingCenterDatabase>`;
      const csvBody = "distance_km,elevation_m\n0,50\n5,90";
      const kmlBody = `<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2">
        <Placemark><LineString><coordinates>-72.5,43.6,100 -72.5,43.61,150</coordinates></LineString></Placemark>
      </kml>`;

      const tcxRes = await importEventFromUrl("https://example.com/c.tcx", {
        dnsLookup: publicDns,
        fetcher: async () => ({
          status: 200,
          headers: { "content-type": "application/vnd.garmin.tcx+xml" },
          body: Buffer.from(tcxBody),
        }),
      });
      expect(tcxRes.sourceType).toBe("url");
      expect(tcxRes.distanceMeters).toBe(1000);

      const csvRes = await importEventFromUrl("https://example.com/c.csv", {
        dnsLookup: publicDns,
        fetcher: async () => ({
          status: 200,
          headers: { "content-type": "text/csv" },
          body: Buffer.from(csvBody),
        }),
      });
      expect(csvRes.distanceMeters).toBe(5000);

      const kmlRes = await importEventFromUrl("https://example.com/course.kml", {
        dnsLookup: publicDns,
        fetcher: async () => ({
          status: 200,
          headers: { "content-type": "application/vnd.google-earth.kml+xml" },
          body: Buffer.from(kmlBody),
        }),
      });
      expect(kmlRes.sourceType).toBe("url");
      expect(kmlRes.distanceMeters).toBeGreaterThan(1100);
      expect(kmlRes.elevationGainMeters).toBe(50);

      const kmlXmlRes = await importEventFromUrl("https://example.com/feed", {
        dnsLookup: publicDns,
        fetcher: async () => ({
          status: 200,
          headers: { "content-type": "application/xml" },
          body: Buffer.from(kmlBody),
        }),
      });
      expect(kmlXmlRes.elevationGainMeters).toBe(50);

      // text/plain HTML
      const textPlainHtml = await importEventFromUrl("https://example.com/plain", {
        dnsLookup: publicDns,
        fetcher: async () => ({
          status: 200,
          headers: { "content-type": "text/plain" },
          body: Buffer.from("<html><body><h1>Plain 5K</h1><p>5 km flat race</p></body></html>"),
        }),
      });
      expect(textPlainHtml.distanceMeters).toBe(5000);

      // Stage 2 .tcx link inside HTML
      const stage2Tcx = await importEventFromUrl("https://example.com/race", {
        dnsLookup: publicDns,
        fetcher: async (u) => {
          if (u.endsWith("/course.tcx")) {
            return {
              status: 200,
              headers: { "content-type": "application/vnd.garmin.tcx+xml" },
              body: Buffer.from(tcxBody),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: Buffer.from('<html><body><a href="/course.tcx">TCX</a></body></html>'),
          };
        },
      });
      expect(stage2Tcx.distanceMeters).toBe(1000);
    });

    it("calibrates Stage 3 prose strictly when explicitGainMeters <= Math.max(0, endDelta), supports hill bumps, and JSON-LD @graph", async () => {
      const zeroGainHtml =
        "<html><head><title>Flat 5K</title></head><body><p>5k rolling course with elevation gain: 0 m and elevation loss: 0 m.</p></body></html>";
      const zeroRes = await importEventFromHtml(zeroGainHtml);
      expect(zeroRes.elevationGainMeters).toBe(0);
      expect(zeroRes.elevationLossMeters).toBe(0);
      expect(zeroRes.netElevationMeters).toBe(0);

      const uphillOnlyHtml =
        "<html><head><title>Climb 10K</title></head><body><p>10k race with elevation gain: 100 m and elevation loss: 0 m.</p></body></html>";
      const uphillRes = await importEventFromHtml(uphillOnlyHtml);
      expect(uphillRes.elevationGainMeters).toBeCloseTo(100, 1);
      expect(uphillRes.elevationLossMeters).toBeCloseTo(0, 1);
      expect(uphillRes.netElevationMeters).toBeCloseTo(100, 1);

      const graphAndHillHtml = `<html><head>
        <script type="application/ld+json">
          {"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Site"},{"@type":"SportsEvent","name":"Graph 10 Miler","description":"10 mile course with a steep hill around mile 5."}]}
        </script>
      </head><body><p>10 mile course with a steep hill around mile 5 and gentle hill at the 2-mile marker.</p></body></html>`;
      const graphRes = await importEventFromHtml(graphAndHillHtml);
      expect(graphRes.name).toBe("Graph 10 Miler");
      expect(graphRes.distanceMeters).toBeCloseTo(16093.44, 0);
      expect(graphRes.elevationGainMeters).toBeGreaterThan(20);
    });

    it("enforces defaultNodeFetch Content-Length, streaming maxBytes, and timeout ordering against real HTTP server", async () => {
      const server = http.createServer((req, res) => {
        if (req.url === "/big-header") {
          res.writeHead(200, {
            "content-type": "text/html",
            "content-length": "99999999",
          });
          res.end("<html></html>");
          return;
        }
        if (req.url === "/big-stream") {
          res.writeHead(200, { "content-type": "text/html" });
          res.write("<html><body>" + "A".repeat(2048));
          res.end("</body></html>");
          return;
        }
        if (req.url === "/slow") {
          res.writeHead(200, { "content-type": "text/html" });
          // Never ends before 80ms timeout
          setTimeout(() => {
            if (!res.destroyed) res.end("<html></html>");
          }, 400);
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve())
      );

      try {
        const addr = server.address();
        if (!addr || typeof addr === "string") throw new Error("No port");
        const origin = `http://127.0.0.1:${addr.port}`;
        process.env.FMR_TEST_ALLOWED_ORIGIN = origin;

        await expect(
          importEventFromUrl(`${origin}/big-header`, {
            maxHtmlBytes: 512,
            enableCurlFallback: false,
          })
        ).rejects.toMatchObject({ code: "HTTP_ERROR", status: 502 });

        await expect(
          importEventFromUrl(`${origin}/big-stream`, {
            maxHtmlBytes: 512,
            enableCurlFallback: false,
          })
        ).rejects.toMatchObject({ code: "HTTP_ERROR", status: 502 });

        await expect(
          importEventFromUrl(`${origin}/slow`, {
            timeoutMs: 80,
            enableCurlFallback: false,
          })
        ).rejects.toMatchObject({ code: "UNREACHABLE", status: 502 });
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("parses HTTP 100 Continue headers in parseCurlOutput and rejects malformed curl buffers", () => {
      const raw100 = Buffer.from(
        "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: text/html\r\nX-Custom: a\r\nX-Custom: b\r\n\r\n<html>OK</html>",
        "utf8"
      );
      const parsed = parseCurlOutput(raw100);
      expect(parsed.status).toBe(200);
      expect(parsed.headers["content-type"]).toBe("text/html");
      expect(parsed.headers["x-custom"]).toBe("a, b");
      expect(parsed.body.toString("utf8")).toBe("<html>OK</html>");

      expect(() => parseCurlOutput(Buffer.from("no header separator"))).toThrow(
        UrlImportError
      );
    });

    it("blocks 0.0.0.0, 100.64.0.1, fc00::, fe80::, ::ffff:127.0.0.1, and rejects empty DNS []", async () => {
      for (const blocked of [
        "http://0.0.0.0/",
        "http://100.64.0.1/",
        "http://[fc00::1]/",
        "http://[fe80::1]/",
        "http://[::ffff:127.0.0.1]/",
      ]) {
        await expect(
          validatePublicUrl(blocked, publicDns)
        ).rejects.toMatchObject({
          code: "INVALID_URL",
          status: 400,
        });
      }

      const emptyDns: DnsLookupFn = async () => [];
      await expect(
        validatePublicUrl("https://empty.example.com/", emptyDns)
      ).rejects.toMatchObject({
        code: "UNREACHABLE",
        status: 502,
      });
    });
  });

  // Gap 5: geo.ts & index.ts
  describe("geo.ts & parsers/index.ts boundary cases", () => {
    it("handles resampleProfile([], 100), resampleProfile(..., 1), computeElevationMetrics([]), and NaN deadband", () => {
      expect(() => resampleProfile([])).toThrow(EventImportError);

      const one = resampleProfile(
        [
          { distMeters: 0, eleMeters: 125 },
          { distMeters: 1000, eleMeters: 175 },
        ],
        1
      );
      expect(one).toEqual([{ distMeters: 0, normDist: 0, eleMeters: 125 }]);

      expect(computeElevationMetrics([])).toEqual({
        elevationGainMeters: 0,
        elevationLossMeters: 0,
        netElevationMeters: 0,
        minElevationMeters: 0,
        maxElevationMeters: 0,
      });

      const nanDeadband = computeElevationMetrics(
        [
          { distMeters: 0, eleMeters: 100 },
          { distMeters: 500, eleMeters: 150 },
        ],
        Number.NaN
      );
      expect(nanDeadband.elevationGainMeters).toBe(50);
      expect(nanDeadband.netElevationMeters).toBe(50);
    });

    it("rejects <kml> in parseEventInput with 400 UNSUPPORTED_FORMAT and routes by filename extension", () => {
      try {
        parseEventInput('<?xml version="1.0"?><kml><Placemark/></kml>');
        expect.unreachable("Expected 400 UNSUPPORTED_FORMAT");
      } catch (err) {
        expect(err).toBeInstanceOf(EventImportError);
        expect((err as EventImportError).status).toBe(400);
        expect((err as EventImportError).code).toBe("UNSUPPORTED_FORMAT");
      }

      const tsvByExt = parseEventInput("0\t100\n2\t130", {
        filename: "hill.tsv",
      });
      expect(tsvByExt.sourceType).toBe("csv");
      expect(tsvByExt.distanceMeters).toBe(2000);
      expect(tsvByExt.elevationGainMeters).toBe(30);
    });
  });
});

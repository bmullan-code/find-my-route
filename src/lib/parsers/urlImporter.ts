import { execFile } from "node:child_process";
import type { LookupAddress, LookupOptions } from "node:dns";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { promisify } from "node:util";
import * as cheerio from "cheerio";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { EventImportError, GeoPoint, TargetEventProfile } from "../types";
import { parseCsv } from "./csv";
import {
  buildTargetEventProfile,
  computeElevationMetrics,
  haversineMeters,
  interpolateMissingElevations,
  isValidLatLon,
  stripBom,
} from "./geo";
import { parseGpx } from "./gpx";
import { parseTcx } from "./tcx";

const execFileAsync = promisify(execFile);

const METERS_PER_MILE = 1609.344;
const METERS_PER_FOOT = 0.3048;

const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,text/csv,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

// Note: Do NOT add ::ffff:0:0/96 to BlockList — in Node 24 it causes all IPv4 checks to match!
const PRIVATE_IP_BLOCKLIST = (() => {
  const bl = new net.BlockList();
  bl.addSubnet("0.0.0.0", 8, "ipv4");
  bl.addSubnet("10.0.0.0", 8, "ipv4");
  bl.addSubnet("100.64.0.0", 10, "ipv4");
  bl.addSubnet("127.0.0.0", 8, "ipv4");
  bl.addSubnet("169.254.0.0", 16, "ipv4");
  bl.addSubnet("172.16.0.0", 12, "ipv4");
  bl.addSubnet("192.168.0.0", 16, "ipv4");
  bl.addSubnet("224.0.0.0", 4, "ipv4");
  bl.addSubnet("240.0.0.0", 4, "ipv4");

  bl.addAddress("::", "ipv6");
  bl.addAddress("::1", "ipv6");
  bl.addSubnet("fc00::", 7, "ipv6");
  bl.addSubnet("fe80::", 10, "ipv6");
  bl.addSubnet("ff00::", 8, "ipv6");
  return bl;
})();

export type UrlImportErrorCode =
  | "INVALID_URL"
  | "UNREACHABLE"
  | "HTTP_ERROR"
  | "UNSUPPORTED_CONTENT_TYPE"
  | "NO_ROUTE_DATA_FOUND";

export class UrlImportError extends EventImportError {
  readonly upstreamStatus?: number;

  constructor(
    code: UrlImportErrorCode,
    message: string,
    statusCode: number,
    fallbackHint?: string,
    upstreamStatus?: number
  ) {
    super(code, message, statusCode, fallbackHint);
    this.name = "UrlImportError";
    this.upstreamStatus = upstreamStatus;
  }
}

export interface FetchResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export type SsrfFetcher = (
  url: string,
  context: {
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
    pinnedIp: string;
    family: 4 | 6;
  }
) => Promise<FetchResult>;

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

export type CurlRunner = (
  target: ValidatedUrlTarget,
  timeoutMs: number,
  maxBytes: number
) => Promise<FetchResult | null>;

export interface UrlImporterOptions {
  timeoutMs?: number;
  maxHtmlBytes?: number;
  maxRouteFileBytes?: number;
  maxRedirects?: number;
  enableCurlFallback?: boolean;
  fetcher?: SsrfFetcher;
  dnsLookup?: DnsLookupFn;
  curlRunner?: CurlRunner;
}

export interface ValidatedUrlTarget {
  url: URL;
  pinnedIp: string;
  family: 4 | 6;
  isAllowedTestOrigin: boolean;
}

function defaultDnsLookup(
  hostname: string,
  options: { all: true }
): Promise<Array<{ address: string; family: number }>> {
  return dns.lookup(hostname, options);
}

function isBlockedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    return PRIVATE_IP_BLOCKLIST.check(ip, "ipv4");
  }
  if (family === 6) {
    return PRIVATE_IP_BLOCKLIST.check(ip, "ipv6");
  }
  return true;
}

export async function validatePublicUrl(
  rawUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup
): Promise<ValidatedUrlTarget> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new UrlImportError("INVALID_URL", "URL cannot be empty.", 400);
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new UrlImportError("INVALID_URL", "Invalid URL syntax.", 400);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UrlImportError(
      "INVALID_URL",
      `Unsupported URL scheme '${url.protocol}'. Only http and https are allowed.`,
      400
    );
  }

  if (url.username || url.password) {
    throw new UrlImportError(
      "INVALID_URL",
      "URLs with embedded credentials are not allowed.",
      400
    );
  }

  const allowedOriginEnv = process.env.FMR_TEST_ALLOWED_ORIGIN?.trim();
  const isAllowedTestOrigin = Boolean(
    allowedOriginEnv &&
      (allowedOriginEnv.startsWith("http://") ||
        allowedOriginEnv.startsWith("https://")) &&
      url.origin === allowedOriginEnv
  );

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) {
    throw new UrlImportError("INVALID_URL", "URL is missing a hostname.", 400);
  }

  if (!isAllowedTestOrigin) {
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      throw new UrlImportError(
        "INVALID_URL",
        "Local and internal hostnames are not allowed.",
        400
      );
    }

    const literalFamily = net.isIP(host);
    if (literalFamily !== 0) {
      if (isBlockedIp(host)) {
        throw new UrlImportError(
          "INVALID_URL",
          "Private, loopback, or link-local IP addresses are not allowed.",
          400
        );
      }
      return {
        url,
        pinnedIp: host,
        family: literalFamily as 4 | 6,
        isAllowedTestOrigin: false,
      };
    }

    let addrs: Array<{ address: string; family: number }>;
    try {
      addrs = await dnsLookup(host, { all: true });
    } catch {
      throw new UrlImportError(
        "UNREACHABLE",
        `Could not resolve hostname '${host}'.`,
        502,
        "Check the URL spelling or copy the page HTML into 'Paste Data'."
      );
    }

    if (!addrs || addrs.length === 0) {
      throw new UrlImportError(
        "UNREACHABLE",
        `DNS resolution returned no addresses for '${host}'.`,
        502
      );
    }

    for (const addr of addrs) {
      if (isBlockedIp(addr.address)) {
        throw new UrlImportError(
          "INVALID_URL",
          "Hostname resolves to a private, loopback, or link-local IP address.",
          400
        );
      }
    }

    return {
      url,
      pinnedIp: addrs[0].address,
      family: (addrs[0].family === 6 ? 6 : 4) as 4 | 6,
      isAllowedTestOrigin: false,
    };
  }

  // Exact match with FMR_TEST_ALLOWED_ORIGIN
  const literalFamily = net.isIP(host);
  if (literalFamily !== 0) {
    return {
      url,
      pinnedIp: host,
      family: literalFamily as 4 | 6,
      isAllowedTestOrigin: true,
    };
  }

  let addrs: Array<{ address: string; family: number }>;
  try {
    addrs = await dnsLookup(host, { all: true });
  } catch {
    throw new UrlImportError(
      "UNREACHABLE",
      `Could not resolve test origin hostname '${host}'.`,
      502
    );
  }

  if (!addrs || addrs.length === 0) {
    throw new UrlImportError(
      "UNREACHABLE",
      `DNS resolution returned no addresses for '${host}'.`,
      502
    );
  }

  return {
    url,
    pinnedIp: addrs[0].address,
    family: (addrs[0].family === 6 ? 6 : 4) as 4 | 6,
    isAllowedTestOrigin: true,
  };
}

function normalizeHeaders(
  raw: http.IncomingHttpHeaders
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

async function defaultNodeFetch(
  targetUrl: string,
  context: {
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
    pinnedIp: string;
    family: 4 | 6;
  }
): Promise<FetchResult> {
  const parsed = new URL(targetUrl);
  const client = parsed.protocol === "https:" ? https : http;

  return new Promise<FetchResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeRes: http.IncomingMessage | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };

    const succeed = (result: FetchResult) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(result);
      }
    };

    const createTimeoutError = () =>
      new UrlImportError(
        "UNREACHABLE",
        `Request timed out after ${context.timeoutMs} ms.`,
        502,
        "The site took too long to respond. Try pasting the webpage HTML or uploading a GPX/TCX/CSV file."
      );

    const hostNoBrackets = parsed.hostname.replace(/^\[|\]$/g, "");
    const req = client.request(
      parsed,
      {
        method: "GET",
        agent: false,
        ...(parsed.protocol === "https:" && net.isIP(hostNoBrackets) === 0
          ? { servername: hostNoBrackets }
          : {}),
        headers: context.headers,
        timeout: context.timeoutMs,
        lookup: ((
          _hostname: string,
          opts: LookupOptions,
          cb: (
            err: NodeJS.ErrnoException | null,
            address: string | LookupAddress[],
            family?: number
          ) => void
        ) => {
          if (opts && opts.all) {
            cb(null, [{ address: context.pinnedIp, family: context.family }]);
          } else {
            cb(null, context.pinnedIp, context.family);
          }
        }) as net.LookupFunction,
      },
      (res) => {
        activeRes = res;
        const headers = normalizeHeaders(res.headers);
        const contentLen = headers["content-length"]
          ? Number(headers["content-length"])
          : undefined;
        if (
          contentLen !== undefined &&
          Number.isFinite(contentLen) &&
          contentLen > context.maxBytes
        ) {
          res.destroy();
          fail(
            new UrlImportError(
              "HTTP_ERROR",
              `Response size (${contentLen} bytes) exceeds maximum limit.`,
              502
            )
          );
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;

        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > context.maxBytes) {
            res.destroy();
            fail(
              new UrlImportError(
                "HTTP_ERROR",
                `Response exceeded maximum size of ${context.maxBytes} bytes.`,
                502
              )
            );
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          succeed({
            status: res.statusCode ?? 0,
            headers,
            body: Buffer.concat(chunks),
          });
        });

        res.on("error", (err) => {
          fail(
            new UrlImportError(
              "UNREACHABLE",
              `Network error reading response: ${err.message}`,
              502
            )
          );
        });
      }
    );

    timer = setTimeout(() => {
      if (settled) return;
      fail(createTimeoutError());
      activeRes?.destroy();
      req.destroy();
    }, context.timeoutMs);

    req.on("timeout", () => {
      if (settled) return;
      fail(createTimeoutError());
      activeRes?.destroy();
      req.destroy();
    });

    req.on("error", (err) => {
      fail(
        new UrlImportError(
          "UNREACHABLE",
          `Failed to connect to upstream server: ${err.message}`,
          502,
          "Verify the URL is reachable or paste the page HTML into 'Paste Data'."
        )
      );
    });

    req.end();
  });
}

function isCloudflareChallenge(
  status: number,
  headers: Record<string, string>,
  bodyText: string
): boolean {
  if (status !== 403 && status !== 503) return false;
  const server = headers["server"] ?? "";
  const cfRay = headers["cf-ray"] ?? "";
  const setCookie = headers["set-cookie"] ?? "";
  return (
    /cloudflare/i.test(server) ||
    Boolean(cfRay) ||
    /__cf_bm/i.test(setCookie) ||
    /cloudflare|error 403 forbidden/i.test(bodyText)
  );
}

export function parseCurlOutput(raw: Buffer): FetchResult {
  const crlfSep = Buffer.from("\r\n\r\n");
  const lfSep = Buffer.from("\n\n");

  let remaining = raw;
  for (;;) {
    let headerEnd = remaining.indexOf(crlfSep);
    let sepLen = 4;
    const lfIdx = remaining.indexOf(lfSep);
    if (headerEnd === -1 || (lfIdx !== -1 && lfIdx < headerEnd)) {
      headerEnd = lfIdx;
      sepLen = 2;
    }

    if (headerEnd === -1) {
      throw new UrlImportError(
        "UNREACHABLE",
        "Malformed HTTP response from curl fallback.",
        502
      );
    }

    const headerText = remaining.subarray(0, headerEnd).toString("utf8");
    const body = remaining.subarray(headerEnd + sepLen);
    const lines = headerText.split(/\r?\n/);
    const statusLine = lines[0] ?? "";
    const statusMatch = /^HTTP\/\S+\s+(\d{3})/i.exec(statusLine);
    const status = statusMatch ? Number(statusMatch[1]) : 0;

    if (
      status >= 100 &&
      status < 200 &&
      (body.indexOf(crlfSep) !== -1 || body.indexOf(lfSep) !== -1)
    ) {
      remaining = body;
      continue;
    }

    const headers: Record<string, string> = {};
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim();
      headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
    }

    return { status, headers, body };
  }
}

async function fetchWithCurlFallback(
  target: ValidatedUrlTarget,
  timeoutMs: number,
  maxBytes: number
): Promise<FetchResult | null> {
  const port =
    target.url.port || (target.url.protocol === "https:" ? "443" : "80");
  const hostname = target.url.hostname.replace(/^\[|\]$/g, "");
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  const resolveTarget =
    target.family === 6 ? `[${target.pinnedIp}]` : target.pinnedIp;
  const resolveArgs =
    net.isIP(hostname) === 0
      ? ["--resolve", `${hostname}:${port}:${resolveTarget}`]
      : [];

  try {
    const { stdout } = await execFileAsync(
      "curl",
      [
        "-sS",
        "--http1.1",
        "--proto",
        "=http,https",
        "--max-redirs",
        "0",
        "--max-time",
        String(timeoutSec),
        "--max-filesize",
        String(maxBytes),
        ...resolveArgs,
        "-D",
        "-",
        "-A",
        DEFAULT_HEADERS["User-Agent"],
        "-H",
        `Accept: ${DEFAULT_HEADERS["Accept"]}`,
        "-H",
        `Accept-Language: ${DEFAULT_HEADERS["Accept-Language"]}`,
        target.url.toString(),
      ],
      {
        encoding: "buffer",
        maxBuffer: maxBytes + 256 * 1024,
      }
    );

    return parseCurlOutput(stdout);
  } catch {
    return null;
  }
}

function resolveRedirectUrl(locationHeader: string, baseUrl: URL): string {
  try {
    return new URL(locationHeader, baseUrl).toString();
  } catch {
    throw new UrlImportError(
      "HTTP_ERROR",
      "Upstream server returned an invalid redirect Location header.",
      502
    );
  }
}

async function ssrfSafeFetch(
  rawUrl: string,
  maxBytes: number,
  options: UrlImporterOptions = {}
): Promise<{ finalUrl: string; result: FetchResult }> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxRedirects = options.maxRedirects ?? 5;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const fetcher = options.fetcher ?? defaultNodeFetch;
  const enableCurlFallback = options.enableCurlFallback ?? true;

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validated = await validatePublicUrl(currentUrl, dnsLookup);
    let result = await fetcher(validated.url.toString(), {
      headers: { ...DEFAULT_HEADERS },
      timeoutMs,
      maxBytes,
      pinnedIp: validated.pinnedIp,
      family: validated.family,
    });

    if (
      [301, 302, 303, 307, 308].includes(result.status) &&
      result.headers["location"]
    ) {
      if (hop === maxRedirects) {
        throw new UrlImportError(
          "HTTP_ERROR",
          `Exceeded maximum redirects (${maxRedirects}).`,
          502
        );
      }
      currentUrl = resolveRedirectUrl(
        result.headers["location"],
        validated.url
      );
      continue;
    }

    if (
      !options.fetcher &&
      enableCurlFallback &&
      isCloudflareChallenge(
        result.status,
        result.headers,
        result.body.toString("utf8", 0, 1024)
      )
    ) {
      const curlResult = await (options.curlRunner ?? fetchWithCurlFallback)(
        validated,
        timeoutMs,
        maxBytes
      );
      if (curlResult) {
        if (
          [301, 302, 303, 307, 308].includes(curlResult.status) &&
          curlResult.headers["location"]
        ) {
          if (hop === maxRedirects) {
            throw new UrlImportError(
              "HTTP_ERROR",
              `Exceeded maximum redirects (${maxRedirects}).`,
              502
            );
          }
          currentUrl = resolveRedirectUrl(
            curlResult.headers["location"],
            validated.url
          );
          continue;
        }
        result = curlResult;
      }
    }

    if (result.status >= 400 || result.status === 0) {
      throw new UrlImportError(
        "HTTP_ERROR",
        `Upstream server returned HTTP ${result.status}.`,
        502,
        `This site blocked automated fetching (HTTP ${result.status}). Open the URL in your browser, copy the page HTML or course details, and paste them into 'Paste Data' (or upload a GPX/TCX/CSV file).`,
        result.status
      );
    }

    return { finalUrl: validated.url.toString(), result };
  }

  throw new UrlImportError("HTTP_ERROR", "Redirect loop detected.", 502);
}

function extractBalancedJsonAfter(
  text: string,
  marker: string,
  predicate?: (obj: Record<string, unknown>) => boolean
): Record<string, unknown> | null {
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const markerIdx = text.indexOf(marker, searchFrom);
    if (markerIdx === -1) return null;

    const startIdx = text.indexOf("{", markerIdx + marker.length);
    if (startIdx === -1) return null;

    let depth = 0;
    let inStr = false;
    let esc = false;

    for (let i = startIdx; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === "\\") {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
      } else {
        if (ch === '"') {
          inStr = true;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
          if (depth === 0) {
            const slice = text.slice(startIdx, i + 1);
            try {
              const parsed = JSON.parse(slice) as Record<string, unknown>;
              if (
                parsed &&
                typeof parsed === "object" &&
                (!predicate || predicate(parsed))
              ) {
                return parsed;
              }
            } catch {
              // continue scanning subsequent marker occurrences
            }
            break;
          }
        }
      }
    }

    searchFrom = markerIdx + marker.length;
  }
  return null;
}

function buildRunningAheadProfile(
  viewerData: Record<string, unknown>,
  options: {
    preferredName?: string;
    iframeTitle?: string;
    sourceType: "url" | "html";
    sourceUrl?: string;
  }
): TargetEventProfile | null {
  const mapObj = viewerData.map as
    | {
        route?: Array<{ lat?: number; lng?: number; lon?: number }>;
        elevation?: Array<{ dist?: number; ele?: number }>;
      }
    | undefined;

  if (!mapObj || !Array.isArray(mapObj.elevation) || mapObj.elevation.length < 2) {
    return null;
  }

  const samples: Array<{ distMeters: number; eleMeters: number }> = [];
  let lastDist = 0;
  for (let i = 0; i < mapObj.elevation.length; i++) {
    const pt = mapObj.elevation[i];
    if (typeof pt?.ele !== "number" || !Number.isFinite(pt.ele)) continue;
    const dist =
      typeof pt.dist === "number" && Number.isFinite(pt.dist)
        ? pt.dist
        : i === 0
          ? 0
          : lastDist;
    lastDist = dist;
    samples.push({ distMeters: dist, eleMeters: pt.ele });
  }

  if (samples.length < 2) return null;

  const rawPoints: GeoPoint[] = [];
  if (Array.isArray(mapObj.route)) {
    let cumDist = 0;
    let prev: { lat: number; lon: number } | undefined;
    for (const pt of mapObj.route) {
      const lat = pt?.lat;
      const lon = pt?.lng ?? pt?.lon;
      if (
        typeof lat === "number" &&
        typeof lon === "number" &&
        isValidLatLon(lat, lon)
      ) {
        if (prev) {
          cumDist += haversineMeters(prev.lat, prev.lon, lat, lon);
        }
        rawPoints.push({ lat, lon, distMeters: cumDist });
        prev = { lat, lon };
      }
    }
  }

  const name =
    options.preferredName?.trim() ||
    options.iframeTitle?.trim() ||
    "RunningAHEAD Course";

  return buildTargetEventProfile({
    name,
    sourceType: options.sourceType,
    sourceUrl: options.sourceUrl,
    isEstimated: false,
    samples,
    rawPoints: rawPoints.length > 0 ? rawPoints : undefined,
    deadbandMeters: 0,
  });
}

function parseKml(
  kmlText: string,
  options: { sourceType: "url" | "html"; sourceUrl?: string; name?: string }
): TargetEventProfile {
  const cleaned = stripBom(kmlText).trim();
  if (XMLValidator.validate(cleaned) !== true) {
    throw new UrlImportError("NO_ROUTE_DATA_FOUND", "Invalid KML XML.", 422);
  }

  const parser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    parseTagValue: false,
    isArray: (tag) => ["Placemark", "LineString", "Track", "coord"].includes(tag),
  });
  const parsed = parser.parse(cleaned) as Record<string, unknown>;

  const coordsList: Array<{ lat: number; lon: number; ele?: number }> = [];
  const collectCoordsText = (text: string) => {
    const tokens = text.trim().split(/\s+/);
    for (const tok of tokens) {
      const rawParts = tok.split(",");
      const lon = Number(rawParts[0]);
      const lat = Number(rawParts[1]);
      const ele =
        rawParts.length >= 3 &&
        rawParts[2].trim() !== "" &&
        Number.isFinite(Number(rawParts[2]))
          ? Number(rawParts[2])
          : undefined;
      if (rawParts.length >= 2 && isValidLatLon(lat, lon)) {
        coordsList.push({ lat, lon, ele });
      }
    }
  };

  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (typeof rec.coordinates === "string") {
      collectCoordsText(rec.coordinates);
    }
    if (Array.isArray(rec.coord)) {
      for (const c of rec.coord) {
        if (typeof c === "string") {
          const rawParts = c.trim().split(/\s+/);
          const lon = Number(rawParts[0]);
          const lat = Number(rawParts[1]);
          const ele =
            rawParts.length >= 3 &&
            rawParts[2].trim() !== "" &&
            Number.isFinite(Number(rawParts[2]))
              ? Number(rawParts[2])
              : undefined;
          if (rawParts.length >= 2 && isValidLatLon(lat, lon)) {
            coordsList.push({ lat, lon, ele });
          }
        }
      }
    }
    for (const v of Object.values(rec)) {
      walk(v);
    }
  };
  walk(parsed);

  if (coordsList.length < 2) {
    throw new EventImportError("NO_TRACK_POINTS", "No KML route points found.", 422);
  }

  const { elevations, missingCount } = interpolateMissingElevations(
    coordsList.map((p) => p.ele)
  );
  const warnings =
    missingCount > 0
      ? [`Interpolated ${missingCount} missing KML elevation values`]
      : undefined;

  let cumDist = 0;
  const rawPoints: GeoPoint[] = coordsList.map((p, idx) => {
    if (idx > 0) {
      cumDist += haversineMeters(
        coordsList[idx - 1].lat,
        coordsList[idx - 1].lon,
        p.lat,
        p.lon
      );
    }
    return {
      lat: p.lat,
      lon: p.lon,
      ele: elevations[idx],
      distMeters: cumDist,
    };
  });

  return buildTargetEventProfile({
    name: options.name ?? "KML Route",
    sourceType: options.sourceType,
    sourceUrl: options.sourceUrl,
    isEstimated: false,
    samples: rawPoints.map((p) => ({
      distMeters: p.distMeters ?? 0,
      eleMeters: p.ele ?? 0,
    })),
    rawPoints,
    warnings,
  });
}

interface ExtractedMetadata {
  name?: string;
  description?: string;
  visibleText: string;
}

function extractPageMetadata($: cheerio.CheerioAPI): ExtractedMetadata {
  let ldName: string | undefined;
  let ldDescription: string | undefined;

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      const json = JSON.parse(raw) as unknown;
      const items: unknown[] = [];
      if (Array.isArray(json)) {
        items.push(...json);
      } else if (json && typeof json === "object") {
        const obj = json as Record<string, unknown>;
        if (Array.isArray(obj["@graph"])) {
          items.push(...obj["@graph"]);
        }
        items.push(obj);
      }

      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const t = String(rec["@type"] ?? "");
        if (/SportsEvent|Event/i.test(t)) {
          if (typeof rec.name === "string" && rec.name.trim()) {
            ldName = rec.name.trim();
          }
          if (typeof rec.description === "string" && rec.description.trim()) {
            ldDescription = rec.description.trim();
          }
        }
      }
    } catch {
      // ignore invalid JSON-LD blocks
    }
  });

  const ogTitle = $('meta[property="og:title"]').attr("content")?.trim();
  const ogDesc = $('meta[property="og:description"]').attr("content")?.trim();
  const h1 = $("h1").first().text().trim();
  const docTitle = $("title").first().text().trim();

  const name = ldName || ogTitle || h1 || docTitle || undefined;

  const kvParts: string[] = [];
  $(".elementor-icon-box-content, dt, dd, table tr").each((_, el) => {
    const t = $(el).text().replace(/\s+/g, " ").trim();
    if (t) kvParts.push(t);
  });

  const $clean = cheerio.load($.html());
  $clean("script, style, svg, noscript, nav, footer").remove();
  $clean(
    "p, div, h1, h2, h3, h4, h5, h6, li, dt, dd, tr, td, th, section, article, br"
  ).before(" ");
  const bodyText = $clean("body").text().replace(/\s+/g, " ").trim();

  const combinedText = [
    name ?? "",
    ldDescription ?? "",
    ogDesc ?? "",
    kvParts.join(" "),
    bodyText,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    name,
    description: ldDescription || ogDesc,
    visibleText: combinedText,
  };
}

function toMeters(numStr: string, unitRaw: string): number {
  const val = Number(numStr.replace(/,/g, ""));
  if (!Number.isFinite(val)) return 0;
  const u = unitRaw.toLowerCase();
  if (u.startsWith("ft") || u.startsWith("foot") || u.startsWith("feet")) {
    return val * METERS_PER_FOOT;
  }
  if (u.startsWith("mi")) {
    return val * METERS_PER_MILE;
  }
  if (u.startsWith("km") || u.startsWith("kilometer")) {
    return val * 1000;
  }
  return val;
}

function synthesizeProfileFromProse(
  meta: ExtractedMetadata,
  sourceUrl?: string
): TargetEventProfile | null {
  const text = meta.visibleText;

  // Mask mile-marker phrases before scanning explicit numeric distances
  const textForDist = text
    .replace(/\bmile\s+\d+(?:\.\d+)?/gi, " ")
    .replace(/\b\d+(?:\.\d+)?-mile\s+marker/gi, " ");

  let distanceMeters = 0;
  const distRegex =
    /\b(\d+(?:\.\d+)?)\s*(miles?|mi|kilometers?|kilometres?|km)\b/gi;
  for (const m of textForDist.matchAll(distRegex)) {
    const d = toMeters(m[1], m[2]);
    if (d >= 400 && d <= 250_000) {
      distanceMeters = d;
      break;
    }
  }

  if (distanceMeters === 0) {
    if (/\bhalf[\s-]marathon\b/i.test(text)) {
      distanceMeters = 21_097.5;
    } else if (/\bmarathon\b/i.test(text)) {
      distanceMeters = 42_195;
    } else if (/\b10[\s-]?miler\b/i.test(text)) {
      distanceMeters = 10 * METERS_PER_MILE;
    } else if (/\b15k\b/i.test(text)) {
      distanceMeters = 15_000;
    } else if (/\b10k\b/i.test(text)) {
      distanceMeters = 10_000;
    } else if (/\b5k\b/i.test(text)) {
      distanceMeters = 5_000;
    }
  }

  if (distanceMeters <= 0) {
    return null;
  }

  let startEleMeters: number | undefined;
  const startMatch =
    /starts?\s+at\s+(?:about\s+)?(\d+(?:,\d+)*(?:\.\d+)?)\s*(feet|foot|ft|meters?|m)\b/i.exec(
      text
    );
  if (startMatch) {
    startEleMeters = toMeters(startMatch[1], startMatch[2]);
  }

  let netDropMeters: number | undefined;
  const dropMatch =
    /(?:overall\s+)?elevation\s+(?:drop|loss|descent|change)(?:\s*[:=\-–—]\s*|\s+(?:of|is)\s+|\s+)(?:about\s+|approximately\s+|approx\.?\s+|~)?(\d+(?:,\d+)*(?:\.\d+)?)\s*(feet|foot|ft|meters?|m)\b/i.exec(
      text
    ) ??
    /(\d+(?:,\d+)*(?:\.\d+)?)\s*(feet|foot|ft|meters?|m)\s+(?:overall\s+)?(?:of\s+)?elevation\s+(?:drop|loss|descent)\b/i.exec(
      text
    );
  if (dropMatch) {
    netDropMeters = toMeters(dropMatch[1], dropMatch[2]);
  }

  let explicitGainMeters: number | undefined;
  const gainMatch =
    /elevation\s+(?:gain|climb|ascent)(?:\s*[:=\-–—]\s*|\s+(?:of|is)\s+|\s+)(?:about\s+|approximately\s+|approx\.?\s+|~)?(\d+(?:,\d+)*(?:\.\d+)?)\s*(feet|foot|ft|meters?|m)\b/i.exec(
      text
    ) ??
    /(\d+(?:,\d+)*(?:\.\d+)?)\s*(feet|foot|ft|meters?|m)\s+(?:of\s+)?elevation\s+(?:gain|climb|ascent)\b/i.exec(
      text
    );
  if (gainMatch) {
    explicitGainMeters = toMeters(gainMatch[1], gainMatch[2]);
  }

  const hillBumps: Array<{ normPos: number; heightMeters: number; width: number }> = [];
  const hillRegex =
    /\b(mild|moderate|steep|gentle|big|major)?\s*hill\s+(?:around|near|at)\s+(?:mile\s+(\d+(?:\.\d+)?)|the\s+(\d+(?:\.\d+)?)-mile\s+marker)/gi;
  for (const m of text.matchAll(hillRegex)) {
    const severity = (m[1] ?? "moderate").toLowerCase();
    const mileNum = Number(m[2] ?? m[3]);
    if (!Number.isFinite(mileNum)) continue;
    const normPos = Math.max(
      0.05,
      Math.min(0.95, (mileNum * METERS_PER_MILE) / distanceMeters)
    );
    const heightMeters =
      severity === "steep" || severity === "big" || severity === "major"
        ? 25
        : severity === "mild" || severity === "gentle"
          ? 12
          : 18;
    hillBumps.push({ normPos, heightMeters, width: 0.045 });
  }

  const terrainMatch =
    /\b(fast\s*&\s*flat|flat|rolling|hilly|mountainous|downhill)\b/i.exec(text);
  const terrain = terrainMatch ? terrainMatch[1].toLowerCase() : undefined;

  const hasElevationCue =
    startEleMeters !== undefined ||
    netDropMeters !== undefined ||
    explicitGainMeters !== undefined ||
    hillBumps.length > 0 ||
    terrain !== undefined;

  if (!hasElevationCue) {
    return null;
  }

  const baseEle = startEleMeters ?? 100;
  const endDelta =
    explicitGainMeters !== undefined && netDropMeters !== undefined
      ? explicitGainMeters - netDropMeters
      : netDropMeters !== undefined
        ? -netDropMeters
        : explicitGainMeters !== undefined && !terrain?.includes("flat")
          ? explicitGainMeters * 0.2
          : 0;

  let terrainAmp =
    terrain === "mountainous"
      ? 45
      : terrain === "hilly"
        ? 25
        : terrain === "rolling"
          ? 12
          : terrain?.includes("flat")
            ? 3
            : explicitGainMeters !== undefined
              ? Math.min(40, explicitGainMeters * 0.15)
              : 0;

  const count = 100;
  const buildSamples = (
    amp: number
  ): Array<{ distMeters: number; eleMeters: number }> => {
    const pts: Array<{ distMeters: number; eleMeters: number }> = [];
    for (let i = 0; i < count; i++) {
      const norm = i / (count - 1);
      const distMeters = norm * distanceMeters;
      let ele = baseEle + norm * endDelta;

      if (amp > 0) {
        ele += amp * Math.sin(norm * Math.PI * 4) * Math.sin(norm * Math.PI);
      }

      for (const bump of hillBumps) {
        const z = (norm - bump.normPos) / bump.width;
        ele += bump.heightMeters * Math.exp(-0.5 * z * z);
      }

      pts.push({ distMeters, eleMeters: ele });
    }
    return pts;
  };

  if (explicitGainMeters !== undefined) {
    if (explicitGainMeters > Math.max(0, endDelta)) {
      let lo = 0;
      let hi = Math.max(100, explicitGainMeters * 2);
      while (
        computeElevationMetrics(buildSamples(hi), 0).elevationGainMeters <
          explicitGainMeters &&
        hi < 10_000
      ) {
        hi *= 2;
      }
      for (let iter = 0; iter < 32; iter++) {
        const mid = (lo + hi) / 2;
        const gain = computeElevationMetrics(
          buildSamples(mid),
          0
        ).elevationGainMeters;
        if (gain < explicitGainMeters) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      terrainAmp = (lo + hi) / 2;
    } else {
      terrainAmp = 0;
    }
  }

  const samples = buildSamples(terrainAmp);

  return buildTargetEventProfile({
    name: meta.name ?? "Estimated Course Profile",
    sourceType: "synthetic",
    sourceUrl,
    isEstimated: true,
    samples,
    warnings: [
      "No GPS/elevation route file was found; synthesized an estimated elevation profile from webpage metadata and course description.",
    ],
    deadbandMeters: 0,
  });
}

function isDirectRouteResponse(
  mime: string,
  urlPath: string,
  bodyPreview: string
): "gpx" | "tcx" | "csv" | "kml" | null {
  const lowerPath = urlPath.toLowerCase();
  const trimmed = stripBom(bodyPreview).trimStart();

  if (
    mime === "application/gpx+xml" ||
    lowerPath.endsWith(".gpx") ||
    /<(?:[a-z0-9_-]+:)?gpx\b/i.test(trimmed)
  ) {
    return "gpx";
  }
  if (
    mime === "application/vnd.garmin.tcx+xml" ||
    lowerPath.endsWith(".tcx") ||
    /<(?:[a-z0-9_-]+:)?TrainingCenterDatabase\b/i.test(trimmed)
  ) {
    return "tcx";
  }
  if (
    mime === "application/vnd.google-earth.kml+xml" ||
    lowerPath.endsWith(".kml") ||
    /<(?:[a-z0-9_-]+:)?kml\b/i.test(trimmed)
  ) {
    return "kml";
  }
  if (
    mime === "text/csv" ||
    mime === "application/csv" ||
    lowerPath.endsWith(".csv")
  ) {
    return "csv";
  }
  if ((mime === "application/xml" || mime === "text/xml") && trimmed.startsWith("<")) {
    if (/<(?:[a-z0-9_-]+:)?TrainingCenterDatabase\b/i.test(trimmed)) return "tcx";
    if (/<(?:[a-z0-9_-]+:)?gpx\b/i.test(trimmed)) return "gpx";
    if (/<(?:[a-z0-9_-]+:)?kml\b/i.test(trimmed)) return "kml";
  }
  return null;
}

export function looksLikeHtml(content: string): boolean {
  const trimmed = stripBom(content).trimStart();
  if (
    /<(?:[a-z0-9_-]+:)?gpx\b/i.test(trimmed) ||
    /<(?:[a-z0-9_-]+:)?TrainingCenterDatabase\b/i.test(trimmed) ||
    /<(?:[a-z0-9_-]+:)?kml\b/i.test(trimmed)
  ) {
    return false;
  }
  return (
    /<!doctype\s+html/i.test(trimmed) ||
    /<(?:html|head|body|title|main|section|article|div|p|h[1-6]|table|dl|iframe|script)\b[\s>]/i.test(
      trimmed
    ) ||
    /<meta\s+property=["']og:/i.test(trimmed) ||
    /<a\b[^>]*\bhref\s*=/i.test(trimmed) ||
    trimmed.includes("RA.Sections.Maps.Viewer")
  );
}

const hasViewerMap = (obj: Record<string, unknown>): boolean =>
  Boolean(
    obj.map &&
      typeof obj.map === "object" &&
      Array.isArray((obj.map as Record<string, unknown>).elevation)
  );

async function extractFromHtmlContent(
  html: string,
  mode: "url" | "html",
  sourceUrl: string | undefined,
  options: UrlImporterOptions
): Promise<TargetEventProfile> {
  // Check inline RunningAHEAD viewer first
  if (html.includes("RA.Sections.Maps.Viewer")) {
    const $inline = cheerio.load(html);
    const title = $inline("title").first().text().trim();
    const viewerData = extractBalancedJsonAfter(
      html,
      "RA.Sections.Maps.Viewer",
      hasViewerMap
    );
    if (viewerData) {
      const profile = buildRunningAheadProfile(viewerData, {
        iframeTitle: title,
        sourceType: mode,
        sourceUrl,
      });
      if (profile) return profile;
    }
  }

  const $ = cheerio.load(html);
  const meta = extractPageMetadata($);

  // Stage 1: RunningAHEAD / embedded course-map iframe
  const allowedOriginEnv = process.env.FMR_TEST_ALLOWED_ORIGIN?.trim();
  let sourceOrigin: string | undefined;
  if (sourceUrl) {
    try {
      sourceOrigin = new URL(sourceUrl).origin;
    } catch {
      sourceOrigin = undefined;
    }
  }
  const baseForIframe = sourceUrl ?? "https://www.runningahead.com/";
  const seenIframes = new Set<string>();
  const iframeSrcs: string[] = [];
  $("iframe[src]").each((_, el) => {
    if (iframeSrcs.length >= 5) return;
    const src = $(el).attr("src")?.trim();
    if (!src) return;

    let resolvedUrl: string;
    let resolvedOrigin: string | undefined;
    try {
      const parsed = new URL(src, baseForIframe);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return;
      }
      resolvedUrl = parsed.toString();
      resolvedOrigin = parsed.origin;
    } catch {
      return;
    }

    const attrsText = [
      $(el).attr("title") ?? "",
      $(el).attr("id") ?? "",
      $(el).attr("class") ?? "",
    ].join(" ");

    const matchesMapIframeHint =
      /(?:https?:)?\/\/(?:www\.)?runningahead\.com\/scripts\/maps\/([a-zA-Z0-9_-]+)/i.test(
        src
      ) ||
      /runningahead|course|map|route|viewer/i.test(src) ||
      /map|course|route|elevation/i.test(attrsText);

    const matchesSameOrAllowedOrigin =
      (sourceOrigin !== undefined && resolvedOrigin === sourceOrigin) ||
      (Boolean(allowedOriginEnv) && resolvedOrigin === allowedOriginEnv);

    if (
      (matchesMapIframeHint || matchesSameOrAllowedOrigin) &&
      !seenIframes.has(resolvedUrl)
    ) {
      seenIframes.add(resolvedUrl);
      iframeSrcs.push(resolvedUrl);
    }
  });

  for (const rawSrc of iframeSrcs) {
    try {
      const base = sourceUrl ?? "https://www.runningahead.com/";
      const resolvedIframeUrl = new URL(rawSrc, base).toString();
      const { finalUrl: iframeFinalUrl, result: iframeRes } = await ssrfSafeFetch(
        resolvedIframeUrl,
        options.maxHtmlBytes ?? 5 * 1024 * 1024,
        options
      );
      const iframeHtml = iframeRes.body.toString("utf8");
      const viewerData = extractBalancedJsonAfter(
        iframeHtml,
        "RA.Sections.Maps.Viewer",
        hasViewerMap
      );
      if (viewerData) {
        const $iframe = cheerio.load(iframeHtml);
        const iframeTitle = $iframe("title").first().text().trim();
        const profile = buildRunningAheadProfile(viewerData, {
          preferredName: meta.name,
          iframeTitle,
          sourceType: mode,
          sourceUrl: sourceUrl ?? iframeFinalUrl,
        });
        if (profile) return profile;
      }
    } catch {
      continue;
    }
  }

  // Stage 2: Direct .gpx / .tcx / .kml links
  const candidates: Array<{ ext: "gpx" | "tcx" | "kml"; href: string }> = [];
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href")?.trim();
    if (!href) return;
    const m = /\.(gpx|tcx|kml)(?:[?#].*)?$/i.exec(href);
    if (m) {
      candidates.push({
        ext: m[1].toLowerCase() as "gpx" | "tcx" | "kml",
        href,
      });
    }
  });

  const priority: Record<"gpx" | "tcx" | "kml", number> = {
    gpx: 0,
    tcx: 1,
    kml: 2,
  };
  candidates.sort((a, b) => priority[a.ext] - priority[b.ext]);

  const seenLinks = new Set<string>();
  for (const cand of candidates) {
    let resolvedLink: string;
    try {
      resolvedLink = sourceUrl
        ? new URL(cand.href, sourceUrl).toString()
        : new URL(cand.href).toString();
    } catch {
      continue;
    }
    if (seenLinks.has(resolvedLink)) continue;
    seenLinks.add(resolvedLink);

    try {
      const { finalUrl: fileFinalUrl, result: fileRes } = await ssrfSafeFetch(
        resolvedLink,
        options.maxRouteFileBytes ?? 10 * 1024 * 1024,
        options
      );
      const fileText = fileRes.body.toString("utf8");
      if (cand.ext === "gpx") {
        return parseGpx(fileText, {
          sourceType: mode,
          sourceUrl: fileFinalUrl,
          name: meta.name,
        });
      }
      if (cand.ext === "tcx") {
        return parseTcx(fileText, {
          sourceType: mode,
          sourceUrl: fileFinalUrl,
          name: meta.name,
        });
      }
      return parseKml(fileText, {
        sourceType: mode,
        sourceUrl: fileFinalUrl,
        name: meta.name,
      });
    } catch {
      continue;
    }
  }

  // Stage 3: Structured metadata + prose heuristics
  const synthetic = synthesizeProfileFromProse(meta, sourceUrl);
  if (synthetic) {
    return synthetic;
  }

  // Stage 4: Nothing found
  throw new UrlImportError(
    "NO_ROUTE_DATA_FOUND",
    "No route file, map embed, or race distance/elevation metadata found on this page.",
    422,
    "Try uploading a GPX, TCX, or CSV file, or pasting course elevation data directly."
  );
}

export async function importEventFromUrl(
  rawUrl: string,
  options: UrlImporterOptions = {}
): Promise<TargetEventProfile> {
  const maxHtmlBytes = options.maxHtmlBytes ?? 5 * 1024 * 1024;
  const maxRouteFileBytes = options.maxRouteFileBytes ?? 10 * 1024 * 1024;

  // Peek at extension to pick byte cap
  let initialCap = maxHtmlBytes;
  try {
    const u = new URL(rawUrl.trim());
    if (/\.(gpx|tcx|csv|kml)$/i.test(u.pathname)) {
      initialCap = maxRouteFileBytes;
    }
  } catch {
    // validatePublicUrl handles invalid syntax
  }

  const { finalUrl, result } = await ssrfSafeFetch(rawUrl, initialCap, options);
  const mime = (result.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const bodyPreview = result.body.toString("utf8", 0, 1024);
  const finalPath = new URL(finalUrl).pathname;

  const directFormat = isDirectRouteResponse(mime, finalPath, bodyPreview);
  if (directFormat === "gpx") {
    return parseGpx(result.body.toString("utf8"), {
      sourceType: "url",
      sourceUrl: finalUrl,
      filename: finalPath,
    });
  }
  if (directFormat === "tcx") {
    return parseTcx(result.body.toString("utf8"), {
      sourceType: "url",
      sourceUrl: finalUrl,
      filename: finalPath,
    });
  }
  if (directFormat === "csv") {
    return parseCsv(result.body.toString("utf8"), {
      sourceType: "url",
      sourceUrl: finalUrl,
      filename: finalPath,
    });
  }
  if (directFormat === "kml") {
    return parseKml(result.body.toString("utf8"), {
      sourceType: "url",
      sourceUrl: finalUrl,
    });
  }

  const isHtmlMime =
    mime === "text/html" ||
    mime === "application/xhtml+xml" ||
    (mime === "text/plain" && looksLikeHtml(bodyPreview)) ||
    (!mime && looksLikeHtml(bodyPreview));

  if (!isHtmlMime) {
    throw new UrlImportError(
      "UNSUPPORTED_CONTENT_TYPE",
      `Unsupported content type '${mime || "unknown"}' at URL.`,
      415,
      `The URL points to a non-HTML file (${mime || "binary"}) rather than route data or an event page. Upload a GPX/TCX/CSV file or paste the event webpage HTML/text.`
    );
  }

  const html = result.body.toString("utf8");
  return extractFromHtmlContent(html, "url", finalUrl, options);
}

export async function importEventFromHtml(
  html: string,
  options: {
    sourceUrl?: string;
    fetcher?: SsrfFetcher;
    dnsLookup?: DnsLookupFn;
    curlRunner?: CurlRunner;
    timeoutMs?: number;
    enableCurlFallback?: boolean;
  } = {}
): Promise<TargetEventProfile> {
  if (!html.trim()) {
    throw new UrlImportError(
      "NO_ROUTE_DATA_FOUND",
      "HTML input is empty.",
      400
    );
  }
  return extractFromHtmlContent(html, "html", options.sourceUrl, options);
}

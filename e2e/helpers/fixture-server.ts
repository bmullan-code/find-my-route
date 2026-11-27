import * as http from 'node:http';
import * as fs from 'node:fs';
import { resolveE2ePath } from './paths';

const DEFAULT_FIXTURE_PORT = Number(process.env.E2E_FIXTURE_PORT || 43123);

// Minimal valid JPEG header + EOI bytes
const MINIMAL_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

// Minimal PDF bytes
const MINIMAL_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'utf8'
);

export function loadHtmlFixture(filename: string, baseUrl: string): string {
  const raw = fs.readFileSync(resolveE2ePath('fixtures', 'html', filename), 'utf8');
  return raw.replaceAll('{{BASE_URL}}', baseUrl.replace(/\/$/, ''));
}

export class FixtureServer {
  private server: http.Server | null = null;
  private activeTimers = new Set<NodeJS.Timeout>();
  public readonly port: number;
  public readonly baseUrl: string;

  constructor(port = DEFAULT_FIXTURE_PORT) {
    this.port = port;
    this.baseUrl = `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<string> {
    if (this.server) {
      return this.baseUrl;
    }

    const srv = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', this.baseUrl);
      const pathname = reqUrl.pathname;

      try {
        if (pathname === '/covered-bridges.html') {
          const html = loadHtmlFixture('covered-bridges.html', this.baseUrl);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }

        if (pathname === '/covered-bridges-proto.html') {
          const html = loadHtmlFixture('covered-bridges.html', `//127.0.0.1:${this.port}`);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }

        if (pathname === '/runningahead-viewer.html') {
          const html = loadHtmlFixture('runningahead-viewer.html', this.baseUrl);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }

        if (pathname === '/gpx-linked.html') {
          const html = loadHtmlFixture('gpx-linked.html', this.baseUrl);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }

        if (pathname === '/fixtures/5k-flat.gpx') {
          const gpx = fs.readFileSync(resolveE2ePath('fixtures', 'gpx', '5k-flat.gpx'), 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/gpx+xml; charset=utf-8' });
          res.end(gpx);
          return;
        }

        if (pathname === '/jsonld-prose.html') {
          const html = loadHtmlFixture('jsonld-prose.html', this.baseUrl);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }

        if (pathname === '/prose-only.html') {
          const html = loadHtmlFixture('prose-only.html', this.baseUrl);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }

        if (pathname === '/no-race-data.html') {
          const html = loadHtmlFixture('no-race-data.html', this.baseUrl);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }

        if (pathname === '/redirect-to-race') {
          res.writeHead(302, { Location: `${this.baseUrl}/covered-bridges.html` });
          res.end();
          return;
        }

        if (pathname === '/status/403') {
          res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><h1>403 Forbidden</h1><p>Access denied by bot protection.</p></body></html>');
          return;
        }

        if (pathname === '/status/404') {
          res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><h1>404 Not Found</h1></body></html>');
          return;
        }

        if (pathname === '/status/500') {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><h1>500 Internal Server Error</h1></body></html>');
          return;
        }

        if (pathname === '/image.jpg') {
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': String(MINIMAL_JPEG_BYTES.length),
          });
          res.end(MINIMAL_JPEG_BYTES);
          return;
        }

        if (pathname === '/binary.pdf') {
          res.writeHead(200, {
            'Content-Type': 'application/pdf',
            'Content-Length': String(MINIMAL_PDF_BYTES.length),
          });
          res.end(MINIMAL_PDF_BYTES);
          return;
        }

        if (pathname === '/slow') {
          const timer = setTimeout(() => {
            this.activeTimers.delete(timer);
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end('<html><head><title>Slow Race 5K</title></head><body>5 km race</body></html>');
            }
          }, 17_000);
          this.activeTimers.add(timer);
          req.on('close', () => {
            clearTimeout(timer);
            this.activeTimers.delete(timer);
          });
          return;
        }

        if (pathname === '/oversized.html') {
          // > 11 MB HTML payload to verify max response byte limit (~11.7 MiB)
          const chunk = '<div>Running route filler paragraph padding data for byte size limit.</div>'.repeat(163_840);
          const body = `<!doctype html><html><head><title>Oversized 10K</title></head><body><p>10 km</p>${chunk}</body></html>`;
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': String(Buffer.byteLength(body, 'utf8')),
          });
          res.end(body);
          return;
        }

        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      } catch (err) {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(String(err));
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen({ host: '127.0.0.1', port: this.port }, () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });

    this.server = srv;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();

    const srv = this.server;
    this.server = null;
    if (!srv) return;

    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections();
      }
    });
  }
}

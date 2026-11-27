import { expect, test } from '@playwright/test';
import {
  ApiClient,
  type GenerateRoutesSuccess,
  type ImportEventSuccess,
  type TargetEventProfile,
} from './helpers/api-client';
import {
  assertValidErrorBody,
  assertValidRouteCandidate,
  assertValidTargetProfile,
  haversineMeters,
} from './helpers/assertions';
import { FixtureServer, loadHtmlFixture } from './helpers/fixture-server';
import { readE2eFixture } from './helpers/paths';

const BOSTON_START = { lat: 42.355, lon: -71.065, displayName: 'Boston Common, MA' };
const WOODSTOCK_START = { lat: 43.6248, lon: -72.519, displayName: 'Woodstock, VT' };

let fixtureServer: FixtureServer;
let fixtureBaseUrl: string;

test.describe('Tier 1 — API Feature Happy Paths (F1–F10)', () => {
  let target5kFlat: TargetEventProfile;
  let target10kHilly: TargetEventProfile;

  test.beforeAll(async ({ request }) => {
    fixtureServer = new FixtureServer();
    fixtureBaseUrl = await fixtureServer.start();

    const api = new ApiClient(request);
    const res5k = await api.importEventFile('gpx/5k-flat.gpx');
    expect(res5k.status).toBe(200);
    target5kFlat = (res5k.body as ImportEventSuccess).event;

    const res10k = await api.importEventFile('gpx/10k-hilly.gpx');
    expect(res10k.status).toBe(200);
    target10kHilly = (res10k.body as ImportEventSuccess).event;
  });

  test.afterAll(async () => {
    await fixtureServer.stop();
  });

  // ---------------------------------------------------------------------------
  // F1: App Shell & Healthcheck
  // ---------------------------------------------------------------------------
  test('T1-F01-01 GET /api/health returns 200 JSON { ok: true, service: "find-my-route" } quickly', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.health();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toEqual({ ok: true, service: 'find-my-route' });
    expect(res.latencyMs).toBeLessThan(2000);
  });

  test('T1-F01-06 GET /api/health is idempotent across consecutive checks without state leakage', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const r1 = await api.health();
    const r2 = await api.health();
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body).toEqual(r2.body);
  });

  // ---------------------------------------------------------------------------
  // F2: GPX 1.0/1.1 Parser
  // ---------------------------------------------------------------------------
  test('T1-F02-01 POST /api/import-event multipart GPX 1.1 flat 5K extracts distance, profile, and rawPoints', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('gpx/5k-flat.gpx');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'gpx' });
    expect(event.isEstimated).toBe(false);
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4850);
    expect(event.distanceMeters).toBeLessThanOrEqual(5150);
    expect(event.elevationGainMeters).toBeLessThan(25);
    expect(event.rawPoints?.length ?? 0).toBeGreaterThanOrEqual(40);
  });

  test('T1-F02-02 POST /api/import-event JSON text GPX hilly 10K extracts gain and loss > 150m', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const content = readE2eFixture('gpx/10k-hilly.gpx');
    const res = await api.importEventJson({ mode: 'text', format: 'gpx', content });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'gpx', allowZeroGain: false });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(9700);
    expect(event.distanceMeters).toBeLessThanOrEqual(10300);
    expect(event.elevationGainMeters).toBeGreaterThan(150);
    expect(event.elevationLossMeters).toBeGreaterThan(150);
    expect(event.maxElevationMeters).toBeGreaterThan(event.minElevationMeters);
  });

  test('T1-F02-03 POST /api/import-event JSON text format=auto detects GPX <rte><rtept> course', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const content = readE2eFixture('gpx/rtept-course.gpx');
    const res = await api.importEventJson({ mode: 'text', format: 'auto', content });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'gpx', allowZeroGain: false });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4850);
    expect(event.distanceMeters).toBeLessThanOrEqual(5150);
    expect(event.rawPoints?.length ?? 0).toBeGreaterThanOrEqual(20);
  });

  test('T1-F02-04 POST /api/import-event multipart GPX 1.0 track with <time> parses cleanly', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('gpx/v10-track.gpx');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'gpx' });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4850);
    expect(event.distanceMeters).toBeLessThanOrEqual(5150);
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(40);
  });

  test('T1-F02-05 POST /api/import-event multipart multi-<trkseg> GPX sums segments without bridging gap', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('gpx/multi-seg.gpx');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'gpx' });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(5700);
    expect(event.distanceMeters).toBeLessThanOrEqual(6300);
    expect(event.rawPoints?.length ?? 0).toBeGreaterThanOrEqual(20);
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(40);
  });

  test('T1-F02-06 POST /api/import-event JSON text GPX preserves 100-pt min/max elevation bounds', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const content = readE2eFixture('gpx/10k-hilly.gpx');
    const res = await api.importEventJson({ mode: 'text', format: 'gpx', content });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'gpx' });
    expect(event.minElevationMeters).toBeGreaterThanOrEqual(45);
    expect(event.minElevationMeters).toBeLessThanOrEqual(55);
    expect(event.maxElevationMeters).toBeGreaterThanOrEqual(95);
    expect(event.maxElevationMeters).toBeLessThanOrEqual(105);
  });

  // ---------------------------------------------------------------------------
  // F3: TCX v2 Parser
  // ---------------------------------------------------------------------------
  test('T1-F03-01 POST /api/import-event multipart TCX <Course> 10K extracts distance and gain', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('tcx/course-10k.tcx');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'tcx', allowZeroGain: false });
    expect(event.isEstimated).toBe(false);
    expect(event.distanceMeters).toBeGreaterThanOrEqual(9800);
    expect(event.distanceMeters).toBeLessThanOrEqual(10200);
    expect(event.elevationGainMeters).toBeGreaterThan(80);
  });

  test('T1-F03-02 POST /api/import-event JSON text TCX <Activity> 5K parses cleanly', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const content = readE2eFixture('tcx/activity-5k.tcx');
    const res = await api.importEventJson({ mode: 'text', format: 'tcx', content });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'tcx' });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4850);
    expect(event.distanceMeters).toBeLessThanOrEqual(5150);
  });

  test('T1-F03-03 POST /api/import-event multipart TCX multi-lap reset accumulates ~10,000m (not 5,000m)', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('tcx/multi-lap-reset.tcx');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'tcx', allowZeroGain: false });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(9800);
    expect(event.distanceMeters).toBeLessThanOrEqual(10200);
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(80);
  });

  test('T1-F03-04 POST /api/import-event JSON text format=auto detects TCX XML', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const content = readE2eFixture('tcx/course-10k.tcx');
    const res = await api.importEventJson({ mode: 'text', format: 'auto', content });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'tcx' });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(9800);
    expect(event.distanceMeters).toBeLessThanOrEqual(10200);
  });

  test('T1-F03-05 POST /api/import-event multipart TCX omitting <Position> uses <DistanceMeters>', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('tcx/no-position-dist.tcx');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'tcx' });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4900);
    expect(event.distanceMeters).toBeLessThanOrEqual(5100);
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(20);
  });

  // ---------------------------------------------------------------------------
  // F4: CSV/TSV Route & Elevation Parser
  // ---------------------------------------------------------------------------
  test('T1-F04-01 POST /api/import-event multipart CSV distance_m,elevation_m parses exact 5K & 60m gain', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('csv/dist-ele-meters.csv');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv', allowZeroGain: false });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4950);
    expect(event.distanceMeters).toBeLessThanOrEqual(5050);
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(55);
    expect(event.elevationGainMeters).toBeLessThanOrEqual(65);
  });

  test('T1-F04-02 POST /api/import-event multipart CSV lat,lon,elevation extracts Haversine distance & rawPoints', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('csv/lat-lon-ele.csv');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv', allowZeroGain: false });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4850);
    expect(event.distanceMeters).toBeLessThanOrEqual(5150);
    expect(event.rawPoints?.length ?? 0).toBeGreaterThanOrEqual(10);
  });

  test('T1-F04-03 POST /api/import-event JSON text CSV converts imperial mi/ft to meters', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const content = readE2eFixture('csv/imperial-mi-ft.csv');
    const res = await api.importEventJson({ mode: 'text', format: 'csv', content });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv' });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(20900);
    expect(event.distanceMeters).toBeLessThanOrEqual(21300);
    expect(event.maxElevationMeters).toBeGreaterThanOrEqual(220);
    expect(event.maxElevationMeters).toBeLessThanOrEqual(235);
    expect(event.netElevationMeters).toBeLessThan(-40);
  });

  test('T1-F04-04 POST /api/import-event multipart CSV handles UTF-8 BOM, # comment, semicolon, and CRLF', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('csv/semicolon-bom.csv');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv' });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4900);
    expect(event.distanceMeters).toBeLessThanOrEqual(5100);
  });

  test('T1-F04-05 POST /api/import-event JSON text tab-separated TSV dist_km/ele_m parses accurately', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const tsv = 'dist_km\tele_m\n0\t50\n2.5\t110\n5.0\t70\n';
    const res = await api.importEventJson({ mode: 'text', format: 'csv', content: tsv });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv' });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4950);
    expect(event.distanceMeters).toBeLessThanOrEqual(5050);
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(55);
    expect(event.elevationGainMeters).toBeLessThanOrEqual(65);
    expect(event.elevationLossMeters).toBeGreaterThanOrEqual(35);
    expect(event.elevationLossMeters).toBeLessThanOrEqual(45);
  });

  // ---------------------------------------------------------------------------
  // F5: Event Webpage URL & HTML Importer (6+ tests)
  // ---------------------------------------------------------------------------
  test('T1-F05-01 POST /api/import-event mode=url extracts Covered Bridges RunningAHEAD iframe course', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/covered-bridges.html`,
    });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event);
    expect(event.name).toMatch(/covered bridges/i);
    expect(event.distanceMeters).toBeGreaterThanOrEqual(20800);
    expect(event.distanceMeters).toBeLessThanOrEqual(21400);
    expect(event.elevationGainMeters).toBeGreaterThan(50);
    expect(event.elevationLossMeters).toBeGreaterThan(100);
    expect(event.netElevationMeters).toBeLessThan(0);
  });

  test('T1-F05-02 POST /api/import-event mode=url follows relative .gpx link on event webpage', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/gpx-linked.html`,
    });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event);
    expect(event.isEstimated).toBe(false);
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4850);
    expect(event.distanceMeters).toBeLessThanOrEqual(5150);
  });

  test('T1-F05-03 POST /api/import-event mode=url extracts JSON-LD SportsEvent + prose elevation', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/jsonld-prose.html`,
    });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event);
    expect(event.distanceMeters).toBeGreaterThanOrEqual(9700);
    expect(event.distanceMeters).toBeLessThanOrEqual(10300);
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(120);
    expect(event.elevationGainMeters).toBeLessThanOrEqual(160);
  });

  test('T1-F05-04 POST /api/import-event mode=html extracts Covered Bridges HTML directly', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const html = loadHtmlFixture('covered-bridges.html', fixtureBaseUrl);
    const res = await api.importEventJson({ mode: 'html', content: html });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event);
    expect(event.distanceMeters).toBeGreaterThanOrEqual(20800);
    expect(event.distanceMeters).toBeLessThanOrEqual(21400);
    expect(event.netElevationMeters).toBeLessThan(0);
  });

  test('T1-F05-05 POST /api/import-event mode=url prose-only page returns synthetic profile with isEstimated=true and warnings', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/prose-only.html`,
    });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event);
    expect(event.isEstimated).toBe(true);
    expect(event.distanceMeters).toBeGreaterThanOrEqual(20800);
    expect(event.distanceMeters).toBeLessThanOrEqual(21400);
    expect(Array.isArray(event.warnings)).toBe(true);
    expect(event.warnings!.length).toBeGreaterThanOrEqual(1);
  });

  test('T1-F05-06 Live probe: POST /api/import-event halfmarathons.net Covered Bridges URL returns 200 or structured fallbackHint', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'url',
      url: 'https://www.halfmarathons.net/races/covered-bridges-half-marathon/',
    });
    expect([200, 403, 422, 502, 504]).toContain(res.status);
    if (res.status === 200) {
      const event = (res.body as ImportEventSuccess).event;
      assertValidTargetProfile(event);
      expect(event.distanceMeters).toBeGreaterThanOrEqual(20500);
      expect(event.distanceMeters).toBeLessThanOrEqual(21700);
    } else {
      assertValidErrorBody(res.body);
      expect(res.body.error.fallbackHint?.length ?? 0).toBeGreaterThan(0);
    }
  });

  test('T1-F05-07 POST /api/import-event mode=url resolves protocol-relative RunningAHEAD iframe', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const protoRes = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/covered-bridges-proto.html`,
    });
    expect(protoRes.status).toBe(200);
    const protoEvent = (protoRes.body as ImportEventSuccess).event;
    assertValidTargetProfile(protoEvent);
    expect(protoEvent.distanceMeters).toBeGreaterThanOrEqual(20800);
    expect(protoEvent.distanceMeters).toBeLessThanOrEqual(21400);
  });

  test('T1-F05-08 POST /api/import-event mode=url follows 302 redirect to race webpage', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const redirRes = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/redirect-to-race`,
    });
    expect(redirRes.status).toBe(200);
    const redirEvent = (redirRes.body as ImportEventSuccess).event;
    assertValidTargetProfile(redirEvent);
    expect(redirEvent.distanceMeters).toBeGreaterThanOrEqual(20800);
    expect(redirEvent.distanceMeters).toBeLessThanOrEqual(21400);
  });

  // ---------------------------------------------------------------------------
  // F6: Profile Resampling (100 pts), Smoothing & GPX Export (API checks)
  // ---------------------------------------------------------------------------
  test('T1-F06-01 POST /api/import-event resamples sparse 4-row CSV to uniform 100-point profile', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('csv/sparse-4pt.csv');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv' });
    expect(event.profile[0].eleMeters).toBeCloseTo(100, 1);
    expect(event.profile[99].eleMeters).toBeCloseTo(140, 1);
  });

  test('T1-F06-02 POST /api/import-event downsamples dense 81-point GPX to exact 100-point profile', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('gpx/10k-hilly.gpx');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'gpx' });
    expect(event.profile.length).toBe(100);
    expect(event.profile[0].distMeters).toBeCloseTo(0, 2);
    expect(
      Math.abs(event.profile[99].distMeters - event.distanceMeters) / event.distanceMeters
    ).toBeLessThan(0.01);
  });

  test('T1-F06-03 POST /api/import-event deadband smoothing suppresses +/-1m sawtooth DEM jitter', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('gpx/noisy-dem.gpx');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'gpx' });
    expect(event.elevationGainMeters).toBeLessThan(15);
    expect(event.elevationLossMeters).toBeLessThan(15);
  });

  test('T1-F06-04 POST /api/generate-routes returns aligned 100-point profile and comparisonSeries per candidate', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    for (const route of data.routes) {
      assertValidRouteCandidate(route, target5kFlat.distanceMeters);
    }
  });

  test('T1-F06-06 POST /api/import-event respects explicit distanceUnit=mi and elevationUnit=ft overrides', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const csv = 'dist,ele\n0,100\n3.1,200\n';
    const res = await api.importEventJson({
      mode: 'text',
      format: 'csv',
      content: csv,
      distanceUnit: 'mi',
      elevationUnit: 'ft',
    });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv' });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4950);
    expect(event.distanceMeters).toBeLessThanOrEqual(5050);
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(28);
    expect(event.elevationGainMeters).toBeLessThanOrEqual(33);
  });

  // ---------------------------------------------------------------------------
  // F7: Profile Similarity Metric & ±15% Distance Filter
  // ---------------------------------------------------------------------------
  test('T1-F07-01 POST /api/generate-routes enforces +-15% distance window for 5K target in Boston', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    for (const r of data.routes) {
      assertValidRouteCandidate(r, target5kFlat.distanceMeters);
    }
  });

  test('T1-F07-02 POST /api/generate-routes returns valid similarity breakdown scores in [0, 100]', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: WOODSTOCK_START,
      targetEvent: target10kHilly,
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    for (const r of data.routes) {
      assertValidRouteCandidate(r, target10kHilly.distanceMeters);
    }
  });

  test('T1-F07-03 POST /api/generate-routes returns candidates sorted non-increasing by overallScore', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
      preferences: { routeType: 'any', maxResults: 5 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < data.routes.length - 1; i++) {
      expect(data.routes[i].similarity.overallScore).toBeGreaterThanOrEqual(
        data.routes[i + 1].similarity.overallScore
      );
    }
  });

  test('T1-F07-04 similarity distanceDiffPercent, gainDiffMeters, and lossDiffMeters match route deltas', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: WOODSTOCK_START,
      targetEvent: target10kHilly,
      preferences: { maxResults: 3 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    const r = data.routes[0];
    const expectedDiffPct =
      ((r.distanceMeters - target10kHilly.distanceMeters) / target10kHilly.distanceMeters) * 100;
    expect(Math.abs(r.similarity.distanceDiffPercent - expectedDiffPct)).toBeLessThanOrEqual(0.5);
    expect(
      Math.abs(
        r.similarity.gainDiffMeters - (r.elevationGainMeters - target10kHilly.elevationGainMeters)
      )
    ).toBeLessThanOrEqual(2.5);
    expect(
      Math.abs(
        r.similarity.lossDiffMeters - (r.elevationLossMeters - target10kHilly.elevationLossMeters)
      )
    ).toBeLessThanOrEqual(2.5);
  });

  test('T1-F07-05 Hilly 10K target in Woodstock VT produces hilly candidate with elevationGainMeters > 60m', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: WOODSTOCK_START,
      targetEvent: target10kHilly,
      preferences: { maxResults: 5 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    const maxGain = Math.max(...data.routes.map((r) => r.elevationGainMeters));
    expect(maxGain).toBeGreaterThan(60);
  });

  // ---------------------------------------------------------------------------
  // F8: Geocoding Service
  // ---------------------------------------------------------------------------
  test('T1-F08-01 GET /api/geocode parses direct coordinate pair "43.6248,-72.5190"', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.geocodeGet('43.6248,-72.5190');
    expect(res.status).toBe(200);
    const body = res.body as { results: Array<{ lat: number; lon: number; provider: string }> };
    expect(body.results.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs(body.results[0].lat - 43.6248)).toBeLessThan(0.001);
    expect(Math.abs(body.results[0].lon + 72.519)).toBeLessThan(0.001);
    expect(body.results[0].provider).toBe('coordinates');
  });

  test('T1-F08-02 GET /api/geocode resolves "Woodstock, VT" via live open geocoder', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.geocodeGet('Woodstock, VT');
    expect(res.status).toBe(200);
    const body = res.body as {
      results: Array<{ lat: number; lon: number; displayName: string; provider: string }>;
    };
    expect(body.results.length).toBeGreaterThanOrEqual(1);
    expect(body.results[0].lat).toBeGreaterThanOrEqual(43.5);
    expect(body.results[0].lat).toBeLessThanOrEqual(43.75);
    expect(body.results[0].lon).toBeGreaterThanOrEqual(-72.65);
    expect(body.results[0].lon).toBeLessThanOrEqual(-72.4);
    expect(body.results[0].displayName.length).toBeGreaterThan(0);
    expect(['photon', 'nominatim']).toContain(body.results[0].provider);
  });

  test('T1-F08-03 GET /api/geocode resolves "Boston Common, Boston, MA"', async ({ request }) => {
    const api = new ApiClient(request);
    const res = await api.geocodeGet('Boston Common, Boston, MA');
    expect(res.status).toBe(200);
    const body = res.body as { results: Array<{ lat: number; lon: number }> };
    expect(body.results.length).toBeGreaterThanOrEqual(1);
    expect(body.results[0].lat).toBeGreaterThanOrEqual(42.3);
    expect(body.results[0].lat).toBeLessThanOrEqual(42.42);
    expect(body.results[0].lon).toBeGreaterThanOrEqual(-71.15);
    expect(body.results[0].lon).toBeLessThanOrEqual(-71.0);
  });

  test('T1-F08-04 POST /api/geocode resolves JSON { q: "Boulder, CO" }', async ({ request }) => {
    const api = new ApiClient(request);
    const res = await api.geocodePost({ q: 'Boulder, CO' });
    expect(res.status).toBe(200);
    const body = res.body as { results: Array<{ lat: number; lon: number }> };
    expect(body.results.length).toBeGreaterThanOrEqual(1);
    expect(body.results[0].lat).toBeGreaterThanOrEqual(39.95);
    expect(body.results[0].lat).toBeLessThanOrEqual(40.1);
    expect(body.results[0].lon).toBeGreaterThanOrEqual(-105.35);
    expect(body.results[0].lon).toBeLessThanOrEqual(-105.15);
  });

  test('T1-F08-05 GET /api/geocode trims whitespace and "+" prefix in coordinate string', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.geocodeGet(' +42.3550, -71.0656 ');
    expect(res.status).toBe(200);
    const body = res.body as { results: Array<{ lat: number; lon: number; provider: string }> };
    expect(body.results.length).toBeGreaterThanOrEqual(1);
    expect(body.results[0].provider).toBe('coordinates');
    expect(Math.abs(body.results[0].lat - 42.355)).toBeLessThan(0.001);
    expect(Math.abs(body.results[0].lon + 71.0656)).toBeLessThan(0.001);
  });

  // ---------------------------------------------------------------------------
  // F9: Pedestrian Routing & Elevation API Integration
  // ---------------------------------------------------------------------------
  test('T1-F09-01 POST /api/generate-routes returns valid routingProvider, elevationProvider, and >=25 coords', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    const r = data.routes[0];
    expect(['valhalla', 'brouter', 'fossgis-osrm']).toContain(r.routingProvider);
    expect(['valhalla-height', 'brouter', 'open-meteo', 'aws-terrarium', 'opentopodata']).toContain(r.elevationProvider);
    expect(r.coordinates.length).toBeGreaterThanOrEqual(25);
  });

  test('T1-F09-02 POST /api/generate-routes enriches every coordinate with non-trivial hilly elevation in VT', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: WOODSTOCK_START,
      targetEvent: target10kHilly,
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    const r = data.routes[0];
    const eles = r.coordinates.map((c) => c.ele!);
    expect(eles.every((e) => Number.isFinite(e))).toBe(true);
    expect(r.elevationGainMeters).toBeGreaterThan(10);
    expect(Math.max(...eles) - Math.min(...eles)).toBeGreaterThan(5);
  });

  test('T1-F09-03 POST /api/generate-routes returns pedestrian durationSeconds (0.8..4.5 m/s, not car speed)', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    for (const r of data.routes) {
      expect(r.durationSeconds).toBeGreaterThan(0);
      const speed = r.distanceMeters / r.durationSeconds;
      expect(speed).toBeGreaterThanOrEqual(0.8);
      expect(speed).toBeLessThanOrEqual(4.5);
    }
  });

  test('T1-F09-04 Cumulative Haversine geometry of generated route matches reported distanceMeters within +-10%', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    assertValidRouteCandidate(data.routes[0], target5kFlat.distanceMeters);
  });

  test('T1-F09-05 Half-marathon 21.2km route generation enriches >80 coordinates cleanly via elevation batching', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const cbRes = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/covered-bridges.html`,
    });
    expect(cbRes.status).toBe(200);
    const cbEvent = (cbRes.body as ImportEventSuccess).event;

    const genRes = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: cbEvent,
      preferences: { maxResults: 3 },
    });
    expect(genRes.status).toBe(200);
    const data = genRes.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    assertValidRouteCandidate(data.routes[0], cbEvent.distanceMeters, { minCoordinates: 80 });
  });

  // ---------------------------------------------------------------------------
  // F10: Nearby Route Generation Engine
  // ---------------------------------------------------------------------------
  test('T1-F10-01 POST /api/generate-routes routeType=any maxResults=5 returns 1..5 valid candidates', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
      preferences: { routeType: 'any', maxResults: 5 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    expect(data.routes.length).toBeLessThanOrEqual(5);
    for (const r of data.routes) {
      assertValidRouteCandidate(r, target5kFlat.distanceMeters);
    }
  });

  test('T1-F10-02 POST /api/generate-routes routeType=loop returns closed loop candidates (<500m gap)', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
      preferences: { routeType: 'loop', maxResults: 3 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    const r = data.routes[0];
    expect(r.strategy).toBe('loop');
    const closure = haversineMeters(r.coordinates[0], r.coordinates[r.coordinates.length - 1]);
    expect(closure).toBeLessThan(500);
  });

  test('T1-F10-03 POST /api/generate-routes routeType=out-and-back returns out-and-back candidate returning near start', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
      preferences: { routeType: 'out-and-back', maxResults: 3 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    const r = data.routes[0];
    expect(r.strategy).toBe('out-and-back');
    const closure = haversineMeters(r.coordinates[0], r.coordinates[r.coordinates.length - 1]);
    expect(closure).toBeLessThan(500);
  });

  test('T1-F10-04 Multiple generated candidates have distinct IDs and distinct geometries', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
      preferences: { routeType: 'any', maxResults: 5 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    const ids = new Set(data.routes.map((r) => r.id));
    expect(ids.size).toBe(data.routes.length);
    if (data.routes.length >= 2) {
      const mid0 = data.routes[0].coordinates[Math.floor(data.routes[0].coordinates.length / 2)];
      const mid1 = data.routes[1].coordinates[Math.floor(data.routes[1].coordinates.length / 2)];
      const separation = haversineMeters(mid0, mid1);
      expect(separation).toBeGreaterThan(20);
    }
  });

  test('T1-F10-05 Generated route starts snapped within 1000m of requested starting location', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
      preferences: { maxResults: 2 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    for (const r of data.routes) {
      const startSnap = haversineMeters(BOSTON_START, r.coordinates[0]);
      expect(startSnap).toBeLessThan(1000);
    }
  });
});

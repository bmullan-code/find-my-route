import { expect, test } from '@playwright/test';
import {
  ApiClient,
  type GenerateRoutesSuccess,
  type ImportEventSuccess,
  type TargetEventProfile,
} from './helpers/api-client';
import {
  assertValidCoordinate,
  assertValidErrorBody,
  assertValidRouteCandidate,
  assertValidTargetProfile,
} from './helpers/assertions';
import { FixtureServer } from './helpers/fixture-server';
import { readE2eFixture } from './helpers/paths';

const BOSTON_START = { lat: 42.355, lon: -71.065, displayName: 'Boston Common, MA' };
const MIAMI_START = { lat: 25.7907, lon: -80.13, displayName: 'Miami Beach, FL' };

let fixtureServer: FixtureServer;
let fixtureBaseUrl: string;

test.describe('Tier 2 — API Boundary, Corner-Case & Security Tests (F1–F10)', () => {
  let target5kFlat: TargetEventProfile;
  let targetFlatZeroVar: TargetEventProfile;

  test.beforeAll(async ({ request }) => {
    fixtureServer = new FixtureServer();
    fixtureBaseUrl = await fixtureServer.start();

    const api = new ApiClient(request);
    const res5k = await api.importEventFile('gpx/5k-flat.gpx');
    expect(res5k.status).toBe(200);
    target5kFlat = (res5k.body as ImportEventSuccess).event;

    const resFlat = await api.importEventFile('csv/flat-zero-var.csv');
    expect(resFlat.status).toBe(200);
    targetFlatZeroVar = (resFlat.body as ImportEventSuccess).event;
  });

  test.afterAll(async () => {
    await fixtureServer.stop();
  });

  // ---------------------------------------------------------------------------
  // F1: App Shell & API Error Resilience
  // ---------------------------------------------------------------------------
  test('T2-F01-01 POST /api/health (unsupported method) returns 405 or 404, never 500', async ({
    request,
  }) => {
    const res = await request.post('/api/health');
    expect([404, 405]).toContain(res.status());
  });

  test('T2-F01-02 GET /api/nonexistent-endpoint returns 404, never 500', async ({ request }) => {
    const res = await request.get('/api/nonexistent-endpoint');
    expect(res.status()).toBe(404);
  });

  test('T2-F01-03 POST /api/import-event with malformed JSON returns 400 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventRaw('{bad');
    expect(res.status).toBe(400);
    assertValidErrorBody(res.body);
  });

  test('T2-F01-04 POST /api/generate-routes with malformed JSON returns 400 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.generateRoutesRaw('{bad');
    expect(res.status).toBe(400);
    assertValidErrorBody(res.body);
  });

  test('T2-F01-06 POST /api/import-event with empty buffer upload returns 400/422 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventBuffer('empty.gpx', Buffer.alloc(0), 'application/gpx+xml');
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  // ---------------------------------------------------------------------------
  // F2: GPX Boundary & Error Handling
  // ---------------------------------------------------------------------------
  test('T2-F02-01 Empty GPX (0 trackpoints) returns 400/422 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const emptyGpx =
      '<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg></trkseg></trk></gpx>';
    const res = await api.importEventJson({ mode: 'text', format: 'gpx', content: emptyGpx });
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F02-02 Single-point GPX (1 trackpoint) returns 400/422 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const singleGpx =
      '<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg><trkpt lat="42.3551" lon="-71.0656"><ele>10</ele></trkpt></trkseg></trk></gpx>';
    const res = await api.importEventJson({ mode: 'text', format: 'gpx', content: singleGpx });
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F02-03 GPX without <ele> tags returns finite 0-gain profile with warnings OR structured 4xx (never NaN/500)', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('gpx/no-elevation.gpx');
    expect([200, 400, 422]).toContain(res.status);
    if (res.status === 200) {
      const event = (res.body as ImportEventSuccess).event;
      assertValidTargetProfile(event, { expectedSourceType: 'gpx' });
      expect(event.distanceMeters).toBeGreaterThanOrEqual(4850);
      expect(event.distanceMeters).toBeLessThanOrEqual(5150);
      expect(event.elevationGainMeters).toBe(0);
      expect(event.warnings?.length ?? 0).toBeGreaterThanOrEqual(1);
    } else {
      assertValidErrorBody(res.body);
    }
  });

  test('T2-F02-04 Malformed XML GPX returns 400/422 structured error', async ({ request }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('gpx/malformed.gpx');
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F02-05 Out-of-bounds GPX coords (lat=95, lon=-200) or non-numeric <ele> rejects cleanly or sanitizes without NaN', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const badGpx = `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>
      <trkpt lat="95.0" lon="-200.0"><ele>abc</ele></trkpt>
      <trkpt lat="95.1" lon="-200.1"><ele>def</ele></trkpt>
    </trkseg></trk></gpx>`;
    const res = await api.importEventJson({ mode: 'text', format: 'gpx', content: badGpx });
    expect([200, 400, 422]).toContain(res.status);
    if (res.status === 200) {
      const event = (res.body as ImportEventSuccess).event;
      assertValidTargetProfile(event);
      expect(event.warnings?.length ?? 0).toBeGreaterThanOrEqual(1);
    } else {
      assertValidErrorBody(res.body);
    }
  });

  // ---------------------------------------------------------------------------
  // F3: TCX Boundary & Error Handling
  // ---------------------------------------------------------------------------
  test('T2-F03-01 Empty TCX (0 trackpoints) returns 400/422 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const emptyTcx =
      '<?xml version="1.0"?><TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"><Activities/></TrainingCenterDatabase>';
    const res = await api.importEventJson({ mode: 'text', format: 'tcx', content: emptyTcx });
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F03-02 TCX trackpoints missing both <Position> and <DistanceMeters> return 400/422', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const noDistTcx = `<?xml version="1.0"?><TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
      <Courses><Course><Name>Empty Metrics</Name><Track>
        <Trackpoint><AltitudeMeters>100</AltitudeMeters></Trackpoint>
        <Trackpoint><AltitudeMeters>110</AltitudeMeters></Trackpoint>
      </Track></Course></Courses></TrainingCenterDatabase>`;
    const res = await api.importEventJson({ mode: 'text', format: 'tcx', content: noDistTcx });
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F03-03 Malformed TCX XML returns 400/422 structured error', async ({ request }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('tcx/malformed.tcx');
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F03-04 TCX containing <AltitudeMeters>NaN</AltitudeMeters> rejects 4xx or strips NaN safely', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const nanTcx = `<?xml version="1.0"?><TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
      <Courses><Course><Name>NaN Alt</Name><Track>
        <Trackpoint><DistanceMeters>0</DistanceMeters><AltitudeMeters>NaN</AltitudeMeters></Trackpoint>
        <Trackpoint><DistanceMeters>2500</DistanceMeters><AltitudeMeters>100</AltitudeMeters></Trackpoint>
        <Trackpoint><DistanceMeters>5000</DistanceMeters><AltitudeMeters>NaN</AltitudeMeters></Trackpoint>
      </Track></Course></Courses></TrainingCenterDatabase>`;
    const res = await api.importEventJson({ mode: 'text', format: 'tcx', content: nanTcx });
    expect([200, 400, 422]).toContain(res.status);
    if (res.status === 200) {
      assertValidTargetProfile((res.body as ImportEventSuccess).event, { expectedSourceType: 'tcx' });
    } else {
      assertValidErrorBody(res.body);
    }
  });

  test('T2-F03-05 TCX missing <AltitudeMeters> returns finite 0-gain profile with warnings OR structured 4xx', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('tcx/missing-altitude.tcx');
    expect([200, 400, 422]).toContain(res.status);
    if (res.status === 200) {
      const event = (res.body as ImportEventSuccess).event;
      assertValidTargetProfile(event, { expectedSourceType: 'tcx' });
      expect(event.distanceMeters).toBeGreaterThan(2000);
      expect(event.elevationGainMeters).toBe(0);
    } else {
      assertValidErrorBody(res.body);
    }
  });

  // ---------------------------------------------------------------------------
  // F4: CSV/TSV Boundary & Error Handling
  // ---------------------------------------------------------------------------
  test('T2-F04-01 Headerless 2-column numeric CSV falls back cleanly to 5,000m profile', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('csv/headerless.csv');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv', allowZeroGain: false });
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4900);
    expect(event.distanceMeters).toBeLessThanOrEqual(5100);
  });

  test('T2-F04-02 Header-only CSV returns 400/422 structured error', async ({ request }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'text',
      format: 'csv',
      content: 'distance_m,elevation_m\n',
    });
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F04-03 Single data row CSV returns 400/422 structured error', async ({ request }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'text',
      format: 'csv',
      content: 'distance_m,elevation_m\n0,100\n',
    });
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F04-04 Non-numeric corrupted CSV rows return 400/422 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'text',
      format: 'csv',
      content: 'distance_m,elevation_m\nabc,xyz\nfoo,bar\n',
    });
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F04-05 Negative or non-monotonic CSV distances return 400/422 error (never negative distanceMeters)', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'text',
      format: 'csv',
      content: 'distance_m,elevation_m\n0,100\n-500,120\n200,110\n',
    });
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  // ---------------------------------------------------------------------------
  // F5: URL & HTML Importer Security & Error Boundaries (8 tests)
  // ---------------------------------------------------------------------------
  test('T2-F05-01 SSRF loopback targets (127.0.0.1:80, localhost:3000, [::1]) are rejected with 400/403', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    for (const ssrfUrl of [
      'http://127.0.0.1:80/admin',
      'http://localhost:3000/api/health',
      'http://[::1]/secret',
    ]) {
      const res = await api.importEventJson({ mode: 'url', url: ssrfUrl });
      expect([400, 403], `Expected SSRF block for ${ssrfUrl}, got ${res.status}`).toContain(res.status);
      assertValidErrorBody(res.body);
    }
  });

  test('T2-F05-02 SSRF cloud metadata (169.254.169.254) and RFC1918 private IPs are rejected with 400/403', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    for (const ssrfUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal',
      'http://192.168.1.1/router',
    ]) {
      const res = await api.importEventJson({ mode: 'url', url: ssrfUrl });
      expect([400, 403], `Expected SSRF block for ${ssrfUrl}, got ${res.status}`).toContain(res.status);
      assertValidErrorBody(res.body);
    }
  });

  test('T2-F05-03 Forbidden URL schemes (file://, ftp://, javascript:) are rejected with 400/403', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    for (const badScheme of [
      'file:///etc/passwd',
      'ftp://example.com/course.gpx',
      'javascript:alert(1)',
    ]) {
      const res = await api.importEventJson({ mode: 'url', url: badScheme });
      expect([400, 403], `Expected scheme block for ${badScheme}, got ${res.status}`).toContain(
        res.status
      );
      assertValidErrorBody(res.body);
    }
  });

  test('T2-F05-04 Upstream HTTP 404 and 403 return structured error with fallbackHint (never 500)', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    for (const path of ['/status/404', '/status/403']) {
      const res = await api.importEventJson({ mode: 'url', url: `${fixtureBaseUrl}${path}` });
      expect([403, 404, 422, 502]).toContain(res.status);
      assertValidErrorBody(res.body);
      expect(res.body.error.fallbackHint?.length ?? 0).toBeGreaterThan(0);
    }
  });

  test('T2-F05-05 Binary application/pdf, image/jpeg, and >16s slow timeout return structured 4xx/502/504 (never 500)', async ({
    request,
  }) => {
    test.setTimeout(60_000);
    const api = new ApiClient(request);

    const pdfRes = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/binary.pdf`,
    });
    expect([400, 415, 422, 502]).toContain(pdfRes.status);
    assertValidErrorBody(pdfRes.body);

    const imgRes = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/image.jpg`,
    });
    expect([400, 415, 422, 502]).toContain(imgRes.status);
    assertValidErrorBody(imgRes.body);

    const slowRes = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/slow`,
    });
    expect([400, 408, 422, 502, 504]).toContain(slowRes.status);
    assertValidErrorBody(slowRes.body);
  });

  test('T2-F05-06 HTML page with zero race distance/elevation cues returns 400/422 (never fabricates distance)', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const html = readE2eFixture('html/no-race-data.html');
    const res = await api.importEventJson({ mode: 'html', content: html });
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F05-07 Oversized (>11MB) HTML response is rejected cleanly by byte limit without 500 crash', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/oversized.html`,
    });
    expect([400, 413, 422, 502]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F05-08 Upstream HTTP 500 maps to structured 422/502 error with fallbackHint (never uncaught 500)', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/status/500`,
    });
    expect([422, 502]).toContain(res.status);
    assertValidErrorBody(res.body);
    expect(res.body.error.fallbackHint?.length ?? 0).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // F6: Resampling, Smoothing & Export Boundaries
  // ---------------------------------------------------------------------------
  test('T2-F06-01 Zero-distance duplicate GPX points return 400/422 (guards division-by-zero NaN)', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('gpx/zero-dist.gpx');
    expect([400, 422]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F06-02 Flat zero-variance CSV (ele=10m) returns exact 0 gain, 0 loss, 0 net, min=max=10', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('csv/flat-zero-var.csv');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv' });
    expect(event.elevationGainMeters).toBe(0);
    expect(event.elevationLossMeters).toBe(0);
    expect(event.netElevationMeters).toBe(0);
    expect(event.minElevationMeters).toBe(10);
    expect(event.maxElevationMeters).toBe(10);
  });

  test('T2-F06-03 Sub-deadband +/-2.0m oscillation vs real 10m climb preserves only real climb', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const csv = [
      'distance_m,elevation_m',
      '0,100',
      '500,102',
      '1000,100',
      '1500,102',
      '2000,100',
      '2500,110',
      '3000,110',
    ].join('\n');
    const res = await api.importEventJson({ mode: 'text', format: 'csv', content: csv });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv' });
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(8);
    expect(event.elevationGainMeters).toBeLessThanOrEqual(16);
  });

  test('T2-F06-04 Below-sea-level negative elevations (-85m to -40m) are preserved without clamping to 0', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.importEventFile('csv/below-sea-level.csv');
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv' });
    expect(event.minElevationMeters).toBeLessThanOrEqual(-80);
    expect(event.maxElevationMeters).toBeLessThanOrEqual(-35);
    expect(event.elevationGainMeters).toBeGreaterThanOrEqual(40);
  });

  test('T2-F06-05 Steep vertical spike over 0.1m horizontal step produces finite NaN-free 100-pt profile', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const csv = [
      'distance_m,elevation_m',
      '0,10',
      '1000,10',
      '1000.1,60',
      '2000,60',
      '5000,20',
    ].join('\n');
    const res = await api.importEventJson({ mode: 'text', format: 'csv', content: csv });
    expect(res.status).toBe(200);
    const event = (res.body as ImportEventSuccess).event;
    assertValidTargetProfile(event, { expectedSourceType: 'csv' });
  });

  // ---------------------------------------------------------------------------
  // F7: Similarity & Distance Filter Boundaries
  // ---------------------------------------------------------------------------
  test('T2-F07-01 Flat-to-flat correlation guard: 0-variance target in flat Miami Beach produces finite correlation', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: MIAMI_START,
      targetEvent: targetFlatZeroVar,
      preferences: { maxResults: 3 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    for (const r of data.routes) {
      assertValidRouteCandidate(r, targetFlatZeroVar.distanceMeters);
    }
  });

  test('T2-F07-02 Extreme short 1km (1000m) target in Boston returns valid routes or diagnostic relaxation', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const shortCsv = 'distance_m,elevation_m\n0,10\n500,15\n1000,10\n';
    const imp = await api.importEventJson({ mode: 'text', format: 'csv', content: shortCsv });
    expect(imp.status).toBe(200);
    const target1k = (imp.body as ImportEventSuccess).event;

    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target1k,
      preferences: { maxResults: 3 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    const withinStrict = data.routes.every(
      (r) => r.distanceMeters >= 850 && r.distanceMeters <= 1150
    );
    if (!withinStrict) {
      expect(data.warnings?.length ?? 0).toBeGreaterThanOrEqual(1);
    }
    assertValidRouteCandidate(data.routes[0], target1k.distanceMeters, {
      allowRelaxedDistance: true,
      minCoordinates: 5,
    });
  });

  test('T2-F07-03 Extreme long 42,195m marathon target in Boston returns valid routed candidates', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const marathonCsv = 'distance_m,elevation_m\n0,10\n21000,60\n42195,15\n';
    const imp = await api.importEventJson({ mode: 'text', format: 'csv', content: marathonCsv });
    expect(imp.status).toBe(200);
    const targetMarathon = (imp.body as ImportEventSuccess).event;

    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: targetMarathon,
      preferences: { maxResults: 2 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    expect(data.routes[0].distanceMeters).toBeGreaterThan(30_000);
    assertValidRouteCandidate(data.routes[0], targetMarathon.distanceMeters, {
      allowRelaxedDistance: true,
      minCoordinates: 80,
    });
  });

  test('T2-F07-04 Impossible terrain mismatch (1,000m climb over 5km in flat Miami Beach) returns best-effort finite scores', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const extremeCsv = 'distance_m,elevation_m\n0,0\n2500,1000\n5000,0\n';
    const imp = await api.importEventJson({ mode: 'text', format: 'csv', content: extremeCsv });
    expect(imp.status).toBe(200);
    const extremeTarget = (imp.body as ImportEventSuccess).event;

    const res = await api.generateRoutes({
      start: MIAMI_START,
      targetEvent: extremeTarget,
      preferences: { maxResults: 2 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    assertValidRouteCandidate(data.routes[0], extremeTarget.distanceMeters);
  });

  test('T2-F07-05 preferences.maxResults=1 limits returned routes array to length 1', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
      preferences: { maxResults: 1 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBe(1);
    assertValidRouteCandidate(data.routes[0], target5kFlat.distanceMeters);
  });

  // ---------------------------------------------------------------------------
  // F8: Geocoding Boundaries & Errors
  // ---------------------------------------------------------------------------
  test('T2-F08-01 GET /api/geocode with empty or missing q returns 400 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const missing = await api.geocodeGet(undefined);
    expect(missing.status).toBe(400);
    assertValidErrorBody(missing.body);

    const empty = await api.geocodeGet('   ');
    expect(empty.status).toBe(400);
    assertValidErrorBody(empty.body);
  });

  test('T2-F08-02 Unresolvable gibberish query returns 404 or empty results[] (never bogus coords or 500)', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.geocodeGet('zzzqxjkv_nonexistent_place_99999');
    expect([200, 404]).toContain(res.status);
    if (res.status === 200) {
      const body = res.body as { results: unknown[] };
      expect(body.results).toEqual([]);
    } else {
      assertValidErrorBody(res.body);
    }
  });

  test('T2-F08-03 Out-of-range coordinates (95.0,-71.0 and 42.3,185.0) are not accepted as provider=coordinates', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    for (const q of ['95.0,-71.0', '42.3,185.0']) {
      const res = await api.geocodeGet(q);
      expect([200, 400, 404]).toContain(res.status);
      if (res.status === 200) {
        const body = res.body as { results: Array<{ provider: string }> };
        expect(body.results.every((r) => r.provider !== 'coordinates')).toBe(true);
      } else {
        assertValidErrorBody(res.body);
      }
    }
  });

  test('T2-F08-04 XSS payload and 600-char oversized query do not 500 or reflect unescaped HTML', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const xss = await api.geocodeGet('<script>alert(1)</script>');
    expect([200, 400, 404]).toContain(xss.status);
    expect(xss.rawText).not.toContain('<script>alert(1)</script>');

    const longRes = await api.geocodeGet('a'.repeat(600));
    expect([200, 400, 404]).toContain(longRes.status);
  });

  test('T2-F08-05 POST /api/geocode with {} (missing q) returns 400 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.geocodePost({});
    expect(res.status).toBe(400);
    assertValidErrorBody(res.body);
  });

  // ---------------------------------------------------------------------------
  // F9: Routing & Elevation API Boundaries
  // ---------------------------------------------------------------------------
  test('T2-F09-01 Unroutable Atlantic Ocean (0.0, 0.0) returns 404/422/502 structured error (never ocean straight line)', async ({
    request,
  }) => {
    test.setTimeout(60_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: { lat: 0.0, lon: 0.0, displayName: 'Null Island' },
      targetEvent: target5kFlat,
    });
    expect([400, 404, 422, 502]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F09-02 Unroutable polar coordinate (89.9, 0.0) returns 404/422/502 structured error', async ({
    request,
  }) => {
    test.setTimeout(60_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: { lat: 89.9, lon: 0.0, displayName: 'North Pole' },
      targetEvent: target5kFlat,
    });
    expect([400, 404, 422, 502]).toContain(res.status);
    assertValidErrorBody(res.body);
  });

  test('T2-F09-03 Constrained island Key West (24.5551, -81.7800) requesting 21.1km returns valid routes or clean 422 (never 500)', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const imp = await api.importEventFile('csv/imperial-mi-ft.csv');
    expect(imp.status).toBe(200);
    const halfEvent = (imp.body as ImportEventSuccess).event;

    const res = await api.generateRoutes({
      start: { lat: 24.5551, lon: -81.78, displayName: 'Key West, FL' },
      targetEvent: halfEvent,
      preferences: { maxResults: 2 },
    });
    expect([200, 422]).toContain(res.status);
    if (res.status === 200) {
      const data = res.body as GenerateRoutesSuccess;
      expect(data.routes.length).toBeGreaterThanOrEqual(1);
      assertValidRouteCandidate(data.routes[0], halfEvent.distanceMeters, {
        allowRelaxedDistance: true,
      });
    } else {
      assertValidErrorBody(res.body);
    }
  });

  test('T2-F09-04 Slightly off-road park coordinate (Boston Common lawn) snaps onto pedestrian network', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: { lat: 42.3555, lon: -71.0656, displayName: 'Boston Common Lawn' },
      targetEvent: target5kFlat,
      preferences: { maxResults: 2 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    assertValidRouteCandidate(data.routes[0], target5kFlat.distanceMeters);
  });

  test('T2-F09-05 All route coordinates are finite, within lat/lon bounds, and free of (0, 0) vertices', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
      preferences: { maxResults: 3 },
    });
    expect(res.status).toBe(200);
    const data = res.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    for (const r of data.routes) {
      for (const pt of r.coordinates) {
        assertValidCoordinate(pt);
        expect(Number.isFinite(pt.ele)).toBe(true);
      }
    }
  });

  // ---------------------------------------------------------------------------
  // F10: Route Generation Input Validation
  // ---------------------------------------------------------------------------
  test('T2-F10-01 POST /api/generate-routes missing start or targetEvent returns 400 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const noStart = await api.generateRoutes({ targetEvent: target5kFlat });
    expect(noStart.status).toBe(400);
    assertValidErrorBody(noStart.body);

    const noTarget = await api.generateRoutes({ start: BOSTON_START });
    expect(noTarget.status).toBe(400);
    assertValidErrorBody(noTarget.body);
  });

  test('T2-F10-02 POST /api/generate-routes invalid start lat=999 returns 400 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: { lat: 999, lon: -71 },
      targetEvent: target5kFlat,
    });
    expect(res.status).toBe(400);
    assertValidErrorBody(res.body);
  });

  test('T2-F10-03 POST /api/generate-routes invalid targetEvent.distanceMeters (0, -500, 500000) returns 400/422', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    for (const badDist of [0, -500, 500_000]) {
      const res = await api.generateRoutes({
        start: BOSTON_START,
        targetEvent: { ...target5kFlat, distanceMeters: badDist },
      });
      expect([400, 422], `Expected rejection for distanceMeters=${badDist}`).toContain(res.status);
      assertValidErrorBody(res.body);
    }
  });

  test('T2-F10-04 POST /api/generate-routes empty targetEvent.profile [] returns 400 structured error', async ({
    request,
  }) => {
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: { ...target5kFlat, profile: [] },
    });
    expect(res.status).toBe(400);
    assertValidErrorBody(res.body);
  });

  test('T2-F10-05 POST /api/generate-routes invalid preferences rejects 400 or safely clamps without 500', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const res = await api.generateRoutes({
      start: BOSTON_START,
      targetEvent: target5kFlat,
      preferences: { routeType: 'teleport', maxResults: -1 },
    });
    expect([200, 400]).toContain(res.status);
    if (res.status === 400) {
      assertValidErrorBody(res.body);
    } else {
      const data = res.body as GenerateRoutesSuccess;
      expect(data.routes.length).toBeGreaterThanOrEqual(1);
    }
  });
});

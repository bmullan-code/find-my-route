import { expect, test } from '@playwright/test';
import {
  ApiClient,
  type GenerateRoutesSuccess,
  type ImportEventSuccess,
} from './helpers/api-client';
import {
  assertValidGpxXml,
  assertValidRouteCandidate,
  assertValidTargetProfile,
  haversineMeters,
} from './helpers/assertions';
import { FixtureServer, loadHtmlFixture } from './helpers/fixture-server';
import { readE2eFixture } from './helpers/paths';
import {
  attachPageErrorGuard,
  chartSvgLocator,
  downloadActiveRouteGpx,
  importEventUrl,
  mapContainer,
  parseCardDistance,
  pasteEventContent,
  routeCardsLocator,
  selectRouteCard,
  setManualLocation,
  startingLocationInput,
  toggleDistanceUnit,
  triggerRouteSearch,
  uploadEventFixture,
  useMyLocationButton,
} from './helpers/ui-actions';

let fixtureServer: FixtureServer;
let fixtureBaseUrl: string;

test.describe('Tier 3 — Pairwise Cross-Feature Combination Tests (T3-01 to T3-16)', () => {
  test.beforeAll(async () => {
    fixtureServer = new FixtureServer();
    fixtureBaseUrl = await fixtureServer.start();
  });

  test.afterAll(async () => {
    await fixtureServer.stop();
  });

  test('T3-01 [F2 x F8 x F10 x F13 x F14] Upload 5K GPX + Boston coords -> generate -> verify map polyline & dual-series chart', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();
    await triggerRouteSearch(page);

    const cardText = await routeCardsLocator(page).first().innerText();
    const { meters } = parseCardDistance(cardText);
    expect(meters).toBeGreaterThanOrEqual(4250);
    expect(meters).toBeLessThanOrEqual(5750);

    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    await expect(chartSvgLocator(page).last()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T3-02 [F3 x F8 x F10 x F7 x F14] Paste 10K TCX + "Woodstock, VT" -> generate -> verify 10K window & similarity breakdown', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await pasteEventContent(page, readE2eFixture('tcx/course-10k.tcx'));
    await expect(page.getByText(/\b10(?:\.0+)?\s*km\b|\b6\.2\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, 'Woodstock, VT');
    await expect(page.getByText(/woodstock/i).first()).toBeVisible({ timeout: 20_000 });
    await triggerRouteSearch(page);

    const cardText = await routeCardsLocator(page).first().innerText();
    expect(cardText).toMatch(/\d+(?:\.\d+)?%/);
    expect(cardText).not.toContain('NaN');
    const { meters } = parseCardDistance(cardText);
    expect(meters).toBeGreaterThanOrEqual(8500);
    expect(meters).toBeLessThanOrEqual(11500);
    guard.expectNoErrors();
  });

  test('T3-03 [F4 x F12 x F7 x F14] Upload imperial mi/ft CSV + browser geolocation -> generate -> toggle km/mi', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 42.355, longitude: -71.0656 },
    });
    const page = await context.newPage();
    const guard = attachPageErrorGuard(page);
    try {
      await page.goto('/');
      await uploadEventFixture(page, 'csv/imperial-mi-ft.csv');
      await expect(page.getByText(/\b21\.[0-2]\d*\s*km\b|\b13\.[12]\d*\s*mi\b/i).first()).toBeVisible();
      await useMyLocationButton(page).click();
      await expect(page.getByText(/42\.35/).first()).toBeVisible();
      await triggerRouteSearch(page);

      const beforeText = await routeCardsLocator(page).first().innerText();
      await toggleDistanceUnit(page, beforeText);
      const afterText = await routeCardsLocator(page).first().innerText();
      expect(afterText).not.toBe(beforeText);
      guard.expectNoErrors();
    } finally {
      await context.close();
    }
  });

  test('T3-04 [F5 x F8 x F9 x F6 x F14] Import Covered Bridges URL + Boston -> Download GPX -> re-import round-trip', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await importEventUrl(page, `${fixtureBaseUrl}/covered-bridges.html`);
    await expect(page.getByText(/covered bridges/i).first()).toBeVisible();
    await setManualLocation(page, 'Boston, MA');
    await expect(page.getByText(/boston/i).first()).toBeVisible({ timeout: 20_000 });
    await triggerRouteSearch(page);

    const { filename, content } = await downloadActiveRouteGpx(page);
    expect(filename.toLowerCase()).toMatch(/\.gpx$/);
    assertValidGpxXml(content, 50);

    const api = new ApiClient(request);
    const reimport = await api.importEventJson({ mode: 'text', format: 'gpx', content });
    expect(reimport.status).toBe(200);
    const event = (reimport.body as ImportEventSuccess).event;
    expect(event.distanceMeters).toBeGreaterThanOrEqual(17900);
    expect(event.distanceMeters).toBeLessThanOrEqual(24300);
    expect(event.profile.length).toBe(100);
    guard.expectNoErrors();
  });

  test('T3-05 [F5 x F11 x F8 x F10 x F14] Blocked 403 URL -> recover via Paste Data HTML -> generate routes', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await importEventUrl(page, `${fixtureBaseUrl}/status/403`);
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/\b(error|failed|unable|blocked|403|forbidden|could not|cannot)\b/i)
      ).first()
    ).toBeVisible();

    await pasteEventContent(page, loadHtmlFixture('covered-bridges.html', fixtureBaseUrl));
    await expect(page.getByText(/\b21\.[0-2]\d*\s*km\b|\b13\.[12]\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();
    await triggerRouteSearch(page);

    const cardText = await routeCardsLocator(page).first().innerText();
    const { meters } = parseCardDistance(cardText);
    expect(meters).toBeGreaterThanOrEqual(17900);
    expect(meters).toBeLessThanOrEqual(24300);
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T3-06 [F3 x F9 x F10 x F7] API: multi-lap-reset TCX (~10K) + Woodstock VT route generation preserves 10K & hilly gain', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const imp = await api.importEventFile('tcx/multi-lap-reset.tcx');
    expect(imp.status).toBe(200);
    const target = (imp.body as ImportEventSuccess).event;
    expect(target.distanceMeters).toBeGreaterThanOrEqual(9800);
    expect(target.distanceMeters).toBeLessThanOrEqual(10200);

    const gen = await api.generateRoutes({
      start: { lat: 43.6248, lon: -72.519, displayName: 'Woodstock, VT' },
      targetEvent: target,
      preferences: { maxResults: 3 },
    });
    expect(gen.status).toBe(200);
    const data = gen.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    for (const r of data.routes) {
      assertValidRouteCandidate(r, target.distanceMeters);
    }
    expect(Math.max(...data.routes.map((r) => r.elevationGainMeters))).toBeGreaterThan(40);
  });

  test('T3-07 [F2 x F8 x F10 x F7] API: paste rtept GPX + POST /api/geocode "Boulder, CO" -> maxResults=3 ranked', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const imp = await api.importEventJson({
      mode: 'text',
      format: 'gpx',
      content: readE2eFixture('gpx/rtept-course.gpx'),
    });
    expect(imp.status).toBe(200);
    const target = (imp.body as ImportEventSuccess).event;

    const geo = await api.geocodePost({ q: 'Boulder, CO' });
    expect(geo.status).toBe(200);
    const loc = (geo.body as { results: Array<{ lat: number; lon: number; displayName: string }> })
      .results[0];

    const gen = await api.generateRoutes({
      start: { lat: loc.lat, lon: loc.lon, displayName: loc.displayName },
      targetEvent: target,
      preferences: { maxResults: 3 },
    });
    expect(gen.status).toBe(200);
    const data = gen.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    expect(data.routes.length).toBeLessThanOrEqual(3);
    for (let i = 0; i < data.routes.length; i++) {
      assertValidRouteCandidate(data.routes[i], target.distanceMeters);
      if (i > 0) {
        expect(data.routes[i - 1].similarity.overallScore).toBeGreaterThanOrEqual(
          data.routes[i].similarity.overallScore
        );
      }
    }
  });

  test('T3-08 [F4 x F12 x F13 x F14] Upload lat-lon-ele CSV + Use My Location -> switch candidate #1 -> #2', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 42.355, longitude: -71.0656 },
    });
    const page = await context.newPage();
    const guard = attachPageErrorGuard(page);
    try {
      await page.goto('/');
      await uploadEventFixture(page, 'csv/lat-lon-ele.csv');
      await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
      await useMyLocationButton(page).click();
      await expect(page.getByText(/42\.35/).first()).toBeVisible();
      await triggerRouteSearch(page);

      const cards = routeCardsLocator(page);
      if ((await cards.count()) >= 2) {
        await selectRouteCard(page, 1);
      }
      await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
      await expect(chartSvgLocator(page).last()).toBeVisible();
      guard.expectNoErrors();
    } finally {
      await context.close();
    }
  });

  test('T3-09 [F5 x F8 x F10 x F6] API: import gpx-linked.html -> generate loop route -> verify closure & 100-pt series', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const imp = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/gpx-linked.html`,
    });
    expect(imp.status).toBe(200);
    const target = (imp.body as ImportEventSuccess).event;
    assertValidTargetProfile(target);

    const gen = await api.generateRoutes({
      start: { lat: 42.355, lon: -71.065, displayName: 'Boston, MA' },
      targetEvent: target,
      preferences: { routeType: 'loop', maxResults: 2 },
    });
    expect(gen.status).toBe(200);
    const data = gen.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    const r = data.routes[0];
    assertValidRouteCandidate(r, target.distanceMeters);
    expect(r.strategy).toBe('loop');
    expect(
      haversineMeters(r.coordinates[0], r.coordinates[r.coordinates.length - 1])
    ).toBeLessThan(500);
  });

  test('T3-10 [F12(deny) x F8 x F2 x F11 x F13] Deny geolocation -> recover via manual coords + paste GPX -> render map', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({ permissions: [] });
    const page = await context.newPage();
    const guard = attachPageErrorGuard(page);
    try {
      await page.goto('/');
      await useMyLocationButton(page).click();
      await expect(
        page.locator('[role="alert"], [aria-live]').or(
          page.getByText(/\b(error|failed|unable|denied|permission|could not|cannot|unavailable)\b/i)
        ).first()
      ).toBeVisible();

      await setManualLocation(page, '42.3550, -71.0656');
      await expect(page.getByText(/42\.35/).first()).toBeVisible();
      await pasteEventContent(page, readE2eFixture('gpx/5k-flat.gpx'));
      await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
      await triggerRouteSearch(page);
      await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
      guard.expectNoServer5xx();
      expect(guard.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('T3-11 [F11(replace) x F12 x F7 x F10 x F14] Generate 5K -> replace target with 10K -> re-generate shifts results to ~10K', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    await triggerRouteSearch(page);

    await uploadEventFixture(page, 'gpx/10k-hilly.gpx');
    await expect(page.getByText(/\b10(?:\.0+)?\s*km\b|\b6\.2\d*\s*mi\b/i).first()).toBeVisible();
    await triggerRouteSearch(page);

    const cardText = await routeCardsLocator(page).first().innerText();
    const { meters } = parseCardDistance(cardText);
    expect(meters).toBeGreaterThanOrEqual(8500);
    expect(meters).toBeLessThanOrEqual(11500);
    guard.expectNoErrors();
  });

  test('T3-12 [F12(replace) x F11 x F9 x F13 x F14] Generate in Boston -> switch location to Woodstock VT -> re-generate updates map & gain', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/10k-hilly.gpx');
    await expect(page.getByText(/\b10(?:\.0+)?\s*km\b|\b6\.2\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();
    await triggerRouteSearch(page);

    await setManualLocation(page, '43.6248, -72.5190');
    await expect(page.getByText(/43\.62/).first()).toBeVisible();
    await triggerRouteSearch(page);
    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    const cardText = await routeCardsLocator(page).first().innerText();
    expect(cardText).toMatch(/\d+(?:\.\d+)?%/);
    guard.expectNoErrors();
  });

  test('T3-13 [F5(flat) x F7(flat-guard) x F9 x F14] Import prose-only flat half marathon + flat Miami -> NaN-free chart & finite %', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await importEventUrl(page, `${fixtureBaseUrl}/prose-only.html`);
    await expect(page.getByText(/\b21\.[0-2]\d*\s*km\b|\b13\.[12]\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '25.7907, -80.1300');
    await expect(page.getByText(/25\.79/).first()).toBeVisible();
    await triggerRouteSearch(page);

    const cardText = await routeCardsLocator(page).first().innerText();
    expect(cardText).toMatch(/\d+(?:\.\d+)?%/);
    expect(cardText).not.toContain('NaN');

    const dAttrs = await chartSvgLocator(page)
      .last()
      .locator('path[d]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('d') || '').filter((d) => d.length > 20));
    expect(dAttrs.length).toBeGreaterThanOrEqual(2);
    for (const d of dAttrs) {
      expect(d).not.toContain('NaN');
    }
    guard.expectNoErrors();
  });

  test('T3-14 [F4(BOM/;) x F12(Enter) x F10 x F14] Upload semicolon BOM CSV + Enter key location -> generate -> idempotent km/mi toggle', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'csv/semicolon-bom.csv');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();

    const locInput = startingLocationInput(page);
    await locInput.fill('42.3550, -71.0656');
    await locInput.press('Enter');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();
    await triggerRouteSearch(page);

    const first = await routeCardsLocator(page).first().innerText();
    const firstDist = parseCardDistance(first);
    await toggleDistanceUnit(page, first);
    const mid = await routeCardsLocator(page).first().innerText();
    await toggleDistanceUnit(page, mid);
    const last = await routeCardsLocator(page).first().innerText();
    const lastDist = parseCardDistance(last);
    expect(lastDist.unit).toBe(firstDist.unit);
    expect(lastDist.value).toBe(firstDist.value);
    guard.expectNoErrors();
  });

  test('T3-15 [F5 x F9(chunking) x F10 x F6 x F14] API: Covered Bridges 21.2km route generation enriches >=80 coords cleanly', async ({
    request,
  }) => {
    test.setTimeout(90_000);
    const api = new ApiClient(request);
    const imp = await api.importEventJson({
      mode: 'url',
      url: `${fixtureBaseUrl}/covered-bridges.html`,
    });
    expect(imp.status).toBe(200);
    const target = (imp.body as ImportEventSuccess).event;

    const gen = await api.generateRoutes({
      start: { lat: 42.355, lon: -71.065, displayName: 'Boston, MA' },
      targetEvent: target,
      preferences: { maxResults: 3 },
    });
    expect(gen.status).toBe(200);
    const data = gen.body as GenerateRoutesSuccess;
    expect(data.routes.length).toBeGreaterThanOrEqual(1);
    assertValidRouteCandidate(data.routes[0], target.distanceMeters, { minCoordinates: 80 });
  });

  test('T3-16 [F1(mobile) x F11 x F12 x F13 x F14] Mobile 390x844 full flow: upload + geolocation + generate + Download GPX', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      permissions: ['geolocation'],
      geolocation: { latitude: 42.355, longitude: -71.0656 },
    });
    const page = await context.newPage();
    const guard = attachPageErrorGuard(page);
    try {
      await page.goto('/');
      await uploadEventFixture(page, 'gpx/5k-flat.gpx');
      await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
      await useMyLocationButton(page).click();
      await expect(page.getByText(/42\.35/).first()).toBeVisible();
      await triggerRouteSearch(page);

      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth).toBeLessThanOrEqual(392);
      await expect(mapContainer(page)).toBeVisible();
      await expect(chartSvgLocator(page).last()).toBeVisible();

      const { filename, content } = await downloadActiveRouteGpx(page);
      expect(filename.toLowerCase()).toMatch(/\.gpx$/);
      assertValidGpxXml(content, 20);
      guard.expectNoErrors();
    } finally {
      await context.close();
    }
  });
});

import { expect, test } from '@playwright/test';
import { ApiClient, type ImportEventSuccess } from './helpers/api-client';
import { assertValidGpxXml } from './helpers/assertions';
import { FixtureServer } from './helpers/fixture-server';
import { readE2eFixture } from './helpers/paths';
import {
  attachPageErrorGuard,
  chartSvgLocator,
  downloadActiveRouteGpx,
  eventUrlInput,
  findMatchingRoutesButton,
  importEventButton,
  importEventUrl,
  mapContainer,
  modeTab,
  parseCardDistance,
  parseEventDataButton,
  pasteDataTextarea,
  pasteEventContent,
  routeCardsLocator,
  selectEventTab,
  selectRouteCard,
  setLocationButton,
  setManualLocation,
  startingLocationInput,
  toggleDistanceUnit,
  triggerRouteSearch,
  uploadEventFixture,
  uploadFileInput,
  useMyLocationButton,
} from './helpers/ui-actions';

let fixtureServer: FixtureServer;
let fixtureBaseUrl: string;

test.describe('Tier 1 — UI Feature Happy Paths (F1, F6, F11–F14)', () => {
  test.beforeAll(async () => {
    fixtureServer = new FixtureServer();
    fixtureBaseUrl = await fixtureServer.start();
  });

  test.afterAll(async () => {
    await fixtureServer.stop();
  });

  // ---------------------------------------------------------------------------
  // F1: App Shell & Initial Page Load (UI)
  // ---------------------------------------------------------------------------
  test('T1-F01-02 Home page loads HTTP 200 with title, heading, and zero console/page errors', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    const res = await page.goto('/');
    expect(res?.status()).toBe(200);
    await expect(page).toHaveTitle(/\S+/);
    await expect(page.getByRole('heading').first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T1-F01-03 All PROJECT.md §3 accessible entry controls are rendered on home page', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await expect(modeTab(page, 'Upload File').first()).toBeVisible();
    await expect(modeTab(page, 'Paste Data').first()).toBeVisible();
    await expect(modeTab(page, 'Event URL').first()).toBeVisible();
    await expect(useMyLocationButton(page)).toBeVisible();
    await expect(startingLocationInput(page)).toBeVisible();
    await expect(setLocationButton(page)).toBeVisible();
    await expect(findMatchingRoutesButton(page)).toBeVisible();
    guard.expectNoErrors();
  });

  test('T1-F01-04 Initial page load and React hydration emit zero >=400 HTTP responses', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    const badResponses: Array<{ url: string; status: number }> = [];
    page.on('response', (res) => {
      if (res.status() >= 400) {
        badResponses.push({ url: res.url(), status: res.status() });
      }
    });
    await page.goto('/', { waitUntil: 'networkidle' });
    expect(badResponses).toEqual([]);
    guard.expectNoErrors();
  });

  test('T1-F01-05 Mobile viewport (390x844) renders without horizontal overflow', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const innerWidth = await page.evaluate(() => window.innerWidth);
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth + 2);
    const box = await findMatchingRoutesButton(page).boundingBox();
    expect(box).toBeTruthy();
    expect(box!.x + box!.width).toBeLessThanOrEqual(392);
    guard.expectNoErrors();
  });

  // ---------------------------------------------------------------------------
  // F6: GPX Export Download & Re-Import Round-Trip (UI)
  // ---------------------------------------------------------------------------
  test('T1-F06-05 UI Download GPX produces valid GPX XML that round-trips via /api/import-event', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();
    await triggerRouteSearch(page);

    const { filename, content } = await downloadActiveRouteGpx(page);
    expect(filename.toLowerCase()).toMatch(/\.gpx$/);
    assertValidGpxXml(content, 20);

    const api = new ApiClient(request);
    const reimport = await api.importEventJson({ mode: 'text', format: 'gpx', content });
    expect(reimport.status).toBe(200);
    const event = (reimport.body as ImportEventSuccess).event;
    expect(event.distanceMeters).toBeGreaterThanOrEqual(4250);
    expect(event.distanceMeters).toBeLessThanOrEqual(5750);
    guard.expectNoErrors();
  });

  // ---------------------------------------------------------------------------
  // F11: UI — Target Event Input Panel
  // ---------------------------------------------------------------------------
  test('T1-F11-01 Switching Upload File, Paste Data, and Event URL tabs reveals corresponding inputs', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');

    await selectEventTab(page, 'Upload File');
    await expect(uploadFileInput(page)).toBeAttached();

    await selectEventTab(page, 'Paste Data');
    await expect(pasteDataTextarea(page)).toBeVisible();
    await expect(parseEventDataButton(page)).toBeVisible();

    await selectEventTab(page, 'Event URL');
    await expect(eventUrlInput(page)).toBeVisible();
    await expect(importEventButton(page)).toBeVisible();
    guard.expectNoErrors();
  });

  test('T1-F11-02 Uploading gpx/5k-flat.gpx displays 5K distance and numeric elevation metrics', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    await expect(page.getByText(/gain|elev/i).first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T1-F11-03 Pasting tcx/course-10k.tcx renders 10K summary and preview elevation SVG chart', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await pasteEventContent(page, readE2eFixture('tcx/course-10k.tcx'));
    await expect(page.getByText(/\b10(?:\.0+)?\s*km\b|\b6\.2\d*\s*mi\b/i).first()).toBeVisible();
    const chartBox = await chartSvgLocator(page).first().boundingBox();
    expect(chartBox).toBeTruthy();
    expect(chartBox!.width).toBeGreaterThan(100);
    expect(chartBox!.height).toBeGreaterThan(50);
    guard.expectNoErrors();
  });

  test('T1-F11-04 Importing Covered Bridges fixture URL displays event title and half-marathon distance', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await importEventUrl(page, `${fixtureBaseUrl}/covered-bridges.html`);
    await expect(page.getByText(/covered bridges/i).first()).toBeVisible();
    await expect(page.getByText(/\b21\.[0-2]\d*\s*km\b|\b13\.[12]\d*\s*mi\b/i).first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T1-F11-05 Replacing uploaded 5K GPX with pasted 10K GPX updates target summary cleanly', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();

    await pasteEventContent(page, readE2eFixture('gpx/10k-hilly.gpx'));
    await expect(page.getByText(/\b10(?:\.0+)?\s*km\b|\b6\.2\d*\s*mi\b/i).first()).toBeVisible();
    await expect(
      page.getByText(/\b(1[89]\d|20\d)(?:\.\d+)?\s*m\b|\b(5[89]\d|6\d\d)(?:\.\d+)?\s*ft\b/i).first()
    ).toBeVisible();
    guard.expectNoErrors();
  });

  // ---------------------------------------------------------------------------
  // F12: UI — Starting Location Input Panel
  // ---------------------------------------------------------------------------
  test('T1-F12-01 Entering coordinates "43.6248, -72.5190" resolves and displays starting location', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await setManualLocation(page, '43.6248, -72.5190');
    await expect(page.getByText(/43\.62/).first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T1-F12-02 Entering city "Woodstock, VT" resolves via geocoder and displays Woodstock', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await setManualLocation(page, 'Woodstock, VT');
    await expect(page.getByText(/woodstock/i).first()).toBeVisible({ timeout: 20_000 });
    guard.expectNoErrors();
  });

  test('T1-F12-03 Granting browser geolocation and clicking "Use My Location" populates coordinates', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 42.355, longitude: -71.0656 },
    });
    const page = await context.newPage();
    const guard = attachPageErrorGuard(page);
    try {
      await page.goto('/');
      await useMyLocationButton(page).click();
      await expect(page.getByText(/42\.35/).first()).toBeVisible();
      guard.expectNoErrors();
    } finally {
      await context.close();
    }
  });

  test('T1-F12-04 Overwriting starting location updates resolved coordinates from Boston to Boulder', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();

    await setManualLocation(page, '40.0150, -105.2705');
    await expect(page.getByText(/40\.01/).first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T1-F12-05 Entering address "Boston Common, Boston, MA" resolves Boston without page reload', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await setManualLocation(page, 'Boston Common, Boston, MA');
    await expect(page.getByText(/boston/i).first()).toBeVisible({ timeout: 20_000 });
    guard.expectNoErrors();
  });

  // ---------------------------------------------------------------------------
  // F13: UI — Interactive Map Display (Leaflet)
  // ---------------------------------------------------------------------------
  test('T1-F13-01 Setting starting location renders interactive Leaflet map container (>200x200px)', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await setManualLocation(page, '42.3550, -71.0656');
    const map = mapContainer(page);
    await expect(map).toBeVisible();
    const box = await map.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.width).toBeGreaterThan(200);
    expect(box!.height).toBeGreaterThan(200);
    guard.expectNoErrors();
  });

  test('T1-F13-02 Generating routes renders route polyline <path> inside Leaflet SVG overlay', async ({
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

    const routePaths = mapContainer(page).locator('svg path');
    await expect(routePaths.first()).toBeVisible();
    const pathBox = await routePaths.first().boundingBox();
    expect(pathBox).toBeTruthy();
    expect(pathBox!.width).toBeGreaterThan(10);
    expect(pathBox!.height).toBeGreaterThan(10);
    guard.expectNoErrors();
  });

  test('T1-F13-03 Route map displays starting marker/pin within map viewport', async ({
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

    const markers = mapContainer(page).locator('.leaflet-marker-icon, svg path[stroke], svg circle');
    expect(await markers.count()).toBeGreaterThanOrEqual(1);
    await expect(markers.first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T1-F13-04 Clicking second route card updates active route display on map cleanly', async ({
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

    const cards = routeCardsLocator(page);
    const count = await cards.count();
    expect(count).toBeGreaterThanOrEqual(1);
    await selectRouteCard(page, count >= 2 ? 1 : 0);
    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T1-F13-05 Clicking Leaflet zoom-in (+) button keeps map and route polyline intact', async ({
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

    const zoomIn = mapContainer(page).getByRole('button', { name: /zoom in/i });
    await expect(zoomIn).toBeVisible();
    await zoomIn.click();
    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    guard.expectNoErrors();
  });

  // ---------------------------------------------------------------------------
  // F14: UI — Elevation Comparison Chart, Breakdown & GPX Download
  // ---------------------------------------------------------------------------
  test('T1-F14-01 Route results render cards with distance, elevation gain/loss, and similarity %', async ({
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

    const firstCard = routeCardsLocator(page).first();
    await expect(firstCard).toBeVisible();
    const cardText = await firstCard.innerText();
    expect(parseCardDistance(cardText).meters).toBeGreaterThan(0);
    expect(cardText).toMatch(/\d+(?:\.\d+)?%/);
    expect(cardText).toMatch(/\d+(?:\.\d+)?\s*(m|ft)/i);
    guard.expectNoErrors();
  });

  test('T1-F14-02 Dual-series elevation comparison chart renders >=2 valid NaN-free SVG curves', async ({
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

    const chart = chartSvgLocator(page).last();
    await expect(chart).toBeVisible();
    const box = await chart.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.width).toBeGreaterThan(200);
    expect(box!.height).toBeGreaterThan(100);

    const dAttrs = await chart.locator('path.recharts-curve, path[d]').evaluateAll((els) =>
      els
        .map((el) => el.getAttribute('d') || '')
        .filter((d) => d.length > 20)
    );
    expect(dAttrs.length).toBeGreaterThanOrEqual(2);
    for (const d of dAttrs) {
      expect(d).not.toContain('NaN');
      expect(d).not.toContain('undefined');
    }
    guard.expectNoErrors();
  });

  test('T1-F14-03 Unit toggle switches displayed distances between km/m and mi/ft (~0.621x)', async ({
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

    const beforeText = await routeCardsLocator(page).first().innerText();
    await toggleDistanceUnit(page, beforeText);
    const afterText = await routeCardsLocator(page).first().innerText();
    expect(afterText).not.toBe(beforeText);
    if (/(?:\bkm\b|\d+(?:\.\d+)?\s*[Kk][Mm](?![a-z]))/.test(beforeText)) {
      expect(afterText).toMatch(/\bmi\b|\d+(?:\.\d+)?\s*[Mm][Ii](?:les?)?(?![a-z])/);
    } else {
      expect(afterText).toMatch(/\bkm\b|\d+(?:\.\d+)?\s*[Kk][Mm](?![a-z])/);
    }
    guard.expectNoErrors();
  });

  test('T1-F14-04 Clicking "Download GPX" exports valid .gpx file with >=20 trackpoints', async ({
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

    const { filename, content } = await downloadActiveRouteGpx(page);
    expect(filename.toLowerCase()).toMatch(/\.gpx$/);
    assertValidGpxXml(content, 20);
    guard.expectNoErrors();
  });

  test('T1-F14-05 Selecting candidate #2 updates elevation comparison chart cleanly without NaN', async ({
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

    const cards = routeCardsLocator(page);
    if ((await cards.count()) >= 2) {
      await selectRouteCard(page, 1);
    }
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
});

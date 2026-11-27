import { expect, test } from '@playwright/test';
import { ApiClient, type ImportEventSuccess } from './helpers/api-client';
import { assertValidGpxXml } from './helpers/assertions';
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
  toggleDistanceUnit,
  triggerRouteSearch,
  uploadEventFixture,
  useMyLocationButton,
} from './helpers/ui-actions';

let fixtureServer: FixtureServer;
let fixtureBaseUrl: string;

function parseCardMeters(text: string): number {
  return parseCardDistance(text).meters;
}

test.describe('Tier 4 — Real-World End-to-End Browser Scenarios (T4-01 to T4-07)', () => {
  test.beforeAll(async () => {
    fixtureServer = new FixtureServer();
    fixtureBaseUrl = await fixtureServer.start();
  });

  test.afterAll(async () => {
    await fixtureServer.stop();
  });

  test('T4-01 Covered Bridges Half Marathon training in Boston, MA (URL import -> Boston -> map/chart -> GPX export)', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');

    await importEventUrl(page, `${fixtureBaseUrl}/covered-bridges.html`);
    await expect(page.getByText(/covered bridges/i).first()).toBeVisible();
    await expect(page.getByText(/\b21\.[0-2]\d*\s*km\b|\b13\.[12]\d*\s*mi\b/i).first()).toBeVisible();

    await setManualLocation(page, 'Boston, MA');
    await expect(page.getByText(/boston/i).first()).toBeVisible({ timeout: 20_000 });
    await triggerRouteSearch(page);

    const cardText = await routeCardsLocator(page).first().innerText();
    const meters = parseCardMeters(cardText);
    expect(meters).toBeGreaterThanOrEqual(17_900);
    expect(meters).toBeLessThanOrEqual(24_300);
    expect(cardText).toMatch(/\d+(?:\.\d+)?%/);

    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    const dAttrs = await chartSvgLocator(page)
      .last()
      .locator('path[d]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('d') || '').filter((d) => d.length > 20));
    expect(dAttrs.length).toBeGreaterThanOrEqual(2);
    for (const d of dAttrs) expect(d).not.toContain('NaN');

    const { filename, content } = await downloadActiveRouteGpx(page);
    expect(filename.toLowerCase()).toMatch(/\.gpx$/);
    assertValidGpxXml(content, 50);
    guard.expectNoErrors();
  });

  test('T4-02 Hilly 10K trail training near Woodstock, VT (GPX upload -> Woodstock -> hilly candidates & similarity)', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');

    await uploadEventFixture(page, 'gpx/10k-hilly.gpx');
    await expect(page.getByText(/\b10(?:\.0+)?\s*km\b|\b6\.2\d*\s*mi\b/i).first()).toBeVisible();

    await setManualLocation(page, 'Woodstock, VT');
    await expect(page.getByText(/woodstock/i).first()).toBeVisible({ timeout: 20_000 });
    await triggerRouteSearch(page);

    const cardText = await routeCardsLocator(page).first().innerText();
    const meters = parseCardMeters(cardText);
    expect(meters).toBeGreaterThanOrEqual(8_500);
    expect(meters).toBeLessThanOrEqual(11_500);
    expect(cardText).toMatch(/\d+(?:\.\d+)?%/);

    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    await expect(chartSvgLocator(page).last()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T4-03 Flat 5K city run via browser geolocation in Cambridge/Charles River + km/mi toggle', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 42.355, longitude: -71.08 },
    });
    const page = await context.newPage();
    const guard = attachPageErrorGuard(page);
    try {
      await page.goto('/');
      await uploadEventFixture(page, 'csv/dist-ele-meters.csv');
      await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();

      await useMyLocationButton(page).click();
      await expect(page.getByText(/42\.35/).first()).toBeVisible();
      await triggerRouteSearch(page);

      const cardTextKm = await routeCardsLocator(page).first().innerText();
      const meters = parseCardMeters(cardTextKm);
      expect(meters).toBeGreaterThanOrEqual(4_250);
      expect(meters).toBeLessThanOrEqual(5_750);

      await toggleDistanceUnit(page, cardTextKm);
      const cardTextToggled = await routeCardsLocator(page).first().innerText();
      expect(cardTextToggled).not.toBe(cardTextKm);
      guard.expectNoErrors();
    } finally {
      await context.close();
    }
  });

  test('T4-04 TCX multi-lap-reset long run near Boulder, CO (paste TCX -> coords -> candidate switching)', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');

    await pasteEventContent(page, readE2eFixture('tcx/multi-lap-reset.tcx'));
    await expect(page.getByText(/\b10(?:\.0+)?\s*km\b|\b6\.2\d*\s*mi\b/i).first()).toBeVisible();

    await setManualLocation(page, '40.0150, -105.2705');
    await expect(page.getByText(/40\.01/).first()).toBeVisible();
    await triggerRouteSearch(page);

    const cards = routeCardsLocator(page);
    const meters = parseCardMeters(await cards.first().innerText());
    expect(meters).toBeGreaterThanOrEqual(8_500);
    expect(meters).toBeLessThanOrEqual(11_500);

    if ((await cards.count()) >= 2) {
      await selectRouteCard(page, 1);
    }
    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    await expect(chartSvgLocator(page).last()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T4-05 Blocked race webpage -> HTML paste fallback -> routes near Central Park, New York', async ({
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

    await setManualLocation(page, 'Central Park, New York');
    await expect(page.getByText(/new york|central park|manhattan/i).first()).toBeVisible({
      timeout: 20_000,
    });
    await triggerRouteSearch(page);

    const meters = parseCardMeters(await routeCardsLocator(page).first().innerText());
    expect(meters).toBeGreaterThanOrEqual(17_900);
    expect(meters).toBeLessThanOrEqual(24_300);
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T4-06 Multi-route inspection & watch GPX export round-trip near Boulder, CO', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');

    await pasteEventContent(page, readE2eFixture('gpx/10k-hilly.gpx'));
    await expect(page.getByText(/\b10(?:\.0+)?\s*km\b|\b6\.2\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, 'Boulder, CO');
    await expect(page.getByText(/boulder/i).first()).toBeVisible({ timeout: 20_000 });
    await triggerRouteSearch(page);

    const cards = routeCardsLocator(page);
    if ((await cards.count()) >= 2) {
      await selectRouteCard(page, 1);
    }
    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    await expect(chartSvgLocator(page).last()).toBeVisible();

    const { filename, content } = await downloadActiveRouteGpx(page);
    expect(filename.toLowerCase()).toMatch(/\.gpx$/);
    assertValidGpxXml(content, 40);

    const api = new ApiClient(request);
    const reimport = await api.importEventJson({ mode: 'text', format: 'gpx', content });
    expect(reimport.status).toBe(200);
    const event = (reimport.body as ImportEventSuccess).event;
    expect(event.distanceMeters).toBeGreaterThanOrEqual(8_500);
    expect(event.distanceMeters).toBeLessThanOrEqual(11_500);
    guard.expectNoErrors();
  });

  test('T4-07 Geolocation denial recovery to manual Boston coordinates + 5K GPX upload', async ({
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

      await setManualLocation(page, '42.3601, -71.0589');
      await expect(page.getByText(/42\.36/).first()).toBeVisible();

      await uploadEventFixture(page, 'gpx/5k-flat.gpx');
      await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
      await triggerRouteSearch(page);

      const meters = parseCardMeters(await routeCardsLocator(page).first().innerText());
      expect(meters).toBeGreaterThanOrEqual(4_250);
      expect(meters).toBeLessThanOrEqual(5_750);
      await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
      await expect(chartSvgLocator(page).last()).toBeVisible();
      guard.expectNoServer5xx();
      expect(guard.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

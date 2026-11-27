import { expect, test } from '@playwright/test';
import { FixtureServer } from './helpers/fixture-server';
import { readE2eFixture } from './helpers/paths';
import {
  attachPageErrorGuard,
  chartSvgLocator,
  eventUrlInput,
  findMatchingRoutesButton,
  importEventButton,
  importEventUrl,
  mapContainer,
  parseCardDistance,
  parseEventDataButton,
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
  useMyLocationButton,
} from './helpers/ui-actions';

let fixtureServer: FixtureServer;
let fixtureBaseUrl: string;

test.describe('Tier 2 — UI Boundary, Corner-Case & Error Handling Tests (F1, F11–F14)', () => {
  test.beforeAll(async () => {
    fixtureServer = new FixtureServer();
    fixtureBaseUrl = await fixtureServer.start();
  });

  test.afterAll(async () => {
    await fixtureServer.stop();
  });

  // ---------------------------------------------------------------------------
  // F1: App Shell Readiness Boundary
  // ---------------------------------------------------------------------------
  test('T2-F01-05 Clicking or checking "Find Matching Routes" before event/location shows validation or disabled state', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    const btn = findMatchingRoutesButton(page);
    await expect(btn).toBeVisible();
    if (await btn.isDisabled()) {
      await expect(btn).toBeDisabled();
    } else {
      await btn.click();
      await expect(
        page.locator('[role="alert"], [aria-live]').or(
          page.getByText(/\b(error|failed|unable|invalid|required|missing|could not|cannot|empty)\b/i)
        ).first()
      ).toBeVisible();
    }
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // F11: UI Event Input Boundaries
  // ---------------------------------------------------------------------------
  test('T2-F11-01 Submitting empty "Paste Data" shows accessible validation error without pageerror', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await selectEventTab(page, 'Paste Data');
    await parseEventDataButton(page).click();
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/\b(error|failed|unable|invalid|required|missing|could not|cannot|empty)\b/i)
      ).first()
    ).toBeVisible();
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T2-F11-02 Submitting invalid or empty "Event webpage URL" shows accessible error', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await selectEventTab(page, 'Event URL');
    await eventUrlInput(page).fill('not-a-valid-url');
    await importEventButton(page).click();
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/\b(error|failed|unable|invalid|required|missing|could not|cannot|empty)\b/i)
      ).first()
    ).toBeVisible();
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T2-F11-03 Uploading malformed GPX shows error banner and leaves UI interactive for valid upload', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/malformed.gpx');
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/\b(error|failed|unable|invalid|malformed|could not|cannot|unrecognized)\b/i)
      ).first()
    ).toBeVisible();

    // Recovery: valid upload succeeds cleanly
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T2-F11-04 Importing blocked 403 URL displays fallback hint and allows switching to Paste Data recovery', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await importEventUrl(page, `${fixtureBaseUrl}/status/403`);
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/\b(error|failed|unable|blocked|403|forbidden|could not|cannot)\b/i)
      ).first()
    ).toBeVisible();

    await pasteEventContent(page, readE2eFixture('gpx/5k-flat.gpx'));
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T2-F11-05 Pasting plain unparseable prose "Hello world not a route" displays accessible error', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await pasteEventContent(page, 'Hello world not a route or race page');
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/error|invalid|could not|unable|unrecognized|failed/i)
      ).first()
    ).toBeVisible();
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // F12: UI Location Input Boundaries
  // ---------------------------------------------------------------------------
  test('T2-F12-01 Denying browser geolocation shows helpful error prompting manual location entry', async ({
    browser,
  }) => {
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
      guard.expectNoServer5xx();
      expect(guard.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('T2-F12-02 Clicking "Set Location" with empty input displays validation error without 500', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await startingLocationInput(page).fill('');
    await setLocationButton(page).click();
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/\b(error|failed|unable|invalid|required|missing|empty|could not|cannot)\b/i)
      ).first()
    ).toBeVisible();
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T2-F12-03 Entering unresolvable place "zzzqxjkv_nonexistent_99999" shows not-found error and stays editable', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await setManualLocation(page, 'zzzqxjkv_nonexistent_99999');
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/not found|no results|could not|unable|unknown/i)
      ).first()
    ).toBeVisible({ timeout: 20_000 });
    await expect(startingLocationInput(page)).toBeEditable();
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T2-F12-04 Entering out-of-range coordinates "99.0, -250.0" displays location error', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await setManualLocation(page, '99.0, -250.0');
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/invalid|not found|range|could not|unable|error/i)
      ).first()
    ).toBeVisible({ timeout: 20_000 });
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T2-F12-05 Geolocation POSITION_UNAVAILABLE callback triggers graceful error banner', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'geolocation', {
        configurable: true,
        value: {
          getCurrentPosition: (_success: unknown, error: (err: { code: number; message: string }) => void) => {
            error({ code: 2, message: 'Position unavailable' });
          },
        },
      });
    });
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await useMyLocationButton(page).click();
    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/\b(error|failed|unable|unavailable|denied|could not|cannot)\b/i)
      ).first()
    ).toBeVisible();
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // F13: UI Interactive Map Boundaries
  // ---------------------------------------------------------------------------
  test('T2-F13-01 Initial SSR + hydration has zero "window is not defined" or Leaflet SSR errors', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/', { waitUntil: 'networkidle' });
    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toMatch(/window is not defined/i);
    guard.expectNoErrors();
  });

  test('T2-F13-02 Hovering across elevation chart SVG keeps Leaflet map polyline intact without errors', async ({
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
    const box = await chart.boundingBox();
    expect(box).toBeTruthy();
    await page.mouse.move(box!.x + box!.width * 0.25, box!.y + box!.height * 0.5);
    await page.mouse.move(box!.x + box!.width * 0.75, box!.y + box!.height * 0.5);

    const pathBox = await mapContainer(page).locator('svg path').first().boundingBox();
    expect(pathBox).toBeTruthy();
    expect(pathBox!.width).toBeGreaterThan(10);
    guard.expectNoErrors();
  });

  test('T2-F13-03 Re-generating routes after changing location from Boston to Woodstock updates map cleanly', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();
    await triggerRouteSearch(page);

    await setManualLocation(page, '43.6248, -72.5190');
    await expect(page.getByText(/43\.62/).first()).toBeVisible();
    await triggerRouteSearch(page);
    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T2-F13-04 Mobile viewport (390x844) keeps map container within viewport width with visible polyline', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();
    await triggerRouteSearch(page);

    const mapBox = await mapContainer(page).boundingBox();
    expect(mapBox).toBeTruthy();
    expect(mapBox!.width).toBeLessThanOrEqual(392);
    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('T2-F13-05 Rapidly switching candidate selection (#1 -> #2 -> #1) keeps map state error-free', async ({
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
      await selectRouteCard(page, 0);
      await selectRouteCard(page, 1);
    } else {
      await selectRouteCard(page, 0);
    }
    await expect(mapContainer(page).locator('svg path').first()).toBeVisible();
    guard.expectNoErrors();
  });

  // ---------------------------------------------------------------------------
  // F14: UI Chart, Results & Export Boundaries
  // ---------------------------------------------------------------------------
  test('T2-F14-01 Extreme mismatch (hilly 10K in flat Miami Beach) renders finite similarity % cleanly', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/10k-hilly.gpx');
    await expect(page.getByText(/\b10(?:\.0+)?\s*km\b|\b6\.2\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '25.7907, -80.1300');
    await expect(page.getByText(/25\.79/).first()).toBeVisible();
    await triggerRouteSearch(page);

    const cardText = await routeCardsLocator(page).first().innerText();
    expect(cardText).toMatch(/\d+(?:\.\d+)?%/);
    expect(cardText).not.toContain('NaN');
    guard.expectNoErrors();
  });

  test('T2-F14-02 Unroutable ocean coordinates (0.0, 0.0) display accessible error banner and recover', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '0.0, 0.0');
    await expect(page.getByText(/0(?:\.0+)?\s*,\s*0(?:\.0+)?/).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(findMatchingRoutesButton(page)).toBeEnabled();
    await findMatchingRoutesButton(page).click();

    await expect(
      page.locator('[role="alert"], [aria-live]').or(
        page.getByText(/no route|unable|unroutable|failed|error|ocean|could not/i)
      ).first()
    ).toBeVisible({ timeout: 45_000 });
    await expect(startingLocationInput(page)).toBeEditable();
    guard.expectNoServer5xx();
    expect(guard.pageErrors).toEqual([]);
  });

  test('T2-F14-03 Toggling km -> mi -> km twice restores initial km distance without rounding drift', async ({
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

    const initialText = await routeCardsLocator(page).first().innerText();
    const initialDist = parseCardDistance(initialText);

    await toggleDistanceUnit(page, initialText);
    const midText = await routeCardsLocator(page).first().innerText();
    await toggleDistanceUnit(page, midText);
    const finalDist = parseCardDistance(await routeCardsLocator(page).first().innerText());
    expect(finalDist.unit).toBe(initialDist.unit);
    expect(Math.abs(finalDist.value - initialDist.value)).toBeLessThanOrEqual(0.15);
    guard.expectNoErrors();
  });

  test('T2-F14-04 Zero-variance flat CSV renders dual-series chart SVG with zero NaN in path attributes', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'csv/flat-zero-var.csv');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();
    await triggerRouteSearch(page);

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

  test('T2-F14-05 Clicking "Find Matching Routes" shows immediate loading or disabled state while in flight', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    await page.goto('/');
    await uploadEventFixture(page, 'gpx/5k-flat.gpx');
    await expect(page.getByText(/\b5(?:\.0+)?\s*km\b|\b3\.1\d*\s*mi\b/i).first()).toBeVisible();
    await setManualLocation(page, '42.3550, -71.0656');
    await expect(page.getByText(/42\.35/).first()).toBeVisible();

    const btn = findMatchingRoutesButton(page);
    const busyBtn = page
      .getByRole('button', { name: /finding|generating|loading|searching/i })
      .first();
    const loadingIndicator = page
      .getByText(/generating|searching|loading|finding routes/i)
      .or(page.locator('[aria-busy="true"], [role="progressbar"]'))
      .first();

    const responsePromise = page.waitForResponse(
      (res) => res.url().includes('/api/generate-routes') && res.request().method() === 'POST',
      { timeout: 65_000 }
    );

    await btn.click();

    await expect
      .poll(
        async () => {
          if (await loadingIndicator.isVisible().catch(() => false)) return true;
          if (await busyBtn.isVisible().catch(() => false)) return true;
          if ((await btn.count()) > 0) {
            if (await btn.isDisabled({ timeout: 150 }).catch(() => false)) return true;
            const btnBusyText = /generating|searching|loading|finding/i.test(
              await btn.innerText({ timeout: 150 }).catch(() => '')
            );
            if (btnBusyText) return true;
          }
          return false;
        },
        { timeout: 5_000, intervals: [50, 100, 200] }
      )
      .toBe(true);

    const res = await responsePromise;
    expect(res.status()).toBe(200);
    await expect(routeCardsLocator(page).first()).toBeVisible({ timeout: 15_000 });
    guard.expectNoErrors();
  });
});

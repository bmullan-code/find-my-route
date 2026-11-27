import { expect, type Download, type Locator, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import { resolveE2ePath } from './paths';

export interface PageErrorGuard {
  pageErrors: Error[];
  consoleErrors: string[];
  failedServerResponses: Array<{ url: string; status: number }>;
  expectNoErrors: (opts?: { allowConsoleHttpErrors?: boolean }) => void;
  expectNoServer5xx: () => void;
  clear: () => void;
}

export function attachPageErrorGuard(page: Page): PageErrorGuard {
  const pageErrors: Error[] = [];
  const consoleErrors: string[] = [];
  const failedServerResponses: Array<{ url: string; status: number }> = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err);
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  page.on('response', (res) => {
    if (res.status() >= 500) {
      failedServerResponses.push({ url: res.url(), status: res.status() });
    }
  });

  return {
    pageErrors,
    consoleErrors,
    failedServerResponses,
    expectNoErrors(opts) {
      expect(pageErrors, `Uncaught pageerrors: ${pageErrors.map((e) => e.message).join('; ')}`).toEqual([]);
      const filteredConsole = opts?.allowConsoleHttpErrors
        ? consoleErrors.filter((text) => !/Failed to load resource: the server responded with a status of 4\d\d/i.test(text))
        : consoleErrors;
      expect(filteredConsole, `Console errors: ${filteredConsole.join('; ')}`).toEqual([]);
    },
    expectNoServer5xx() {
      expect(
        failedServerResponses,
        `Unexpected HTTP 5xx responses: ${JSON.stringify(failedServerResponses)}`
      ).toEqual([]);
    },
    clear() {
      pageErrors.length = 0;
      consoleErrors.length = 0;
      failedServerResponses.length = 0;
    },
  };
}

export function modeTab(page: Page, label: 'Upload File' | 'Paste Data' | 'Event URL'): Locator {
  return page.getByRole('tab', { name: label }).or(page.getByRole('button', { name: label }));
}

export function uploadFileInput(page: Page): Locator {
  return page.getByLabel('Upload route file');
}

export function pasteDataTextarea(page: Page): Locator {
  return page.getByLabel('Paste GPX, TCX, CSV, or HTML');
}

export function parseEventDataButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Parse Event Data' });
}

export function eventUrlInput(page: Page): Locator {
  return page.getByLabel('Event webpage URL');
}

export function importEventButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Import Event' });
}

export function useMyLocationButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Use My Location' });
}

export function startingLocationInput(page: Page): Locator {
  return page.getByLabel('Starting location');
}

export function setLocationButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Set Location' });
}

export function findMatchingRoutesButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Find Matching Routes' });
}

export function downloadGpxButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Download GPX' });
}

const CARD_DISTANCE_REGEX = /(\d+(?:\.\d+)?)\s*([Kk][Mm]|[Mm][Ii](?:les?)?)(?![a-z])/;
const UNIT_TOGGLE_EXCLUDE_PATTERN = /\d+(?:\.\d+)?\s*(?:[Kk][Mm]|[Mm][Ii](?:les?)?)(?![a-z])|%/;

export interface ParsedCardDistance {
  value: number;
  unit: 'km' | 'mi';
  meters: number;
}

export function parseCardDistance(text: string): ParsedCardDistance {
  const m = text.match(CARD_DISTANCE_REGEX);
  if (!m) {
    throw new Error(`Expected distance in card text: ${text}`);
  }
  const value = Number(m[1]);
  const unit: 'km' | 'mi' = m[2].toLowerCase().startsWith('mi') ? 'mi' : 'km';
  const meters = unit === 'mi' ? value * 1609.344 : value * 1000;
  return { value, unit, meters };
}

export function unitToggleControl(page: Page): Locator {
  return page
    .getByRole('button', { name: /\b(km|mi|miles|kilometers)\b/i })
    .or(page.getByRole('switch', { name: /unit|km|mi/i }))
    .or(page.getByRole('radio', { name: /\b(km|mi|miles|kilometers)\b/i }))
    .filter({ hasNotText: UNIT_TOGGLE_EXCLUDE_PATTERN });
}

export async function toggleDistanceUnit(page: Page, currentDisplayedText: string): Promise<void> {
  const hasKm =
    /\d+(?:\.\d+)?\s*[Kk][Mm](?![a-z])/.test(currentDisplayedText) ||
    /\bkm\b/i.test(currentDisplayedText);
  const hasMi =
    /\d+(?:\.\d+)?\s*[Mm][Ii](?:les?)?(?![a-z])/.test(currentDisplayedText) ||
    /\bmi(les)?\b/i.test(currentDisplayedText);
  const showingKm = hasKm && !hasMi;
  const targetPattern = showingKm ? /\bmi(les)?\b/i : /\bkm\b|kilometers/i;
  const otherPattern = showingKm ? /\bkm\b|kilometers/i : /\bmi(les)?\b/i;

  const allControls = unitToggleControl(page);
  await expect(allControls.first()).toBeVisible();

  const targetControls = page
    .getByRole('button', { name: targetPattern })
    .or(page.getByRole('switch', { name: targetPattern }))
    .or(page.getByRole('radio', { name: targetPattern }))
    .filter({ hasNotText: UNIT_TOGGLE_EXCLUDE_PATTERN });

  const exclusiveTarget = targetControls.filter({ hasNotText: otherPattern });
  if ((await exclusiveTarget.count()) > 0) {
    await exclusiveTarget.first().click();
    return;
  }

  if ((await targetControls.count()) > 0) {
    await targetControls.first().click();
    return;
  }

  await allControls.first().click();
}

export function mapContainer(page: Page): Locator {
  return page.locator('.leaflet-container');
}

export function routeCardsLocator(page: Page): Locator {
  // Prefer card containers and exclude outer wrappers that contain another
  // matching card container (e.g. <article><ul><li>Card 1</li><li>Card 2</li></ul></article>)
  // without letting inner <button>/[role="button"] elements cancel their own parent container.
  const distPattern = /\d+(?:\.\d+)?\s*(?:[Kk][Mm]|[Mm][Ii](?:les?)?)(?![a-z])/;
  const pctPattern = /\d+(?:\.\d+)?%/;

  const cardSelector = [
    'article',
    '[role="listitem"]',
    'li',
    'button:not(article button):not([role="listitem"] button):not(li button)',
    '[role="button"]:not(article [role="button"]):not([role="listitem"] [role="button"]):not(li [role="button"])',
  ].join(', ');

  const matchingCards = page
    .locator(cardSelector)
    .filter({ hasText: distPattern })
    .filter({ hasText: pctPattern });

  const nestedContainers = page
    .locator('article, [role="listitem"], li')
    .filter({ hasText: distPattern })
    .filter({ hasText: pctPattern });

  return matchingCards.filter({ hasNot: nestedContainers });
}

export async function selectRouteCard(page: Page, index: number): Promise<void> {
  const card = routeCardsLocator(page).nth(index);
  await expect(card).toBeVisible();
  const innerSelectBtn = card
    .locator('button, [role="button"]')
    .filter({ hasNotText: /download/i });
  if ((await innerSelectBtn.count()) > 0) {
    await innerSelectBtn.first().click();
  } else {
    await card.click();
  }
}

export function chartSvgLocator(page: Page): Locator {
  // Recharts renders <svg class="recharts-surface"> inside the elevation comparison section
  return page
    .locator('svg.recharts-surface, [aria-label*="elevation" i] svg, section:has-text("Elevation") svg')
    .filter({ has: page.locator('path') });
}

export async function selectEventTab(
  page: Page,
  label: 'Upload File' | 'Paste Data' | 'Event URL'
): Promise<void> {
  await modeTab(page, label).first().click();
}

export async function uploadEventFixture(page: Page, relativeFixturePath: string): Promise<void> {
  await selectEventTab(page, 'Upload File');
  await uploadFileInput(page).setInputFiles(resolveE2ePath('fixtures', relativeFixturePath));
}

export async function pasteEventContent(page: Page, content: string): Promise<void> {
  await selectEventTab(page, 'Paste Data');
  await pasteDataTextarea(page).fill(content);
  await parseEventDataButton(page).click();
}

export async function importEventUrl(page: Page, url: string): Promise<void> {
  await selectEventTab(page, 'Event URL');
  await eventUrlInput(page).fill(url);
  await importEventButton(page).click();
}

export async function setManualLocation(page: Page, query: string): Promise<void> {
  await startingLocationInput(page).fill(query);
  await setLocationButton(page).click();
}

export async function triggerRouteSearch(page: Page): Promise<void> {
  const responsePromise = page.waitForResponse(
    (res) => res.url().includes('/api/generate-routes') && res.request().method() === 'POST',
    { timeout: 65_000 }
  );
  await findMatchingRoutesButton(page).click();
  const res = await responsePromise;
  expect(res.status()).toBe(200);
  await expect(routeCardsLocator(page).first()).toBeVisible({ timeout: 15_000 });
}

export async function downloadActiveRouteGpx(
  page: Page
): Promise<{ download: Download; filename: string; content: string }> {
  const downloadPromise = page.waitForEvent('download', { timeout: 20_000 });
  await downloadGpxButton(page).first().click();
  const download = await downloadPromise;
  const filename = download.suggestedFilename();
  const filePath = await download.path();
  expect(filePath, 'Playwright download path should exist').toBeTruthy();
  const content = fs.readFileSync(filePath!, 'utf8');
  return { download, filename, content };
}

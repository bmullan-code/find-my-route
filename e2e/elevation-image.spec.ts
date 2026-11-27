import { expect, test } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  attachPageErrorGuard,
  chartSvgLocator,
  modeTab,
  routeCardsLocator,
  selectEventTab,
  setManualLocation,
  triggerRouteSearch,
} from './helpers/ui-actions';

const EXAMPLE_CHART_PATH = path.resolve(
  process.cwd(),
  'examples/vermont-10-miler-elevation-profile.png'
);

function buildMockVermontEvent() {
  const distanceMeters = 9.9 * 1609.344;
  const mileElevationsFt = [725, 960, 1155, 1310, 1320, 1285, 1035, 800, 755, 725, 700];
  const profile = Array.from({ length: 100 }, (_, i) => {
    const normDist = i / 99;
    const distMeters = normDist * distanceMeters;
    const scaledIdx = normDist * (mileElevationsFt.length - 1);
    const lo = Math.floor(scaledIdx);
    const hi = Math.min(mileElevationsFt.length - 1, lo + 1);
    const t = scaledIdx - lo;
    const eleFt =
      mileElevationsFt[lo] + t * (mileElevationsFt[hi] - mileElevationsFt[lo]);
    return {
      distMeters,
      normDist,
      eleMeters: eleFt * 0.3048,
    };
  });

  return {
    id: 'mock-vermont-image-event',
    name: 'Vermont 10 Miler',
    sourceType: 'image',
    isEstimated: true,
    distanceMeters,
    elevationGainMeters: 272.5,
    elevationLossMeters: 280.1,
    netElevationMeters: -7.6,
    minElevationMeters: 700 * 0.3048,
    maxElevationMeters: 1320 * 0.3048,
    profile,
    warnings: [
      'Imputed approximate elevation profile from chart image (1-mile interval sampling with between-mile estimation).',
    ],
  };
}

test.describe('Elevation Profile Image Upload & Web Page Paste', () => {
  test('Switching to Elevation Image tab shows upload, paste zone, and clipboard button', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    await page.goto('/');

    const imageTab = page.getByRole('tab', { name: 'Elevation Image' });
    await expect(imageTab).toBeVisible();
    await imageTab.click();

    await expect(page.getByLabel('Upload elevation chart image')).toBeAttached();
    await expect(page.locator('#image-paste-zone')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Paste from Clipboard' })).toBeVisible();
    guard.expectNoErrors();
  });

  test('Uploading elevation chart image against mocked Gemini populates preview and generates matching routes', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = attachPageErrorGuard(page);
    const mockEvent = buildMockVermontEvent();
    let capturedMultipartText = '';

    await page.route('**/api/import-event', async (route) => {
      const req = route.request();
      const postBuf = req.postDataBuffer();
      capturedMultipartText = postBuf ? postBuf.toString('latin1') : '';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ event: mockEvent }),
      });
    });

    await page.goto('/');
    await page.getByRole('tab', { name: 'Elevation Image' }).click();
    await page.getByLabel('Event name (optional)').fill('Vermont 10 Miler');
    await page.getByLabel('Upload elevation chart image').setInputFiles(EXAMPLE_CHART_PATH);

    await expect(page.getByText('Vermont 10 Miler').first()).toBeVisible();
    await expect(page.getByText('Estimated Profile')).toBeVisible();
    await expect(page.getByText(/\b15\.9\d*\s*km\b|\b9\.9\d*\s*mi\b/i).first()).toBeVisible();
    const chartBox = await chartSvgLocator(page).first().boundingBox();
    expect(chartBox).toBeTruthy();
    expect(chartBox!.width).toBeGreaterThan(100);

    expect(capturedMultipartText).toContain('name="mode"');
    expect(capturedMultipartText).toContain('image');
    expect(capturedMultipartText).toContain('vermont-10-miler-elevation-profile.png');

    // Use the imputed image profile in the existing route-matching workflow
    await setManualLocation(page, '43.6248, -72.5190');
    await expect(page.getByText(/43\.62/).first()).toBeVisible();
    await triggerRouteSearch(page);
    await expect(routeCardsLocator(page).first()).toBeVisible();
    guard.expectNoErrors();
  });

  test('Pasting elevation chart image anywhere on web page switches tab, calls API, and renders event profile', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    const mockEvent = buildMockVermontEvent();
    const pngBase64 = fs.readFileSync(EXAMPLE_CHART_PATH).toString('base64');
    let apiCalls = 0;

    await page.route('**/api/import-event', async (route) => {
      apiCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ event: mockEvent }),
      });
    });

    await page.goto('/');
    // Start on Upload File tab to verify global page paste automatically activates Elevation Image flow
    await selectEventTab(page, 'Upload File');
    await expect(modeTab(page, 'Upload File').first()).toHaveAttribute('aria-selected', 'true');

    await page.evaluate((b64) => {
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const file = new File([bytes], 'pasted-vermont.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      document.dispatchEvent(pasteEvent);
    }, pngBase64);

    await expect(page.getByRole('tab', { name: 'Elevation Image' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(page.getByText('Vermont 10 Miler').first()).toBeVisible();
    await expect(page.getByText('Estimated Profile')).toBeVisible();
    expect(apiCalls).toBe(1);
    guard.expectNoErrors();
  });

  test('Pasting image into dedicated paste zone imports profile cleanly', async ({ page }) => {
    const guard = attachPageErrorGuard(page);
    const mockEvent = buildMockVermontEvent();
    const pngBase64 = fs.readFileSync(EXAMPLE_CHART_PATH).toString('base64');

    await page.route('**/api/import-event', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ event: mockEvent }),
      });
    });

    await page.goto('/');
    await page.getByRole('tab', { name: 'Elevation Image' }).click();

    await page.evaluate((b64) => {
      const zone = document.getElementById('image-paste-zone');
      if (!zone) throw new Error('Missing #image-paste-zone');
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const file = new File([bytes], 'zone-chart.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      zone.dispatchEvent(pasteEvent);
    }, pngBase64);

    await expect(page.getByText('Vermont 10 Miler').first()).toBeVisible();
    await expect(page.getByText('Estimated Profile')).toBeVisible();
    guard.expectNoErrors();
  });

  test('Rejects non-image, empty, and server-error image inputs cleanly without crashing', async ({
    page,
    request,
  }) => {
    const guard = attachPageErrorGuard(page);
    const eventAlert = page.locator('[role="alert"]:not(#__next-route-announcer__)');
    await page.goto('/');
    await page.getByRole('tab', { name: 'Elevation Image' }).click();

    // 1. Client-side rejection of non-image file
    await page.getByLabel('Upload elevation chart image').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not an image file', 'utf8'),
    });
    await expect(eventAlert).toContainText(/unsupported file type/i);

    // 2. Client-side rejection of empty 0-byte image file
    await page.getByLabel('Upload elevation chart image').setInputFiles({
      name: 'empty.png',
      mimeType: 'image/png',
      buffer: Buffer.alloc(0),
    });
    await expect(eventAlert).toContainText(/empty/i);

    // 3. Pasting text (no image) into dedicated paste zone shows helpful alert
    await page.evaluate(() => {
      const zone = document.getElementById('image-paste-zone');
      if (!zone) throw new Error('Missing #image-paste-zone');
      const dt = new DataTransfer();
      dt.setData('text/plain', 'just plain text');
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      zone.dispatchEvent(pasteEvent);
    });
    await expect(eventAlert).toContainText(/does not contain an image/i);

    // No 5xx or page errors during client-side validation checks
    guard.expectNoServer5xx();

    // 4. Mocked server error (503 CREDENTIALS_UNAVAILABLE) renders cleanly and stays recoverable
    await page.route('**/api/import-event', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'CREDENTIALS_UNAVAILABLE',
            message: 'Server-side Vertex AI credentials are unavailable.',
            fallbackHint: 'Upload a GPX, TCX, or CSV file instead.',
          },
        }),
      });
    });
    await page.getByLabel('Upload elevation chart image').setInputFiles(EXAMPLE_CHART_PATH);
    await expect(eventAlert).toContainText(/credentials are unavailable/i);
    await expect(eventAlert).toContainText(/Upload a GPX/i);

    // 5. Real API validation against running Next.js server (no mock)
    const badApiRes = await request.post('/api/import-event', {
      multipart: {
        mode: 'image',
        file: {
          name: 'disguised.png',
          mimeType: 'image/png',
          buffer: Buffer.from('not real png bytes', 'utf8'),
        },
      },
    });
    expect(badApiRes.status()).toBe(400);
    const badApiJson = await badApiRes.json();
    expect(badApiJson.error.code).toBe('UNSUPPORTED_FORMAT');

    const emptyApiRes = await request.post('/api/import-event', {
      multipart: {
        mode: 'image',
        file: {
          name: 'empty.png',
          mimeType: 'image/png',
          buffer: Buffer.alloc(0),
        },
      },
    });
    expect(emptyApiRes.status()).toBe(400);
    const emptyApiJson = await emptyApiRes.json();
    expect(emptyApiJson.error.code).toBe('EMPTY_INPUT');

    // 6. Client-side & API oversized (>10MB) image rejection
    const oversizedBuf = Buffer.alloc(10 * 1024 * 1024 + 1);
    oversizedBuf[0] = 0x89;
    oversizedBuf[1] = 0x50;
    oversizedBuf[2] = 0x4e;
    oversizedBuf[3] = 0x47;
    await page.getByLabel('Upload elevation chart image').setInputFiles({
      name: 'huge.png',
      mimeType: 'image/png',
      buffer: oversizedBuf,
    });
    await expect(eventAlert).toContainText(/10 MB size limit/i);

    const oversizedApiRes = await request.post('/api/import-event', {
      multipart: {
        mode: 'image',
        file: {
          name: 'huge.png',
          mimeType: 'image/png',
          buffer: oversizedBuf,
        },
      },
    });
    expect(oversizedApiRes.status()).toBe(413);
    expect((await oversizedApiRes.json()).error.code).toBe('FILE_TOO_LARGE');

    // 7. JSON mode: "image" with malformed base64 and non-image base64 rejected cleanly
    const badBase64Res = await request.post('/api/import-event', {
      data: { mode: 'image', content: 'not!valid!base64' },
      headers: { 'Content-Type': 'application/json' },
    });
    expect(badBase64Res.status()).toBe(400);
    expect((await badBase64Res.json()).error.code).toBe('INVALID_INPUT');

    const nonImgJsonRes = await request.post('/api/import-event', {
      data: {
        mode: 'image',
        content: `data:image/png;charset=utf-8;base64,${Buffer.from('not-a-png').toString('base64')}`,
      },
      headers: { 'Content-Type': 'application/json' },
    });
    expect(nonImgJsonRes.status()).toBe(400);
    expect((await nonImgJsonRes.json()).error.code).toBe('UNSUPPORTED_FORMAT');

    expect(guard.pageErrors).toEqual([]);
  });

  test('Paste from Clipboard button reads clipboard image, handles empty clipboard, and Clear resets preview', async ({
    page,
  }) => {
    const guard = attachPageErrorGuard(page);
    const mockEvent = buildMockVermontEvent();
    const pngBase64 = fs.readFileSync(EXAMPLE_CHART_PATH).toString('base64');
    let capturedMultipartText = '';

    await page.addInitScript((b64) => {
      (window as unknown as { __clipboardMode: string }).__clipboardMode = 'png';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          read: async () => {
            const mode = (window as unknown as { __clipboardMode: string }).__clipboardMode;
            if (mode === 'empty') {
              return [
                {
                  types: ['text/plain'],
                  getType: async () => new Blob(['hello'], { type: 'text/plain' }),
                },
              ];
            }
            const binary = atob(b64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
              bytes[i] = binary.charCodeAt(i);
            }
            const blob = new Blob([bytes], { type: 'image/png' });
            return [
              {
                types: ['image/png; charset=binary'],
                getType: async () => blob,
              },
            ];
          },
        },
      });
    }, pngBase64);

    await page.route('**/api/import-event', async (route) => {
      const postBuf = route.request().postDataBuffer();
      capturedMultipartText = postBuf ? postBuf.toString('latin1') : '';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ event: mockEvent }),
      });
    });

    await page.goto('/');
    await page.getByRole('tab', { name: 'Elevation Image' }).click();

    // Empty clipboard shows clean alert
    await page.evaluate(() => {
      (window as unknown as { __clipboardMode: string }).__clipboardMode = 'empty';
    });
    await page.getByRole('button', { name: 'Paste from Clipboard' }).click();
    const eventAlert = page.locator('[role="alert"]:not(#__next-route-announcer__)');
    await expect(eventAlert).toContainText(/no supported image found on clipboard/i);

    // Valid clipboard image with parameterized MIME imports cleanly
    await page.evaluate(() => {
      (window as unknown as { __clipboardMode: string }).__clipboardMode = 'png';
    });
    await page.getByRole('button', { name: 'Paste from Clipboard' }).click();
    await expect(page.getByText('Vermont 10 Miler').first()).toBeVisible();
    await expect(page.getByText('Uploaded / Pasted Chart Image')).toBeVisible();
    expect(capturedMultipartText).toContain('filename="clipboard-chart.png"');

    // Clear resets both target event and thumbnail preview
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(page.getByText('Uploaded / Pasted Chart Image')).toBeHidden();
    await expect(page.getByText('Estimated Profile')).toBeHidden();

    // Mobile viewport check on Elevation Image tab
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(2);
    guard.expectNoErrors();
  });
});

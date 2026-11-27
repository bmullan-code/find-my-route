import { defineConfig, devices } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';

function resolveProjectRoot(): string {
  const cwd = process.cwd();
  if (fs.existsSync(path.resolve(cwd, 'e2e', 'playwright.config.ts'))) {
    return cwd;
  }
  if (fs.existsSync(path.resolve(cwd, 'playwright.config.ts')) && path.basename(cwd) === 'e2e') {
    return path.resolve(cwd, '..');
  }
  return cwd;
}

const projectRoot = resolveProjectRoot();
const fixturePort = Number(process.env.E2E_FIXTURE_PORT || 43123);
const externalBaseUrl = process.env.PLAYWRIGHT_BASE_URL;
const baseURL = externalBaseUrl || 'http://127.0.0.1:3000';
const webCommand = process.env.PLAYWRIGHT_WEB_COMMAND || 'npm run start';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts/,
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  expect: {
    timeout: 15_000,
  },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL,
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
        ...(process.env.PLAYWRIGHT_CHROMIUM_PATH
          ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } }
          : {}),
      },
    },
  ],
  ...(externalBaseUrl
    ? {}
    : {
        webServer: {
          command: webCommand,
          cwd: projectRoot,
          url: `${baseURL.replace(/\/$/, '')}/api/health`,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          env: {
            ...process.env,
            FMR_TEST_ALLOWED_ORIGIN: `http://127.0.0.1:${fixturePort}`,
          },
        },
      }),
});

import { defineConfig, devices } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Browser E2E configuration.
 *
 * Requires a platform where Playwright can install Chromium (desktop Linux/macOS/Windows).
 * On this Android host Playwright is blocked, so the suite is committed but NOT RUN here.
 * Run with: pnpm build && pnpm test:e2e
 */
const PORT = Number(process.env.E2E_PORT || 7791);
const DATA_DIR = process.env.E2E_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'nexvanta-e2e-'));

export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { outputFolder: 'e2e-report', open: 'never' }]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'android', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    command: 'node server/index.js',
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      NEXVANTA_PORT: String(PORT),
      NEXVANTA_HOST: '127.0.0.1',
      NEXVANTA_DATA_DIR: DATA_DIR,
    },
  },
});

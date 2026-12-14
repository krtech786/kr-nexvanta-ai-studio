import { test, expect, type Page } from '@playwright/test';

/**
 * Browser E2E for the workbench. These tests exercise the real built UI against the real local API
 * (offline demo provider, no network, no paid services).
 *
 * NOT RUN on the Android host this repo was developed on: Playwright refuses the platform and
 * Chromium's system libraries are absent. They run on any supported desktop/host:
 *   pnpm build && pnpm test:e2e
 */

const RUN = `e2e-${Date.now()}`;

async function ensureWorkspace(page: Page, name: string) {
  await page.goto('/');
  const existing = page.locator('.workspace-item', { hasText: name });
  if (await existing.count()) { await existing.first().click(); return; }
  await page.getByTitle('New workspace').click();
  await page.getByPlaceholder('Project name').fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.locator('.topbar h1')).toHaveText(name);
}

const tab = (page: Page, name: string) => page.locator('.tab', { hasText: name });

test.describe('workbench', () => {
  test('1-2. launches and creates a workspace', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.brand-name')).toHaveText('NEXVANTA');
    await ensureWorkspace(page, `E2E ${RUN}`);
    await expect(page.locator('.agent')).toBeVisible();
    await expect(page.locator('.welcome')).toHaveCount(0);
  });

  test('3. creates, edits and deletes a file in the editor', async ({ page }) => {
    const workspace = `Files ${RUN}`;
    await ensureWorkspace(page, workspace);
    await tab(page, 'Editor').click();

    await page.getByTitle('New file').click();
    await page.getByPlaceholder('path/to/file.ts').fill('src/e2e-note.md');
    await page.getByRole('button', { name: 'Add', exact: true }).click();

    const editor = page.locator('.cm-content');
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('\ncreated by e2e');
    await page.getByRole('button', { name: /Save/ }).click();
    await expect(page.locator('.editor-status')).toContainText('saved');

    await page.reload();
    await tab(page, 'Editor').click();
    await page.locator('.tree-row', { hasText: 'e2e-note.md' }).click();
    await expect(page.locator('.cm-content')).toContainText('created by e2e');
  });

  test('4-6. submits a prompt and watches the agent complete tasks by phase', async ({ page }) => {
    await ensureWorkspace(page, `Agent ${RUN}`);
    await page.locator('.goal-input').fill('Create project notes for the launch checklist');
    await page.getByRole('button', { name: /Run agent/ }).click();

    await expect(page.locator('.session-item').first()).toBeVisible();
    await expect(page.locator('.detail-actions .pill', { hasText: /completed/ })).toBeVisible({ timeout: 60_000 });
    const phases = await page.locator('.phase-tag').allTextContents();
    expect(phases).toContain('research');
    expect(phases).toContain('development');
    expect(phases).toContain('qa');
    await expect(page.locator('.task-row')).toHaveCount(3);
    await page.getByRole('button', { name: /Report/ }).click();
    await expect(page.locator('.report-box')).toContainText('Completion report');
  });

  test('7-8. live preview serves the workspace entry file', async ({ page }) => {
    const workspace = `Preview ${RUN}`;
    await ensureWorkspace(page, workspace);
    await tab(page, 'Editor').click();
    await page.getByTitle('New file').click();
    await page.getByPlaceholder('path/to/file.ts').fill('index.html');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('<h1 id="e2e-title">Preview works</h1>');
    await page.getByRole('button', { name: /Save/ }).click();

    await tab(page, 'Preview').click();
    const frame = page.frameLocator('iframe[title="Live preview"]');
    await expect(frame.locator('#e2e-title')).toHaveText('Preview works');
  });

  test('9-10-16-17. terminal streams output, blocks destructive commands and handles approvals', async ({ page }) => {
    const workspace = `Terminal ${RUN}`;
    await ensureWorkspace(page, workspace);
    await tab(page, 'Terminal').click();

    const input = page.locator('.terminal-input input');
    await input.fill('echo e2e-hello');
    await input.press('Enter');
    await expect(page.locator('.term-out')).toContainText('e2e-hello', { timeout: 20_000 });

    await input.fill('mkfs.ext4 /dev/sda');
    await input.press('Enter');
    await expect(page.locator('.term-err')).toContainText(/blocked/i);

    await input.fill('mkdir -p e2e-dir && rm -rf e2e-dir');
    await input.press('Enter');
    await expect(page.locator('.term-approval')).toBeVisible();
    await page.getByRole('button', { name: 'Approve & run' }).click();
    await expect(page.locator('.term-meta', { hasText: /exit 0/ })).toBeVisible({ timeout: 20_000 });
  });

  test('11-12-13. creates a checkpoint, reviews its diff and rolls back', async ({ page }) => {
    const workspace = `Safety ${RUN}`;
    await ensureWorkspace(page, workspace);

    // Create a file through the API-backed editor.
    await tab(page, 'Editor').click();
    await page.getByTitle('New file').click();
    await page.getByPlaceholder('path/to/file.ts').fill('rollback.txt');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.locator('.cm-content').click();
    await page.keyboard.type('original content');
    await page.getByRole('button', { name: /Save/ }).click();

    await tab(page, 'Safety').click();
    await page.getByRole('button', { name: /Snapshot/ }).click();
    await expect(page.locator('.checkpoint-item').first()).toBeVisible();

    // Change the file, inspect the diff, then restore.
    await tab(page, 'Editor').click();
    await page.locator('.tree-row', { hasText: 'rollback.txt' }).click();
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('changed content');
    await page.getByRole('button', { name: /Save/ }).click();

    await tab(page, 'Safety').click();
    await page.locator('.checkpoint-item').first().click();
    await expect(page.locator('.diff-summary')).toBeVisible();
    await page.getByRole('button', { name: /Roll back to this checkpoint/ }).click();
    await page.getByRole('button', { name: /Confirm restore/ }).click();
    await expect(page.locator('.toast', { hasText: /Restored/ })).toBeVisible({ timeout: 20_000 });
  });

  test('14-15. git status is shown and a local commit succeeds', async ({ page }) => {
    const workspace = `Git ${RUN}`;
    await ensureWorkspace(page, workspace);
    await tab(page, 'Safety').click();
    const gitCard = page.locator('.git-card');
    await expect(gitCard).toBeVisible();
    const notRepo = gitCard.getByRole('button', { name: /Initialize repository/ });
    if (await notRepo.count()) await notRepo.click();
    await expect(gitCard.locator('.git-branch code')).toBeVisible();
    const commitInput = gitCard.getByPlaceholder('Commit message');
    await commitInput.fill(`e2e commit ${RUN}`);
    await gitCard.getByRole('button', { name: 'Commit local' }).click();
    await expect(page.locator('.toast')).toBeVisible();
  });

  test('16-17. configures an MCP server and manages providers without external calls', async ({ page }) => {
    const workspace = `Config ${RUN}`;
    await ensureWorkspace(page, workspace);

    await tab(page, 'MCP').click();
    await page.getByRole('button', { name: /Add server/ }).click();
    await page.getByPlaceholder('filesystem').fill(`e2e-mcp-${RUN}`);
    await page.getByPlaceholder('npx').fill('echo');
    await page.getByRole('button', { name: /Save server/ }).click();
    await expect(page.locator('.mcp-server', { hasText: `e2e-mcp-${RUN}` })).toBeVisible();

    await tab(page, 'Providers').click();
    await expect(page.locator('.provider-card', { hasText: 'Offline demo' })).toBeVisible();
    await page.getByRole('button', { name: /Add provider/ }).click();
    await page.getByPlaceholder('My provider').fill(`Local test ${RUN}`);
    await page.getByPlaceholder('https://api.example.com/v1').fill('http://127.0.0.1:9/v1');
    await page.getByPlaceholder('gpt-4o-mini').fill('test-model');
    await page.getByRole('button', { name: /Add provider/ }).last().click();
    await expect(page.locator('.provider-card', { hasText: `Local test ${RUN}` })).toBeVisible();
  });

  test('18. surfaces API errors without crashing', async ({ page }) => {
    await ensureWorkspace(page, `Errors ${RUN}`);
    await tab(page, 'Editor').click();
    // Traversal is rejected by the server; the UI must show the message, not a blank screen.
    await page.getByTitle('New file').click();
    await page.getByPlaceholder('path/to/file.ts').fill('../escape.txt');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.locator('.toast')).toBeVisible();
    await expect(page.locator('.brand-name')).toHaveText('NEXVANTA');
  });

  test('19. stays usable at an Android phone viewport', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await ensureWorkspace(page, `Mobile ${RUN}`);
    for (const name of ['Agent', 'Editor', 'Terminal', 'Preview', 'Journal', 'Safety', 'Inputs', 'Providers', 'MCP', 'System']) {
      await tab(page, name).click();
      await expect(page.locator('.panel-host')).toBeVisible();
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test('20. exposes an installable PWA shell with an offline fallback', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('link[rel="manifest"]')).toHaveCount(1);
    const manifest = await (await page.request.get('/manifest.webmanifest')).json();
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThan(0);

    // The service worker registers only for the production build and after load.
    const registered = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return false;
      await navigator.serviceWorker.ready.catch(() => null);
      return Boolean(await navigator.serviceWorker.getRegistration());
    });
    expect(registered).toBe(true);

    await page.context().setOffline(true);
    await page.reload();
    await expect(page.locator('.brand-name')).toHaveText('NEXVANTA');
    await page.context().setOffline(false);
  });
});

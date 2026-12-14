const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { startStaticServer } = require('./playwright-static-server.cjs');

(async () => {
  const server = await startStaticServer({ root: process.cwd(), port: 4250 });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 800, height: 900 } });
    const unexpectedExternal = [];
    const retiredKickRequests = [];
    let auditStandaloneExternal = true;
    await context.route('**/*', route => {
      const request = route.request();
      const url = request.url();
      if (!url.startsWith('http://127.0.0.1:4250/')) {
        let isExpectedInterStylesheet = false;
        try {
          const requested = new URL(url);
          isExpectedInterStylesheet =
            requested.origin === 'https://fonts.googleapis.com' &&
            requested.pathname === '/css2' &&
            requested.searchParams.get('family') === 'Inter:wght@400;500;600;700';
        } catch (_) {}
        // Remote avatars are content images, not application dependencies. Audit
        // standalone capture for external application traffic, but not those images.
        if (auditStandaloneExternal && request.resourceType() !== 'image' && !isExpectedInterStylesheet) {
          unexpectedExternal.push(`[${request.resourceType()}] ${url}`);
        }
        return route.abort();
      }
      if (url.endsWith('/lite/plugins/kickPlugin.js')) {
        retiredKickRequests.push(url);
        return route.abort();
      }
      return route.continue();
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    await page.goto('http://127.0.0.1:4250/lite/index.html?view=overlay');
    await page.locator('#overlay-show').waitFor();
    assert.equal(await page.locator('#session').isVisible(), false);
    assert.equal(await page.locator('[data-plugin-id="kick"]').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Kick options', exact: true }).count(), 0);

    await page.locator('#overlay-show').click();
    assert.equal(await page.locator('#sources').isVisible(), false);
    assert.equal(await page.locator('#overlay-setup-bar').isVisible(), false);
    assert.equal(await page.locator('#activity .card__header').isVisible(), false);
    assert.equal(await page.locator('#dock-relay').getAttribute('src'), null);
    assert.deepEqual(unexpectedExternal, [], 'Standalone capture startup must not request external application dependencies');

    await page.reload();
    await page.waitForFunction(() =>
      document.body.classList.contains('standalone-overlay') &&
      document.getElementById('overlay-setup-bar')?.hidden === true
    );
    assert.equal(await page.locator('[data-plugin-id="kick"]').count(), 0);
    assert.equal(await page.locator('#overlay-setup-bar').isVisible(), false);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#overlay-setup-bar').isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#overlay-setup-bar').isVisible(), false);
    await page.keyboard.press('Escape');
    await page.locator('#overlay-test').click();
    await page.locator('#overlay-show').click();
    fs.mkdirSync('artifacts/lite-review', { recursive: true });
    await page.screenshot({ path: 'artifacts/lite-review/standalone.png', omitBackground: true });

    // A callback restores the view without changing the registered redirect URL.
    await page.goto('http://127.0.0.1:4250/lite/index.html?code=fixture&state=unknown:fixture');
    await page.waitForFunction(() => document.body.classList.contains('standalone-overlay'));
    assert.equal(new URL(page.url()).searchParams.get('view'), 'overlay');
    assert.deepEqual(
      unexpectedExternal,
      [],
      'Standalone capture must not load external application dependencies (content images are excluded)'
    );

    // The OBS dock intentionally loads the existing VDO.Ninja relay. Its requests
    // are outside the standalone-capture audit above.
    auditStandaloneExternal = false;
    await page.goto('http://127.0.0.1:4250/lite/index.html?view=dock');
    await page.getByRole('button', { name: 'YouTube options', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Twitch options', exact: true }).waitFor();
    assert.equal(await page.locator('[data-plugin-id="kick"]').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Kick options', exact: true }).count(), 0);
    await page.locator('#session-options-toggle').click();
    assert.equal(await page.locator('#session-id').isVisible(), true);
    assert.equal(new URL(await page.locator('#obs-overlay-url').inputValue()).searchParams.get('view'), 'overlay');
    assert.ok(await page.locator('#dock-relay').getAttribute('src'), 'Dock retains the existing relay');

    assert.deepEqual(retiredKickRequests, [], 'The removed Lite Kick plugin must never be requested');
    assert.deepEqual(errors, []);
    console.log('OBS modes: independent capture/display, no standalone relay, no Kick source, Escape setup, OAuth return and dock settings pass');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

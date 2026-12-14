#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { startStaticServer } = require('./playwright-static-server.cjs');

const BUILD_ID = 'sor-20261214-chat-workflow-1';

function isKickRequest(requestUrl) {
  let parsed;
  try {
    parsed = new URL(requestUrl);
  } catch (_) {
    return /kick/i.test(requestUrl);
  }

  // The cache-busting build ID contains the phrase "kick-removal". Ignore
  // only that exact fingerprint parameter; inspect the host, path and all
  // other query parameters for actual Kick endpoints or assets.
  const query = Array.from(parsed.searchParams.entries())
    .filter(([name, value]) => name !== 'build' || value !== BUILD_ID)
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
  return /kick/i.test(`${parsed.origin}${parsed.pathname}${query ? `?${query}` : ''}`);
}

assert.equal(
  isKickRequest(`http://127.0.0.1:4251/lite/app.js?build=${BUILD_ID}`),
  false,
  'The cache-busting fingerprint is not a Kick request'
);
assert.equal(isKickRequest('https://api.kick.com/api/v2/channels'), true);
assert.equal(isKickRequest('https://assets.example.test/emotes/kick/badge.png'), true);
assert.equal(isKickRequest('https://example.test/chat?provider=kick'), true);

(async () => {
  const html = fs.readFileSync('lite/index.html', 'utf8');
  const app = fs.readFileSync('lite/app.js', 'utf8');
  assert.ok(html.includes('data-sor-build="' + BUILD_ID + '"'), 'Capture HTML build fingerprint is stale');
  assert.ok(html.includes('./app.js?build=' + BUILD_ID), 'Capture app module cache key is missing');
  assert.doesNotMatch(app, /kick/i, 'Capture controller must not contain Kick references');
  assert.equal(fs.existsSync('lite/plugins/kickPlugin.js'), false, 'The Lite Kick plugin file must remain deleted');

  const server = await startStaticServer({ root: process.cwd(), port: 4251 });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    const kickRequests = [];
    const pageErrors = [];
    await context.addInitScript(() => {
      // Old profiles may retain these values from before Kick was removed.
      // Apply the fixture only to each top-level Lite page: context init scripts
      // also run inside the cross-origin VDO.Ninja iframe used by dock mode.
      if (window !== window.top) return;
      window.localStorage.setItem('ssn-lite::kick.channel', JSON.stringify('legacy-channel'));
      window.localStorage.setItem('ssn-lite::obs.kickAutoConnect', JSON.stringify(true));
    });
    await context.route('**/*', route => {
      const requestUrl = route.request().url();
      if (isKickRequest(requestUrl)) kickRequests.push(requestUrl);
      if (requestUrl.startsWith('http://127.0.0.1:4251/')) return route.continue();
      return route.abort();
    });

    const dock = await context.newPage();
    dock.on('pageerror', error => pageErrors.push(error.message));
    await dock.goto('http://127.0.0.1:4251/lite/index.html?view=dock');
    await dock.locator('[data-plugin-id="youtube"]').waitFor({ state: 'attached' });
    await dock.locator('[data-plugin-id="twitch"]').waitFor({ state: 'attached' });

    const ids = await dock.locator('#source-list .source-card').evaluateAll(cards =>
      cards.map(card => card.dataset.pluginId)
    );
    assert.deepEqual(ids, ['youtube', 'twitch', 'tiktok'], 'Only the remaining Lite source cards should be mounted');
    assert.equal(await dock.locator('[data-plugin-id="kick"]').count(), 0);
    assert.equal(await dock.getByRole('button', { name: 'Kick options', exact: true }).count(), 0);
    assert.doesNotMatch(await dock.locator('#source-list').innerText(), /kick/i);
    assert.equal(await dock.locator('[data-plugin-id="tiktok"]').isVisible(), false, 'TikTok remains hidden');
    assert.equal(await dock.locator('html').getAttribute('data-sor-build'), BUILD_ID);
    assert.ok((await dock.locator('script[type="module"]').getAttribute('src')).includes('build=' + BUILD_ID));

    // Verify that the two retained provider control surfaces still mount and open.
    await dock.getByRole('button', { name: 'YouTube options', exact: true }).click();
    assert.equal(await dock.getByLabel('Live Chat ID or Video ID (optional)', { exact: true }).isVisible(), true);
    await dock.getByRole('button', { name: 'YouTube options', exact: true }).click();
    await dock.getByRole('button', { name: 'Twitch options', exact: true }).click();
    assert.equal(await dock.getByLabel('Twitch Client ID', { exact: true }).isVisible(), true);

    const overlay = await context.newPage();
    overlay.on('pageerror', error => pageErrors.push(error.message));
    await overlay.goto('http://127.0.0.1:4251/lite/index.html?view=overlay');
    await overlay.locator('#overlay-show').waitFor({ state: 'visible' });
    assert.equal(await overlay.locator('[data-plugin-id="kick"]').count(), 0);
    assert.equal(await overlay.getByRole('button', { name: 'Kick options', exact: true }).count(), 0);
    assert.doesNotMatch(await overlay.locator('#source-list').innerText(), /kick/i);
    await overlay.locator('#overlay-show').click();
    assert.equal(await overlay.locator('#overlay-setup-bar').isVisible(), false);
    await overlay.reload();
    await overlay.waitForFunction(() =>
      document.body.classList.contains('standalone-overlay') &&
      document.getElementById('overlay-setup-bar')?.hidden === true
    );
    await overlay.keyboard.press('Escape');
    assert.equal(await overlay.locator('#overlay-setup-bar').isVisible(), true);
    await overlay.keyboard.press('Escape');
    assert.equal(await overlay.locator('#overlay-setup-bar').isVisible(), false);

    assert.deepEqual(kickRequests, [], 'Lite must make no Kick plugin, API, emote or asset request');
    assert.deepEqual(pageErrors, [], 'Lite pages must not throw during startup or mode changes');
    console.log('Lite Kick removal: no Kick UI, plugin request, legacy auto-connect, or Kick network request; YouTube/Twitch controls remain available');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

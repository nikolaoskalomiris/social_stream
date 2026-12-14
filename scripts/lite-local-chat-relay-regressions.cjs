'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

const MOCK_RELAY_HTML = `<!doctype html><html><head><meta charset="utf-8"></head>
<body data-sor-mock-relay="ready"><script>
window.addEventListener('message', event => {
  if (event.source !== window.parent) return;
});
</script></body></html>`;

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer(origin, child, output) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`SoR server exited: ${output()}`);
    try {
      const response = await fetch(`${origin}/lite/index.html`);
      if (response.status === 200) return;
    } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`SoR server did not become ready: ${output()}`);
}

(async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sor-chat-relay-browser-'));
  const child = spawn(process.execPath, [path.join(__dirname, 'sor-local-server.cjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      SOR_HOST: '127.0.0.1',
      SOR_PORT: String(port),
      SOR_GOOGLE_CLIENT_ID: '',
      SOR_GOOGLE_CLIENT_SECRET: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverOutput = '';
  child.stdout.on('data', chunk => { serverOutput += chunk.toString(); });
  child.stderr.on('data', chunk => { serverOutput += chunk.toString(); });

  let browser;
  try {
    await waitForServer(origin, child, () => serverOutput);
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 500, height: 800 } });
    await context.route('**/*', route => {
      const requestUrl = route.request().url();
      if (requestUrl.startsWith(`${origin}/`)) return route.continue();
      if (requestUrl.startsWith('https://vdo.socialstream.ninja/')) {
        return route.fulfill({ status: 200, contentType: 'text/html', body: MOCK_RELAY_HTML });
      }
      return route.abort();
    });

    const session = 'sor-live-relay-browser-regression';
    const isolatedSession = 'sor-live-relay-browser-isolated';
    const capture = await context.newPage();
    const chat = await context.newPage();
    const isolatedChat = await context.newPage();
    const pageErrors = [];
    for (const page of [capture, chat, isolatedChat]) page.on('pageerror', error => pageErrors.push(error.message));

    await Promise.all([
      capture.goto(`${origin}/lite/index.html?view=dock&session=${session}`),
      chat.goto(`${origin}/lite/index.html?view=activity&session=${session}`),
      isolatedChat.goto(`${origin}/lite/index.html?view=activity&session=${isolatedSession}`)
    ]);

    await chat.waitForFunction(() => document.getElementById('chat-relay-status')?.dataset.state === 'connected');
    await isolatedChat.waitForFunction(() => document.getElementById('chat-relay-status')?.dataset.state === 'connected');

    const diagnostic = {
      type: 'sor-control',
      action: 'activity-log',
      senderId: 'fixture-provider-runtime-owner',
      entry: {
        id: 'fixture-chat-only-diagnostic',
        kind: 'error',
        plugin: 'youtube',
        message: 'Fixture transient diagnostic',
        timestamp: Date.now()
      },
      timestamp: Date.now()
    };
    await capture.evaluate(async ({ session, message }) => {
      const response = await fetch(`/api/chat-relay/publish?session=${encodeURIComponent(session)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message })
      });
      if (!response.ok) throw new Error(`Fixture relay publish failed: HTTP ${response.status}`);
    }, { session, message: diagnostic });
    await capture.waitForFunction(() => document.querySelector('#activity-log')?.textContent.includes('Fixture transient diagnostic'));
    await chat.waitForTimeout(100);
    assert.ok((await capture.locator('#activity-log').textContent()).includes('Fixture transient diagnostic'),
      'Provider diagnostics must be delivered to SoR CAPTURE Activity');
    assert.ok(!(await chat.locator('#activity-log').textContent()).includes('Fixture transient diagnostic'),
      'Provider diagnostics must never appear in SoR CHAT');

    const followerEvent = {
      id: 'fixture-youtube-follower-event',
      type: 'youtube',
      platform: 'youtube',
      chatname: 'Fixture follower',
      chatmessage: 'followed',
      event: 'followed',
      timestamp: Date.now()
    };
    const followerPublish = await capture.evaluate(async ({ session, message }) => {
      const response = await fetch(`/api/chat-relay/publish?session=${encodeURIComponent(session)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message })
      });
      return { ok: response.ok, status: response.status };
    }, { session, message: followerEvent });
    if (!followerPublish.ok) throw new Error(`Follower fixture publish failed: HTTP ${followerPublish.status}`);
    await capture.waitForFunction(() =>
      Array.from(document.querySelectorAll('#activity-log .activity-item__name'))
        .some(node => node.textContent === 'Fixture follower'));
    await chat.waitForFunction(() =>
      Array.from(document.querySelectorAll('#activity-log .activity-item__name'))
        .some(node => node.textContent === 'Fixture follower'));
    assert.equal(await capture.locator('#activity-log .activity-item').count(), 1,
      'A YouTube follower event must appear once in Capture Activity when Donations only is off');
    assert.equal(await chat.locator('#activity-log .activity-item').count(), 1,
      'The same YouTube follower event must be relayed to SoR CHAT');
    assert.equal(await capture.locator('#activity-filter-donations').isChecked(), false,
      'The fixture starts with Capture Donations only disabled');

    await capture.locator('#activity-filter-donations').check();
    await capture.waitForFunction(() =>
      !Array.from(document.querySelectorAll('#activity-log .activity-item__name'))
        .some(node => node.textContent === 'Fixture follower'));
    assert.ok((await chat.locator('#activity-log').textContent()).includes('Fixture follower'),
      'Capture Donations only must not change the independent SoR CHAT event view');
    await capture.locator('#activity-filter-donations').uncheck();
    await capture.waitForFunction(() =>
      Array.from(document.querySelectorAll('#activity-log .activity-item__name'))
        .some(node => node.textContent === 'Fixture follower'));

    await capture.locator('#activity-clear').click();
    await capture.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);

    await capture.locator('#session-test').waitFor({ state: 'visible' });
    await capture.locator('#session-test').click();

    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 1);
    assert.equal(await chat.locator('#activity-heading').isVisible(), false,
      'The old SoR CHAT banner must be hidden in the relay dock');
    assert.equal(await chat.locator('#chat-relay-status').isVisible(), true,
      'The local relay status replaces the old CHAT banner');
    assert.equal(await chat.locator('#chat-composer').isVisible(), true,
      'The creator message composer must be visible in the relay dock');
    assert.equal(await chat.locator('.activity-empty').count(), 0,
      'The centered waiting placeholder must not appear in SoR CHAT');
    assert.equal(await chat.locator('#activity-log .activity-item').count(), 1);
    assert.ok((await chat.locator('#activity-log .activity-item__name').textContent()).trim(),
      'The relayed chat item must retain its author name');
    assert.equal(await chat.locator('#chat-relay-status').getAttribute('data-state'), 'connected');
    await isolatedChat.waitForTimeout(100);
    assert.equal(await isolatedChat.locator('#activity-log .activity-item').count(), 0,
      'The Capture page must not publish messages into unrelated chat sessions');
    assert.deepEqual(pageErrors, [], 'Capture and SoR CHAT must not raise browser runtime errors');

    await chat.locator('#activity-clear').click();
    await capture.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);

    await capture.locator('#session-test').click();
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 1);
    await capture.locator('#activity-clear').click();
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);
    await capture.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);

    const publishChatBurst = async prefix => {
      const result = await chat.evaluate(async ({ session, prefix }) => {
        const { LocalChatRelay } = await import('/lite/utils/localChatRelay.js');
        const publisher = new LocalChatRelay();
        publisher.setSessionId(session, { mode: 'publish' });
        const messages = Array.from({ length: 40 }, (_, index) => ({
          id: `${prefix}-${index}`,
          type: 'youtube',
          platform: 'youtube',
          chatname: `Follower ${index}`,
          chatmessage: 'followed',
          event: 'followed',
          timestamp: Date.now() + index
        }));
        const outcomes = await Promise.all(messages.map(message => publisher.publish(message)));
        publisher.close();
        return outcomes;
      }, { session, prefix });
      assert.equal(result.length, 40);
      assert.ok(result.every(Boolean), 'The complete Chat-originated follower batch must publish');
    };

    await publishChatBurst('chat-origin-burst-a');
    await capture.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 40);
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 40);
    assert.equal(await chat.locator('#chat-relay-status').getAttribute('data-state'), 'connected',
      'The relay must remain connected while a large follower batch is displayed');

    await chat.locator('#activity-clear').click();
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);
    await capture.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);

    await publishChatBurst('chat-origin-burst-b');
    await capture.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 40);
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 40);
    await capture.locator('#activity-clear').click();
    await capture.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);

    assert.deepEqual(pageErrors, [], 'Burst relay and Clear interactions must not raise browser runtime errors');

    const publishCreatorResult = async message => {
      const response = await capture.evaluate(async ({ session, message }) => {
        const result = await fetch(`/api/chat-relay/publish?session=${encodeURIComponent(session)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message })
        });
        return { ok: result.ok, status: result.status };
      }, { session, message });
      if (!response.ok) throw new Error(`Creator result publish failed: HTTP ${response.status}`);
    };

    await publishCreatorResult({
      type: 'sor-control',
      action: 'send-result',
      requestId: 'fixture-creator-send-success',
      results: [
        { platform: 'youtube', ok: true },
        { platform: 'twitch', ok: true }
      ],
      timestamp: Date.now()
    });
    await capture.waitForFunction(() =>
      Array.from(document.querySelectorAll('#activity-log .activity-status__message'))
        .some(node => node.textContent.includes('YouTube: sent · Twitch: sent')));
    await chat.waitForTimeout(100);
    assert.ok((await capture.locator('#activity-log').textContent()).includes('YouTube: sent · Twitch: sent'),
      'Successful creator delivery must appear as a bubble in SoR CAPTURE Activity');
    assert.equal(await capture.locator('#activity-log .activity-status:not(.activity-status--error)').count(), 1,
      'A successful creator delivery must use the neutral Activity status bubble');
    assert.ok(!(await chat.locator('#activity-log').textContent()).includes('YouTube: sent · Twitch: sent'),
      'Creator delivery outcomes must not appear in SoR CHAT Activity');
    assert.equal((await chat.locator('#chat-composer-status').textContent()).trim(), '',
      'Creator delivery summaries must not be shown in the SoR CHAT composer footer');

    await chat.locator('#activity-clear').click();
    await capture.waitForFunction(() => document.querySelectorAll('#activity-log .activity-status').length === 0);
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);

    await publishCreatorResult({
      type: 'sor-control',
      action: 'send-result',
      requestId: 'fixture-creator-send-failure',
      results: [
        { platform: 'youtube', ok: false, error: 'YouTube is not connected.' },
        { platform: 'twitch', ok: false, error: 'Twitch is not connected.' }
      ],
      timestamp: Date.now()
    });
    await capture.waitForFunction(() =>
      Array.from(document.querySelectorAll('#activity-log .activity-status--error .activity-status__message'))
        .some(node => node.textContent.includes('YouTube: YouTube is not connected. · Twitch: Twitch is not connected.')));
    assert.equal(await capture.locator('#activity-log .activity-status--error').count(), 1,
      'Failed creator delivery must use the visible error Activity bubble');
    assert.ok(!(await chat.locator('#activity-log').textContent()).includes('Twitch is not connected.'),
      'Failed delivery details must remain out of SoR CHAT');
    assert.equal((await chat.locator('#chat-composer-status').textContent()).trim(), '',
      'Failed delivery summaries must not be shown in the SoR CHAT composer footer');

    await capture.locator('#activity-clear').click();
    await capture.waitForFunction(() => document.querySelectorAll('#activity-log .activity-status').length === 0);
    await chat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 0);
    assert.equal(await chat.locator('#chat-composer-status').textContent(), '',
      'Clearing Capture Activity must leave no delivery notification in the CHAT footer');

    assert.deepEqual(pageErrors, [], 'Creator delivery result relays must not raise browser runtime errors');
    console.log('SoR local chat relay: bidirectional Clear under burst load, Capture-only creator result bubbles, session isolation and late subscription pass');
    await context.close();
  } finally {
    if (browser) await browser.close();
    child.kill('SIGTERM');
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      setTimeout(resolve, 1500);
    });
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

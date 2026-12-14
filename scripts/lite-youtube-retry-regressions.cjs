'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const { chromium } = require('playwright');
const { startStaticServer } = require('./playwright-static-server.cjs');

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

(async () => {
  const root = path.resolve(__dirname, '..');
  const port = await reservePort();
  const server = await startStaticServer({ root, port });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(\`http://127.0.0.1:\${port}/lite/guide.html\`);

    const result = await page.evaluate(async () => {
      const { YoutubePlugin } = await import('./plugins/youtubePlugin.js');
      const activity = [];
      const makePlugin = () => {
        const plugin = new YoutubePlugin({
          messenger: { getSessionId: () => 'youtube-retry-fixture-session' },
          onActivity: entry => activity.push(entry),
          onStatus: () => {},
          autoConnect: false
        });
        plugin.token = {
          accessToken: 'fixture-access-token',
          authSource: 'sor-local-server',
          expiresAt: Date.now() + 3600000
        };
        plugin.isTokenValid = () => true;
        plugin.ensureLocalAccessToken = async () => true;
        plugin.refreshStatus = () => {};
        return plugin;
      };

      const discovery = makePlugin();
      discovery.broadcastDiscoveryIntervalMs = 5000;
      discovery.state = 'connecting';
      const discoveryDelays = [];
      const discoveryErrors = [
        discovery.createApiError({
          error: {
            message: 'The service is currently unavailable.',
            errors: [{ reason: 'backendError' }]
          }
        }, 503, 'liveBroadcasts'),
        discovery.createApiError({
          error: {
            message: 'The service is currently unavailable.',
            errors: [{ reason: 'backendError' }]
          }
        }, 503, 'liveBroadcasts'),
        null
      ];
      discovery.resolveLiveChatId = async () => {
        const next = discoveryErrors.shift();
        if (next instanceof Error) throw next;
        return next;
      };
      discovery.scheduleBroadcastDiscovery = delay => discoveryDelays.push(delay);
      await discovery.setupLiveChat();
      const discoveryStateAfterFirstFailure = discovery.state;
      await discovery.setupLiveChat();
      const discoveryStateAfterSecondFailure = discovery.state;
      await discovery.setupLiveChat();

      const poll = makePlugin();
      poll.state = 'connected';
      poll.liveChatId = 'fixture-live-chat';
      poll.pollInterval = 5000;
      const originalFetch = window.fetch;
      const originalSetTimeout = window.setTimeout;
      const originalClearTimeout = window.clearTimeout;
      const scheduled = [];
      const reports = [];
      poll.reportError = error => reports.push(error?.message || String(error));
      const responses = [
        new Response(JSON.stringify({
          error: {
            code: 503,
            message: 'The service is currently unavailable.',
            errors: [{ reason: 'backendError' }]
          }
        }), {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '8' }
        }),
        new Response(JSON.stringify({
          items: [],
          nextPageToken: 'fixture-next-token',
          pollingIntervalMillis: 8000
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      ];
      window.fetch = async () => responses.shift();
      window.setTimeout = (callback, delay) => {
        scheduled.push({ callback, delay });
        return scheduled.length;
      };
      window.clearTimeout = () => {};

      let pollSnapshot;
      try {
        await poll.pollChat();
        pollSnapshot = {
          stateAfterFailure: poll.state,
          retryAttemptAfterFailure: poll.pollRetryAttempt,
          retryDelay: scheduled[0]?.delay || 0,
          retryLogCount: activity.filter(entry => /chat polling temporarily unavailable/i.test(entry.message || '')).length,
          retryMessage: activity.find(entry => /chat polling temporarily unavailable/i.test(entry.message || ''))?.message || ''
        };
        if (scheduled[0]) await scheduled[0].callback();
        pollSnapshot.stateAfterSuccess = poll.state;
        pollSnapshot.retryAttemptAfterSuccess = poll.pollRetryAttempt;
        pollSnapshot.normalPollDelay = scheduled[1]?.delay || 0;
        pollSnapshot.reportedErrors = reports.length;
      } finally {
        window.fetch = originalFetch;
        window.setTimeout = originalSetTimeout;
        window.clearTimeout = originalClearTimeout;
      }

      const rateLimitIsTransient = poll.isTransientApiError(
        poll.createApiError({
          error: { message: 'Too many requests.', errors: [{ reason: 'rateLimitExceeded' }] }
        }, 403, 'liveChat.messages')
      );
      const quotaIsNotTransient = poll.isTransientApiError(
        poll.createApiError({
          error: { message: 'Quota exceeded.', errors: [{ reason: 'quotaExceeded' }] }
        }, 403, 'liveChat.messages')
      );

      return {
        discoveryStateAfterFirstFailure,
        discoveryStateAfterSecondFailure,
        discoveryFirstRetryDelay: discoveryDelays[0],
        discoverySecondRetryDelay: discoveryDelays[1],
        discoveryStateAfterRecovery: discovery.state,
        discoveryRetryAttemptAfterRecovery: discovery.broadcastDiscoveryRetryAttempt,
        pollSnapshot,
        rateLimitIsTransient,
        quotaIsNotTransient
      };
    });

    assert.equal(result.discoveryStateAfterFirstFailure, 'waiting',
      'A transient broadcast-discovery failure must return YouTube to its waiting state');
    assert.equal(result.discoveryStateAfterSecondFailure, 'waiting');
    assert.ok(result.discoveryFirstRetryDelay >= 5000 && result.discoveryFirstRetryDelay < 5500,
      'The first discovery retry must respect the 5-second floor with bounded jitter');
    assert.ok(result.discoverySecondRetryDelay >= 10000 && result.discoverySecondRetryDelay < 11000,
      'Repeated discovery failures must back off exponentially');
    assert.equal(result.discoveryStateAfterRecovery, 'waiting',
      'A successful discovery response with no live chat must remain in the normal waiting state');
    assert.equal(result.discoveryRetryAttemptAfterRecovery, 0,
      'A successful discovery response must reset the retry count');

    assert.equal(result.pollSnapshot.stateAfterFailure, 'connected',
      'A transient live-chat poll failure must not disconnect the YouTube plugin');
    assert.equal(result.pollSnapshot.retryAttemptAfterFailure, 1);
    assert.ok(result.pollSnapshot.retryDelay >= 8000 && result.pollSnapshot.retryDelay < 8500,
      'A transient poll failure must retry with bounded delay and respect the larger Retry-After value');
    assert.equal(result.pollSnapshot.retryLogCount, 1,
      'A transient poll failure must create one concise diagnostic, not an Error state');
    assert.match(result.pollSnapshot.retryMessage, /HTTP 503/,
      'The Capture warning must expose the actual HTTP status');
    assert.match(result.pollSnapshot.retryMessage, /backendError/,
      'The Capture warning must expose the Google API error reason');
    assert.equal(result.pollSnapshot.stateAfterSuccess, 'connected');
    assert.equal(result.pollSnapshot.retryAttemptAfterSuccess, 0);
    assert.equal(result.pollSnapshot.normalPollDelay, 8000,
      'Successful polling must continue to honor YouTube pollingIntervalMillis unchanged');
    assert.equal(result.pollSnapshot.reportedErrors, 0);
    assert.equal(result.rateLimitIsTransient, true,
      'YouTube rateLimitExceeded errors must be retried');
    assert.equal(result.quotaIsNotTransient, false,
      'Daily quota exhaustion must not enter the transient retry loop');
    assert.deepEqual(pageErrors, [], 'YouTube retry fixture must not raise browser runtime errors');

    console.log('Lite YouTube retries: transient discovery and chat polling recover with bounded backoff; normal poll cadence is preserved');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

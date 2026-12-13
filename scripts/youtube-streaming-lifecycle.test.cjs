'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for the YouTube stream retry fixture.');
}

test('YouTube Streaming API obtains fresh local credentials on automatic retry', async () => {
  const source = read('providers/youtube/liveChat.js');
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const { createYouTubeLiveChat } = await import(moduleUrl);

  let tokenProviderCalls = 0;
  let fetchCalls = 0;
  const providerRefreshFlags = [];
  const authorizationHeaders = [];
  const fetchImplementation = async (_url, init) => {
    fetchCalls++;
    authorizationHeaders.push(init.headers.Authorization);

    if (fetchCalls === 1) {
      return { ok: false, status: 503, statusText: 'Service Unavailable' };
    }

    return new Promise((_resolve, reject) => {
      const abort = () => reject(Object.assign(new Error('Fixture stream aborted'), { name: 'AbortError' }));
      if (init.signal.aborted) abort();
      else init.signal.addEventListener('abort', abort, { once: true });
    });
  };

  const client = createYouTubeLiveChat({
    mode: 'stream',
    retry: { minDelayMs: 5, maxDelayMs: 5, factor: 1 },
    streaming: {
      endpoint: 'https://example.invalid/live-chat',
      maxResults: 10,
      reconnectDelayMs: 5
    },
    tokenProvider: async ({ forceRefresh = false, refreshCredentials = false } = {}) => {
      tokenProviderCalls++;
      providerRefreshFlags.push({
        forceRefresh: Boolean(forceRefresh),
        refreshCredentials: Boolean(refreshCredentials)
      });
      return { accessToken: `token-${tokenProviderCalls}` };
    },
    fetchImplementation,
    abortControllerFactory: () => new AbortController()
  });

  await client.start({ chatId: 'fixture-chat' });
  await waitFor(() => fetchCalls === 2);

  assert.equal(tokenProviderCalls, 2,
    'An automatic stream retry must ask the provider for current local credentials');
  assert.deepEqual(authorizationHeaders, ['Bearer token-1', 'Bearer token-2'],
    'The replacement stream request must use the refreshed token');
  assert.deepEqual(providerRefreshFlags, [
    { forceRefresh: false, refreshCredentials: false },
    { forceRefresh: false, refreshCredentials: true }
  ], 'A normal network retry must reload credentials without forcing an OAuth refresh');

  client.stop();
});

test('YouTube Streaming API invalidates in-flight message work after a new stream attempt', async () => {
  const handlers = new Map();
  let streamOptions = null;
  let startOptions = null;
  const client = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    stop() {},
    start(options) {
      startOptions = options;
      return Promise.resolve();
    },
    getState() {
      return { pageToken: 'replacement-page-token' };
    }
  };

  class YoutubePlugin {
    constructor(options) {
      this.options = options;
      this.state = 'idle';
      this.pollGeneration = 0;
      this.token = { accessToken: 'cached-token' };
      this.liveChatId = 'fixture-chat';
      this.nextPageToken = null;
    }
    stopListening() { this.pollGeneration++; }
    isTokenValid() { return true; }
    log() {}
    debugLog() {}
    stopSubscriberWatcher() {}
    reportError(error) { this.lastError = error; }
  }

  const context = vm.createContext({
    console,
    YoutubePlugin,
    createYouTubeLiveChat(options) {
      streamOptions = options;
      return client;
    },
    YOUTUBE_LIVE_CHAT_EVENTS: { STATUS: 'status', ERROR: 'error', CHAT: 'chat' },
    YOUTUBE_LIVE_CHAT_STATUS: { RUNNING: 'running', ERROR: 'error', IDLE: 'idle' }
  });

  const adapterSource = read('lite/plugins/youtubeStreamingPlugin.js')
    .replace(/^import[\s\S]*?;\s*/gm, '')
    .replace(/^export\s+/gm, '');
  vm.runInContext(`${adapterSource}\nglobalThis.TestPlugin = YoutubeStreamingPlugin;`, context);

  const plugin = new context.TestPlugin({ messenger: { getSessionId: () => 'fixture' } });
  plugin.state = 'connected';
  const requestedRefreshModes = [];
  plugin.ensureLocalAccessToken = async ({ isCurrent, forceRefresh, refreshFromServer }) => {
    assert.equal(isCurrent(), true, 'A current stream attempt may obtain local credentials');
    requestedRefreshModes.push({ forceRefresh: Boolean(forceRefresh), refreshFromServer: Boolean(refreshFromServer) });
    plugin.token = { accessToken: 'fresh-local-token' };
    return true;
  };

  plugin.startListening();
  assert.equal(startOptions.chatId, 'fixture-chat');
  assert.equal(Object.prototype.hasOwnProperty.call(startOptions, 'token'), false,
    'The stream client must use the local token provider instead of pinning a possibly stale start token');

  const token = await streamOptions.tokenProvider({ refreshCredentials: true });
  assert.equal(token.accessToken, 'fresh-local-token');
  const forcedToken = await streamOptions.tokenProvider({ forceRefresh: true, refreshCredentials: true });
  assert.equal(forcedToken.accessToken, 'fresh-local-token');
  assert.deepEqual(requestedRefreshModes, [
    { forceRefresh: false, refreshFromServer: true },
    { forceRefresh: true, refreshFromServer: true }
  ], 'The adapter must distinguish a local-session recheck from a forced OAuth refresh');

  handlers.get('status')({ status: 'running', meta: {} });
  let isCurrentDuringRender = null;
  let finishRender;
  plugin.transformAndPublish = (_message, options) => {
    isCurrentDuringRender = options.isCurrent;
    return new Promise(resolve => { finishRender = resolve; });
  };

  const pendingMessage = handlers.get('chat')({ raw: { id: 'old-stream-message' } });
  assert.equal(typeof isCurrentDuringRender, 'function',
    'The renderer must receive a live generation predicate, not a one-time boolean');
  assert.equal(isCurrentDuringRender(), true, 'The message starts in the active stream generation');

  // The actual retry lifecycle emits ERROR, then IDLE before the replacement
  // stream reaches RUNNING. Each transition must invalidate pending work.
  handlers.get('status')({ status: 'error', meta: { retry: true } });
  handlers.get('status')({ status: 'idle', meta: { retry: true } });
  handlers.get('status')({ status: 'running', meta: { retry: true } });
  assert.equal(isCurrentDuringRender(), false,
    'A new stream attempt must invalidate an asynchronous render from the previous attempt');

  finishRender();
  await pendingMessage;
  assert.equal(plugin.nextPageToken, null,
    'The previous stream attempt must not update state after its message work becomes stale');
});


test('YouTube Streaming API forces one local token refresh after a 401', async () => {
  const source = read('providers/youtube/liveChat.js');
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const { createYouTubeLiveChat } = await import(moduleUrl);
  let tokenProviderCalls = 0;
  let fetchCalls = 0;
  const refreshFlags = [];
  const authorizationHeaders = [];
  const client = createYouTubeLiveChat({
    mode: 'stream',
    retry: { minDelayMs: 5, maxDelayMs: 5, factor: 1 },
    streaming: { endpoint: 'https://example.invalid/live-chat', reconnectDelayMs: 5 },
    tokenProvider: async ({ forceRefresh = false, refreshCredentials = false } = {}) => {
      refreshFlags.push({
        forceRefresh: Boolean(forceRefresh),
        refreshCredentials: Boolean(refreshCredentials)
      });
      return { accessToken: `token-${++tokenProviderCalls}` };
    },
    fetchImplementation: async (_url, init) => {
      fetchCalls++;
      authorizationHeaders.push(init.headers.Authorization);
      if (fetchCalls === 1) return { ok: false, status: 401, statusText: 'Unauthorized' };
      return new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('Fixture stream aborted'), { name: 'AbortError' }));
        if (init.signal.aborted) abort();
        else init.signal.addEventListener('abort', abort, { once: true });
      });
    },
    abortControllerFactory: () => new AbortController()
  });
  await client.start({ chatId: 'fixture-chat' });
  await waitFor(() => fetchCalls === 2);
  assert.deepEqual(refreshFlags, [
    { forceRefresh: false, refreshCredentials: false },
    { forceRefresh: true, refreshCredentials: true }
  ]);
  assert.deepEqual(authorizationHeaders, ['Bearer token-1', 'Bearer token-2']);
  client.stop();
});

test('YouTube Streaming API stops after one rejected forced-refresh token', async () => {
  const source = read('providers/youtube/liveChat.js');
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const { createYouTubeLiveChat } = await import(moduleUrl);
  let tokenProviderCalls = 0;
  let fetchCalls = 0;
  const errors = [];
  const client = createYouTubeLiveChat({
    mode: 'stream',
    retry: { minDelayMs: 5, maxDelayMs: 5, factor: 1 },
    streaming: { endpoint: 'https://example.invalid/live-chat', reconnectDelayMs: 5 },
    tokenProvider: async () => ({ accessToken: `token-${++tokenProviderCalls}` }),
    fetchImplementation: async () => {
      fetchCalls++;
      return { ok: false, status: 401, statusText: 'Unauthorized' };
    },
    abortControllerFactory: () => new AbortController()
  });
  client.on('error', error => errors.push(error));
  await client.start({ chatId: 'fixture-chat' });
  await waitFor(() => fetchCalls === 2);
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(tokenProviderCalls, 2, 'The stream must request one refreshed token only');
  assert.equal(fetchCalls, 2, 'A second 401 must stop instead of starting an infinite retry loop');
  assert.equal(errors.at(-1)?.code, 'TOKEN_REFRESH_FAILED');
  assert.match(errors.at(-1)?.message || '', /Sign in again through SoR CAPTURE/);
  client.stop();
});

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


test('YouTube Streaming API recovers ended chats and falls back when REST chat remains active', async () => {
  const handlers = new Map();
  let activeProbeCalls = 0;
  let pollingStarts = 0;
  let pollingCalls = 0;
  let recoveryReason = null;
  let reportedError = null;
  let subscriberStops = 0;
  let clientStarts = 0;
  let clientStops = 0;

  const client = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    stop() {
      clientStops++;
    },
    start() {
      clientStarts++;
      return Promise.resolve();
    },
    getState() {
      return { pageToken: null };
    }
  };

  class YoutubePlugin {
    constructor() {
      this.state = 'idle';
      this.liveChatId = 'fixture-chat';
      this.liveChatSetupGeneration = 4;
      this.token = { accessToken: 'fixture-token' };
      this.debug = false;
    }
    stopListening() {}
    startListening() {
      this.stopListening();
      pollingStarts++;
      this.pollChat();
    }
    pollChat() {
      pollingCalls++;
    }
    isTokenValid() { return true; }
    isLiveChatInactiveError(error) {
      const reason = String(
        error?.reason ||
        error?.code ||
        error?.detail?.error?.errors?.[0]?.reason ||
        ''
      ).toLowerCase();
      return ['livechatended', 'livechatdisabled', 'livechatnotfound', 'livechatinactive'].includes(reason);
    }
    isLiveChatIdActive() {
      activeProbeCalls++;
      return Promise.resolve(true);
    }
    beginLiveChatRecovery({ reason } = {}) {
      recoveryReason = reason || null;
      this.state = 'connecting';
      return true;
    }
    stopSubscriberWatcher() { subscriberStops++; }
    reportError(error) { reportedError = error; }
    log() {}
    debugLog() {}
  }

  const context = vm.createContext({
    console,
    YoutubePlugin,
    createYouTubeLiveChat() { return client; },
    YOUTUBE_LIVE_CHAT_EVENTS: { STATUS: 'status', ERROR: 'error', CHAT: 'chat' },
    YOUTUBE_LIVE_CHAT_STATUS: { RUNNING: 'running', ERROR: 'error', IDLE: 'idle' }
  });
  const adapterSource = read('lite/plugins/youtubeStreamingPlugin.js')
    .replace(/^import[\s\S]*?;\s*/gm, '')
    .replace(/^export\s+/gm, '');
  vm.runInContext(`${adapterSource}\nglobalThis.TestPlugin = YoutubeStreamingPlugin;`, context);

  const plugin = new context.TestPlugin({ messenger: { getSessionId: () => 'fixture' } });
  plugin.state = 'connected';
  plugin.startListening();

  handlers.get('error')({
    status: 403,
    code: 'forbidden',
    detail: { error: { errors: [{ reason: 'forbidden' }] } },
    message: 'YouTube live chat stream failed (403 forbidden)'
  });

  await waitFor(() => pollingStarts === 1);
  assert.equal(activeProbeCalls, 1,
    'A generic Streaming API 403 must be checked against the REST live-chat endpoint');
  assert.equal(plugin.streamingFallbackToPolling, true,
    'An active REST chat must switch the current session to regular polling');
  assert.equal(pollingCalls, 1);
  assert.equal(subscriberStops, 0,
    'Falling back to polling must keep the subscriber watcher available');
  assert.equal(reportedError, null,
    'A stream-only 403 must not be surfaced as a terminal Capture error when REST polling works');

  plugin.startListening();
  assert.equal(pollingStarts, 2,
    'Subsequent restarts must stay on REST polling after Streaming API access is denied');
  assert.equal(clientStarts, 1,
    'The failed Streaming API must not be started again after fallback');

  // A specific liveChatEnded reason must enter broadcast recovery directly,
  // without probing or treating it as a generic stream transport restriction.
  const endedHandlers = new Map();
  let endedRecoveryReason = null;
  let endedProbeCalls = 0;
  const endedClient = {
    on(event, handler) { endedHandlers.set(event, handler); return () => {}; },
    stop() {},
    start() { return Promise.resolve(); },
    getState() { return { pageToken: null }; }
  };
  class EndedYoutubePlugin extends YoutubePlugin {
    isLiveChatIdActive() {
      endedProbeCalls++;
      return Promise.resolve(false);
    }
    beginLiveChatRecovery({ reason } = {}) {
      endedRecoveryReason = reason || null;
      this.state = 'connecting';
      return true;
    }
  }
  const endedContext = vm.createContext({
    console,
    YoutubePlugin: EndedYoutubePlugin,
    createYouTubeLiveChat() { return endedClient; },
    YOUTUBE_LIVE_CHAT_EVENTS: { STATUS: 'status', ERROR: 'error', CHAT: 'chat' },
    YOUTUBE_LIVE_CHAT_STATUS: { RUNNING: 'running', ERROR: 'error', IDLE: 'idle' }
  });
  vm.runInContext(`${adapterSource}\nglobalThis.TestPlugin = YoutubeStreamingPlugin;`, endedContext);
  const endedPlugin = new endedContext.TestPlugin({ messenger: { getSessionId: () => 'fixture' } });
  endedPlugin.state = 'connected';
  endedPlugin.startListening();
  endedHandlers.get('error')({
    status: 403,
    code: 'liveChatEnded',
    detail: { error: { errors: [{ reason: 'liveChatEnded' }] } },
    message: 'YouTube live chat stream failed (403 liveChatEnded)'
  });
  assert.equal(endedProbeCalls, 0,
    'A specific liveChatEnded reason must not be treated as a generic stream-only restriction');
  assert.equal(endedRecoveryReason?.code, 'liveChatEnded');
  assert.equal(endedPlugin.state, 'connecting');

  assert.ok(clientStops > 0, 'The failed stream reader must be stopped before polling fallback');
});

test('YouTube Streaming API probes REST before recovering a liveChatNotFound 404', async () => {
  const handlers = new Map();
  let activeProbeCalls = 0;
  let pollingStarts = 0;
  let pollingCalls = 0;
  let recoveryCalls = 0;
  let subscriberStops = 0;
  let reportedError = null;
  let clientStops = 0;

  const client = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    stop() {
      clientStops++;
    },
    start() {
      return Promise.resolve();
    },
    getState() {
      return { pageToken: null };
    }
  };

  class YoutubePlugin {
    constructor() {
      this.state = 'idle';
      this.liveChatId = 'fixture-chat';
      this.liveChatSetupGeneration = 7;
      this.token = { accessToken: 'fixture-token' };
    }
    stopListening() {}
    startListening() {
      pollingStarts++;
      this.pollChat();
    }
    pollChat() {
      pollingCalls++;
    }
    isTokenValid() { return true; }
    isLiveChatIdActive(chatId) {
      assert.equal(chatId, 'fixture-chat');
      activeProbeCalls++;
      return Promise.resolve(true);
    }
    isLiveChatInactiveError(error) {
      const reason = String(error?.reason || error?.code || '').toLowerCase();
      return reason.includes('livechatnotfound') || Number(error?.status) === 404;
    }
    beginLiveChatRecovery() {
      recoveryCalls++;
      return true;
    }
    stopSubscriberWatcher() { subscriberStops++; }
    reportError(error) { reportedError = error; }
    log() {}
    debugLog() {}
  }

  const context = vm.createContext({
    console,
    YoutubePlugin,
    createYouTubeLiveChat() { return client; },
    YOUTUBE_LIVE_CHAT_EVENTS: { STATUS: 'status', ERROR: 'error', CHAT: 'chat' },
    YOUTUBE_LIVE_CHAT_STATUS: { RUNNING: 'running', ERROR: 'error', IDLE: 'idle' }
  });
  const adapterSource = read('lite/plugins/youtubeStreamingPlugin.js')
    .replace(/^import[\s\S]*?;\s*/gm, '')
    .replace(/^export\s+/gm, '');
  vm.runInContext(`${adapterSource}\nglobalThis.TestPlugin = YoutubeStreamingPlugin;`, context);

  const plugin = new context.TestPlugin({ messenger: { getSessionId: () => 'fixture' } });
  plugin.state = 'connected';
  plugin.nextPageToken = 'stale-stream-page-token';
  plugin.startListening();

  handlers.get('error')({
    status: 404,
    code: 'liveChatNotFound',
    reason: 'liveChatNotFound',
    detail: { error: { errors: [{ reason: 'liveChatNotFound' }] } },
    message: 'YouTube live chat stream failed (404 · liveChatNotFound)'
  });

  await waitFor(() => pollingStarts === 1);
  assert.equal(activeProbeCalls, 1,
    'The 404 must be checked against the ordinary REST live-chat endpoint');
  assert.equal(plugin.streamingFallbackToPolling, true,
    'An active REST chat must fall back from streamList to regular polling');
  assert.equal(pollingCalls, 1);
  assert.equal(plugin.nextPageToken, null,
    'REST fallback must discard a continuation token from the failed stream reader');
  assert.equal(recoveryCalls, 0,
    'A stream-only 404 must not clear an active broadcast chat ID');
  assert.equal(subscriberStops, 0,
    'A stream-only 404 fallback must preserve the subscriber watcher');
  assert.equal(reportedError, null,
    'A stream-only 404 must not be surfaced when REST polling can read the chat');
  assert.ok(clientStops > 0, 'The failed streaming reader must be stopped before polling fallback');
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


test('YouTube Streaming API preserves HTTP 403 live-chat error reasons', async () => {
  const source = read('providers/youtube/liveChat.js');
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const { createYouTubeLiveChat } = await import(moduleUrl);
  const errors = [];
  const client = createYouTubeLiveChat({
    mode: 'stream',
    streaming: { endpoint: 'https://example.invalid/live-chat' },
    tokenProvider: async () => ({ accessToken: 'fixture-token' }),
    fetchImplementation: async () => ({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({
        error: {
          code: 403,
          message: 'The specified live chat is no longer live.',
          errors: [{ reason: 'liveChatEnded' }]
        }
      })
    }),
    abortControllerFactory: () => new AbortController()
  });
  client.on('error', error => errors.push(error));

  try {
    // Stream transport errors are emitted and handled internally; start()
    // resolves after scheduling its retry rather than rejecting the promise.
    await client.start({ chatId: 'fixture-chat' });

    assert.equal(errors.length, 1);
    assert.equal(errors[0].status, 403);
    assert.equal(errors[0].code, 'liveChatEnded');
    assert.equal(errors[0].reason, 'liveChatEnded');
    assert.match(errors[0].message, /no longer live/i);
  } finally {
    // Always clear the retry timer, including when an assertion fails.
    client.stop();
  }
});


test('YouTube Streaming API treats offlineAt as a terminal live-stream signal', async () => {
  const source = read('providers/youtube/liveChat.js');
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const { createYouTubeLiveChat } = await import(moduleUrl);
  const errors = [];
  const offlineAt = '2026-12-14T12:34:56.000Z';
  const encodedPayload = new TextEncoder().encode(JSON.stringify({
    kind: 'youtube#liveChatMessageListResponse',
    offlineAt,
    nextPageToken: 'offline-page-token',
    items: []
  }));
  let payloadRead = false;
  const reader = {
    async read() {
      if (payloadRead) return { value: undefined, done: true };
      payloadRead = true;
      return { value: encodedPayload, done: false };
    },
    releaseLock() {}
  };
  const client = createYouTubeLiveChat({
    mode: 'stream',
    retry: { minDelayMs: 1000, maxDelayMs: 1000, factor: 1 },
    tokenProvider: async () => ({ accessToken: 'fixture-token' }),
    fetchImplementation: async () => ({
      ok: true,
      status: 200,
      body: { getReader: () => reader }
    }),
    abortControllerFactory: () => new AbortController()
  });
  client.on('error', error => errors.push(error));

  try {
    await client.start({ chatId: 'fixture-chat' });

    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'liveStreamOffline');
    assert.equal(errors[0].reason, 'liveStreamOffline');
    assert.equal(errors[0].offlineAt, offlineAt);
    assert.equal(client.getState().status, 'error');
    assert.equal(client.getState().pageToken, 'offline-page-token',
      'The final response cursor is retained until the adapter stops the ended stream.');
  } finally {
    client.stop();
  }
});

test('YouTube Streaming API routes liveStreamOffline into broadcast recovery', async () => {
  const handlers = new Map();
  let recoveryReason = null;
  let clientStops = 0;
  const client = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    stop() {
      clientStops++;
    },
    start() {
      return Promise.resolve();
    },
    getState() {
      return { pageToken: null };
    }
  };

  class YoutubePlugin {
    constructor() {
      this.state = 'idle';
      this.liveChatId = 'fixture-chat';
      this.liveChatSetupGeneration = 3;
      this.token = { accessToken: 'fixture-token' };
      this.debug = false;
    }
    stopListening() {}
    isTokenValid() { return true; }
    isLiveChatInactiveError(error) {
      const reason = String(error?.reason || error?.code || '').toLowerCase();
      return [
        'livechatended',
        'livechatdisabled',
        'livechatnotfound',
        'livechatinactive',
        'livestreamoffline'
      ].includes(reason);
    }
    beginLiveChatRecovery({ reason } = {}) {
      recoveryReason = reason || null;
      this.stopListening();
      this.state = 'connecting';
      return true;
    }
    stopSubscriberWatcher() {}
    reportError(error) { this.lastError = error; }
    log() {}
    debugLog() {}
  }

  const context = vm.createContext({
    console,
    YoutubePlugin,
    createYouTubeLiveChat() { return client; },
    YOUTUBE_LIVE_CHAT_EVENTS: { STATUS: 'status', ERROR: 'error', CHAT: 'chat' },
    YOUTUBE_LIVE_CHAT_STATUS: { RUNNING: 'running', ERROR: 'error', IDLE: 'idle' }
  });
  const adapterSource = read('lite/plugins/youtubeStreamingPlugin.js')
    .replace(/^import[\s\S]*?;\s*/gm, '')
    .replace(/^export\s+/gm, '');
  vm.runInContext(`${adapterSource}\nglobalThis.TestPlugin = YoutubeStreamingPlugin;`, context);

  const plugin = new context.TestPlugin({ messenger: { getSessionId: () => 'fixture' } });
  plugin.state = 'connected';
  plugin.startListening();
  handlers.get('error')({
    code: 'liveStreamOffline',
    reason: 'liveStreamOffline',
    offlineAt: '2026-12-14T12:34:56.000Z',
    message: 'The YouTube livestream went offline.'
  });

  assert.equal(recoveryReason?.code, 'liveStreamOffline');
  assert.equal(plugin.state, 'connecting');
  assert.equal(plugin.lastError, undefined,
    'An offline lifecycle signal must enter broadcast recovery rather than surface as a terminal plugin error.');
  assert.ok(clientStops > 0,
    'The old streaming reader must stop before broadcast discovery retries.');
});

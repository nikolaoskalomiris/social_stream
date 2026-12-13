'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

const bundledTmiSource = fs.readFileSync(require.resolve('../shared/vendor/tmi.js'), 'utf8');
assert.ok(bundledTmiSource.includes('this.emits(["chat", "message"]'), 'Bundled tmi.js must emit its normal chat/message pair');
assert.ok(bundledTmiSource.includes('this.emits(["action", "message"]'), 'Bundled tmi.js must emit its action/message pair');

async function run() {
  const { createTwitchChatClient, TWITCH_CHAT_EVENTS } =
    await import('../providers/twitch/chatClient.js');
  const { TwitchPlugin } = await import('../lite/plugins/twitchPlugin.js');

  const handlers = new Map();
  const fakeTmiClient = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    },
    removeListener(event, handler) {
      handlers.get(event)?.delete(handler);
    },
    removeAllListeners() {
      handlers.clear();
    },
    emit(event, ...args) {
      for (const handler of handlers.get(event) || []) handler(...args);
    },
    async connect() {},
    async disconnect() {}
  };

  const chat = createTwitchChatClient({
    logger: null,
    formatters: {
      sanitize: (value) => String(value ?? ''),
      avatarUrl: () => '',
      now: () => 1700000000000
    }
  });

  let received = null;
  let receivedCount = 0;
  chat.on(TWITCH_CHAT_EVENTS.MESSAGE, (payload) => {
    received = payload;
    receivedCount += 1;
  });

  const emitBundledTmiChatEvent = (tags, message, channel = '#stateofreason') => {
    tags['message-type'] = 'chat';
    // One IRC PRIVMSG generates both events in the bundled TMI client.
    fakeTmiClient.emit('chat', channel, tags, message, false);
    fakeTmiClient.emit('message', channel, tags, message, false);
  };

  await chat.connect({
    channel: 'StateOfReason',
    credentials: {
      token: 'test-token',
      identity: { login: 'sorbot' }
    },
    clientFactory: async () => fakeTmiClient
  });

  emitBundledTmiChatEvent({
    username: 'viewer',
    'display-name': 'Vïewer',
    color: '#9146ff',
    badges: { subscriber: '12', vip: '1' },
    'badge-info': { subscriber: '24' },
    'user-id': '123456',
    mod: '0',
    subscriber: '1',
    vip: '1',
    'tmi-sent-ts': '1700000000000'
  }, 'Hello Kappa');

  assert.ok(received, 'A Twitch chat message should be normalized');
  assert.equal(receivedCount, 1, 'A TMI chat/message event pair must produce one normalized payload');
  assert.equal(received.chatname, 'Vïewer', 'The original Twitch display name must be preserved');
  assert.equal(received.nameColor, '#9146FF', 'The actual Twitch IRC name colour must be retained');
  assert.deepEqual(received.badges, { subscriber: '12', vip: '1' }, 'Badge set/version IDs must be preserved');
  assert.deepEqual(received.badgeInfo, { subscriber: '24' }, 'Subscriber badge metadata must be preserved');
  assert.equal(received.isSubscriber, true);
  assert.equal(received.isVip, true);
  assert.equal(received.isModerator, false);
  assert.equal(received.userId, '123456');
  assert.deepEqual(received.chatbadges, [], 'Official badge images are resolved by the Twitch plugin, not replaced with emoji');
  assert.equal(received.event, 'message', 'The TMI chat event should normalize to a standard message');

  const emitUnassignedColorMessage = (timestamp) => {
    emitBundledTmiChatEvent({
      username: 'viewer',
      'display-name': 'Viewer',
      badges: {},
      'badge-info': {},
      'user-id': '123456',
      'tmi-sent-ts': String(timestamp)
    }, 'No custom colour set');
  };

  emitUnassignedColorMessage(1700000000001);
  assert.equal(receivedCount, 2, 'The first fallback-colour message must be published once');
  const fallbackColor = received.nameColor;
  assert.match(fallbackColor, /^#[0-9A-F]{6}$/, 'Users without a custom colour should receive a valid fallback colour');
  emitUnassignedColorMessage(1700000000002);
  assert.equal(receivedCount, 3, 'The second fallback-colour message must be published once');
  assert.equal(received.nameColor, fallbackColor, 'Fallback username colours must be deterministic per account');
  assert.equal(received.event, 'message', 'Ordinary Twitch chat must remain a message event');

  chat.destroy();

  let tokenProviderCalls = 0;
  const reconnectTokens = [];
  const reconnectClients = [];
  const makeReconnectClient = () => {
    const clientHandlers = new Map();
    return {
      on(event, handler) {
        if (!clientHandlers.has(event)) clientHandlers.set(event, new Set());
        clientHandlers.get(event).add(handler);
      },
      removeListener(event, handler) {
        clientHandlers.get(event)?.delete(handler);
      },
      removeAllListeners() {
        clientHandlers.clear();
      },
      emit(event, ...args) {
        for (const handler of clientHandlers.get(event) || []) handler(...args);
      },
      async connect() {},
      async disconnect() {}
    };
  };
  const reconnectChat = createTwitchChatClient({
    logger: null,
    tokenProvider: async () => {
      tokenProviderCalls += 1;
      return { token: 'refreshed-token', identity: { login: 'sorbot' } };
    },
    clientFactory: async ({ token }) => {
      reconnectTokens.push(token);
      const client = makeReconnectClient();
      reconnectClients.push(client);
      return client;
    },
    reconnect: { minDelayMs: 5, maxDelayMs: 5, factor: 1, maxAttempts: 1 },
    formatters: {
      sanitize: (value) => String(value ?? ''),
      avatarUrl: () => '',
      now: () => 1700000000000
    }
  });
  await reconnectChat.connect({
    channel: 'StateOfReason',
    credentials: {
      token: 'initial-token',
      identity: { login: 'sorbot' }
    }
  });
  reconnectClients[0].emit('disconnected', 'network interruption');
  const reconnectDeadline = Date.now() + 1000;
  while (reconnectClients.length < 2 && Date.now() < reconnectDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(reconnectClients.length, 2, 'The Twitch client should attempt an automatic reconnect');
  assert.equal(tokenProviderCalls, 1, 'Automatic reconnect must ask for the current OAuth token');
  assert.deepEqual(reconnectTokens, ['initial-token', 'refreshed-token'],
    'Automatic reconnect must replace an expired token with the refreshed token');
  reconnectChat.destroy();

  // A manual retry can reuse the same TwitchPlugin chat client after the
  // initial Connect attempt has been superseded. Its token provider must remain
  // valid for that client so a later network reconnect can still refresh auth.
  const reconnectPlugin = Object.create(TwitchPlugin.prototype);
  reconnectPlugin.connectionAttempt = 31;
  reconnectPlugin.chatClient = null;
  reconnectPlugin.chatClientOffHandlers = [];
  reconnectPlugin.token = { accessToken: 'initial-token' };
  reconnectPlugin.identity = { login: 'sorbot' };
  reconnectPlugin.state = 'idle';
  reconnectPlugin.debugLog = () => {};
  reconnectPlugin.log = () => {};
  reconnectPlugin.setState = function setState(next) { this.state = next; };
  let localRefreshCalls = 0;
  reconnectPlugin.ensureLocalAccessToken = async ({ isCurrent }) => {
    localRefreshCalls++;
    assert.equal(isCurrent(), true, 'A reused active chat client must retain its token provider');
    reconnectPlugin.token = { accessToken: 'fresh-token' };
    reconnectPlugin.identity = { login: 'sorbot' };
    return true;
  };
  const pluginReconnectTokens = [];
  const pluginReconnectClients = [];
  const pluginChat = reconnectPlugin.ensureChatClient();
  const pluginClientFactory = async ({ token }) => {
    pluginReconnectTokens.push(token);
    const client = makeReconnectClient();
    pluginReconnectClients.push(client);
    return client;
  };
  await pluginChat.connect({
    channel: 'StateOfReason',
    credentials: {
      token: 'initial-token',
      identity: { login: 'sorbot' }
    },
    clientFactory: pluginClientFactory
  });
  await pluginChat.disconnect();
  reconnectPlugin.connectionAttempt++;
  await pluginChat.connect();
  assert.equal(localRefreshCalls, 1,
    'A manual retry must not invalidate future automatic token refresh for the reused chat client');
  assert.deepEqual(pluginReconnectTokens, ['initial-token', 'fresh-token'],
    'A reused plugin chat client must supply the fresh local OAuth token on reconnect');
  pluginChat.destroy();

  // A token response which arrives after disconnect must not restore the signed-out token.
  const originalFetch = globalThis.fetch;
  try {
    let finishTokenRequest;
    let tokenIsCurrent = true;
    let tokenApplications = 0;
    const tokenPlugin = Object.create(TwitchPlugin.prototype);
    tokenPlugin.token = null;
    tokenPlugin.clientIdInput = null;
    tokenPlugin.applyLocalTokenResponse = () => { tokenApplications++; };
    globalThis.fetch = () => new Promise(resolve => { finishTokenRequest = resolve; });

    const pendingToken = tokenPlugin.ensureLocalAccessToken({
      isCurrent: () => tokenIsCurrent
    });
    await Promise.resolve();
    assert.equal(typeof finishTokenRequest, 'function', 'The fixture should start a local token request');
    tokenIsCurrent = false;
    finishTokenRequest({
      ok: true,
      json: async () => ({
        authenticated: true,
        access_token: 'late-token',
        expires_at: Date.now() + 3600000,
        client_id: 'fixture-client'
      })
    });
    assert.equal(await pendingToken, false);
    assert.equal(tokenApplications, 0, 'A stale Twitch token response must not update plugin credentials');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // An old message may still be rendering emotes when the operator disconnects
  // and reconnects. Its completion must not leak into the replacement session.
  let finishEmoteRender;
  let emoteRenderStarted = false;
  const emoteRender = new Promise(resolve => { finishEmoteRender = resolve; });
  const publishedAfterReconnect = [];
  const plugin = Object.create(TwitchPlugin.prototype);
  plugin.state = 'connected';
  plugin.connectionAttempt = 12;
  plugin.chatConnectionGeneration = 4;
  plugin.decorateTwitchBadges = () => {};
  plugin.buildEmoteContext = () => ({ platform: 'twitch' });
  plugin.emotes = {
    render: async () => {
      emoteRenderStarted = true;
      return emoteRender;
    }
  };
  plugin.formatChatPreview = () => 'Fixture Viewer: Hello';
  plugin.publish = payload => publishedAfterReconnect.push(payload);
  plugin.debugLog = () => {};

  const pendingMessage = plugin.publishWithDecorations({
    id: 'old-twitch-message',
    platform: 'twitch',
    type: 'twitch',
    chatname: 'Fixture Viewer',
    chatmessage: 'Hello',
    previewText: 'Hello',
    textonly: false,
    raw: { tags: {} }
  }, { channel: 'stateofreason' });
  await Promise.resolve();
  assert.equal(emoteRenderStarted, true, 'The fixture should pause during asynchronous Twitch emote rendering');
  // Automatic reconnect changes the provider epoch without a new manual Connect attempt.
  plugin.chatConnectionGeneration++;
  plugin.state = 'connected';
  finishEmoteRender('Hello');
  await pendingMessage;
  assert.equal(publishedAfterReconnect.length, 0,
    'A Twitch message from the previous connection must not be published after reconnect');

  console.log('Twitch chat metadata and reconnect: display names, name colours, badge versions, role flags, refreshed reconnect credentials and stale-event cancellation pass');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

'use strict';

const assert = require('node:assert/strict');

async function run() {
  const { createTwitchChatClient, TWITCH_CHAT_EVENTS } =
    await import('../providers/twitch/chatClient.js');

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
  chat.on(TWITCH_CHAT_EVENTS.MESSAGE, (payload) => {
    received = payload;
  });

  await chat.connect({
    channel: 'StateOfReason',
    credentials: {
      token: 'test-token',
      identity: { login: 'sorbot' }
    },
    clientFactory: async () => fakeTmiClient
  });

  fakeTmiClient.emit(
    'chat',
    '#stateofreason',
    {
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
    },
    'Hello Kappa',
    false
  );

  assert.ok(received, 'A Twitch chat message should be normalized');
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
    fakeTmiClient.emit(
      'chat',
      '#stateofreason',
      {
        username: 'viewer',
        'display-name': 'Viewer',
        badges: {},
        'badge-info': {},
        'user-id': '123456',
        'tmi-sent-ts': String(timestamp)
      },
      'No custom colour set',
      false
    );
  };

  emitUnassignedColorMessage(1700000000001);
  const fallbackColor = received.nameColor;
  assert.match(fallbackColor, /^#[0-9A-F]{6}$/, 'Users without a custom colour should receive a valid fallback colour');
  emitUnassignedColorMessage(1700000000002);
  assert.equal(received.nameColor, fallbackColor, 'Fallback username colours must be deterministic per account');
  assert.equal(received.event, 'message', 'Ordinary Twitch chat must remain a message event');

  chat.destroy();

  console.log('Twitch chat metadata: display names, name colours, badge versions, subscriber metadata and role flags pass');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

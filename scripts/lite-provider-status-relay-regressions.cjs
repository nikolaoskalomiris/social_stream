'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

(async () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'lite', 'utils', 'providerRuntimeStatus.js'),
    'utf8'
  );
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const {
    createProviderRuntimeStatusPayload,
    applyProviderRuntimeStatus
  } = await import(moduleUrl);

  const payload = createProviderRuntimeStatusPayload({
    senderId: 'activity-dock-owner',
    platform: 'youtube',
    state: 'error',
    meta: { message: 'YouTube chat transport failed', stack: 'must not be relayed' },
    timestamp: 12345
  });

  assert.deepEqual(payload, {
    type: 'sor-control',
    action: 'provider-state',
    senderId: 'activity-dock-owner',
    platform: 'youtube',
    state: 'error',
    timestamp: 12345,
    meta: { message: 'YouTube chat transport failed' }
  }, 'Provider status messages must contain only the safe UI state and short message.');

  assert.equal(createProviderRuntimeStatusPayload({
    senderId: 'owner',
    platform: 'tiktok',
    state: 'connected'
  }), null, 'Only the two shared provider connectors may publish mirrored state.');

  assert.equal(createProviderRuntimeStatusPayload({
    senderId: 'owner',
    platform: 'twitch',
    state: 'streaming'
  }), null, 'Unknown states must not enter the provider status relay.');

  const transitions = [];
  const capturePlugin = {
    state: 'idle',
    stateMeta: null,
    setState(state, meta) {
      // Mirror BasePlugin.setState(): production instances retain the new
      // state and metadata before notifying the status callback.
      this.state = state;
      this.stateMeta = meta || null;
      transitions.push({ state, meta });
    }
  };

  assert.equal(applyProviderRuntimeStatus(capturePlugin, payload, {
    expectedSenderId: 'another-dock',
    isOwner: false,
    isActivityPopoutView: false
  }), false, 'A status message from a non-owner must be ignored.');

  assert.equal(applyProviderRuntimeStatus(capturePlugin, payload, {
    expectedSenderId: 'activity-dock-owner',
    isOwner: true,
    isActivityPopoutView: false
  }), false, 'The active provider owner must not mirror a second dock over itself.');

  assert.equal(applyProviderRuntimeStatus(capturePlugin, payload, {
    expectedSenderId: 'activity-dock-owner',
    isOwner: false,
    isActivityPopoutView: false
  }), true, 'Capture must apply the status sent by the active provider owner.');

  assert.deepEqual(transitions, [{
    state: 'error',
    meta: { message: 'YouTube chat transport failed' }
  }]);

  assert.equal(applyProviderRuntimeStatus(capturePlugin, payload, {
    expectedSenderId: 'activity-dock-owner',
    isOwner: false,
    isActivityPopoutView: false
  }), true, 'A repeated state snapshot is still accepted.');
  assert.equal(transitions.length, 1,
    'An unchanged snapshot must not emit duplicate status callbacks or activity rows.');

  const twitchPayload = createProviderRuntimeStatusPayload({
    senderId: 'activity-dock-owner',
    platform: 'twitch',
    state: 'connected'
  });
  assert.equal(applyProviderRuntimeStatus(capturePlugin, twitchPayload, {
    expectedSenderId: 'activity-dock-owner'
  }), true, 'Twitch status must use the same validated relay path.');
  assert.deepEqual(transitions[1], { state: 'connected', meta: null });

  console.log('Provider status relay: owner validation, YouTube/Twitch states and safe metadata pass');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

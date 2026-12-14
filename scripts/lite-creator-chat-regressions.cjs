'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'scripts/sor-local-server.cjs'), 'utf8');
const youtube = fs.readFileSync(path.join(root, 'lite/plugins/youtubePlugin.js'), 'utf8');
const twitch = fs.readFileSync(path.join(root, 'lite/plugins/twitchPlugin.js'), 'utf8');
const chatClient = fs.readFileSync(path.join(root, 'providers/twitch/chatClient.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'lite/app.js'), 'utf8');
const basePlugin = fs.readFileSync(path.join(root, 'lite/plugins/basePlugin.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'lite/index.html'), 'utf8');

assert.ok(server.includes('https://www.googleapis.com/auth/youtube.force-ssl'),
  'Local YouTube OAuth must request permission to send live-chat messages');
assert.ok(server.includes("message.action === 'clear' || message.action === 'activity-log'") &&
  server.includes("['send-message', 'send-result', 'auth-updated', 'provider-signout'].includes(message.action)"),
  'The relay must replay Clear and Capture diagnostics but suppress stale creator commands');
assert.ok(app.includes("if (isActivityPopoutView && normalized.kind !== 'event')") &&
  app.includes("action: 'activity-log'") &&
  app.includes("if (payload.action === 'activity-log')"),
  'SoR CHAT must relay system/connection diagnostics to Capture instead of rendering them');
assert.ok(youtube.includes('async pollRecentSubscribers()') &&
  youtube.includes("this.publish(message, { note: 'New YouTube subscriber relayed' })") &&
  basePlugin.includes('this.onActivity({') &&
  app.includes('onActivity: addActivity') &&
  app.includes("if (publishToLocalRelay && normalized.kind === 'event'"),
  'YouTube follower notifications must use the regular Activity and local-relay event pipeline');
assert.ok(index.includes('placeholder="Type message..."') &&
  !index.includes('Message as your creator account'),
  'The creator composer must use the concise Type message placeholder');
assert.ok(youtube.includes("replace(/\\s*\\r?\\n\\s*/g, ' ')") &&
  twitch.includes("replace(/\\s*\\r?\\n\\s*/g, ' ')"),
  'Both provider adapters must flatten multiline drafts into a single chat message');
assert.ok(youtube.includes('youtube.googleapis.com/youtube/v3/liveChat/messages?part=snippet') &&
  youtube.includes("type: 'textMessageEvent'") &&
  youtube.includes('textMessageDetails: { messageText: text }'),
  'YouTube sender must insert a textMessageEvent into the active live chat');
assert.ok(youtube.includes('hasYouTubeChatSendScope') && youtube.includes('YOUTUBE_SEND_SCOPE'),
  'YouTube sender must check the granted write scope before sending');
assert.ok(twitch.includes("scopes.includes('chat:edit')") &&
  twitch.includes('this.chatClient.sendMessage(text'),
  'Twitch sender must require chat:edit and delegate to the connected IRC client');
assert.ok(twitch.includes('!payload.meta?.gifLabel'),
  'Twitch GIF labels must remain media metadata instead of appearing as chat text');
assert.ok(chatClient.includes('return state.client.say(`#${channel}`, message);'),
  'Twitch chat client must use the joined IRC channel when sending');
assert.ok(app.includes("action: 'send-message'") &&
  app.includes("action: 'send-result'") &&
  app.includes('processedCreatorSendIds'),
  'Creator commands must be relayed, deduplicated and report per-provider results');
assert.ok(app.includes("if (payload.action === 'send-result')") &&
  app.includes("plugin: 'creator-chat'") &&
  app.includes("entry.plugin === 'creator-chat'") &&
  app.includes("setCreatorComposerStatus('', 'idle')") &&
  app.includes("replace(/\\s+/g, ' ')") &&
  !app.includes("setCreatorComposerStatus(summary || 'Message delivery returned no result.'"),
  'Creator delivery outcomes must appear in Capture Activity, not remain in the CHAT composer footer');
assert.ok(app.includes('function claimProviderRuntimeLease()') &&
  app.includes('providerRuntimeLeaseHeartbeatMs') &&
  app.includes("if (!isActivityPopoutView) {\n    mountAllPlugins();") &&
  app.includes('restoreLocalAuth'),
  'SoR CHAT must be able to own the hidden provider runtime and auto-connect without mounting Capture controls');
assert.ok(app.includes("action: 'provider-signout'") &&
  app.includes("action: 'auth-updated'") &&
  app.includes("notifyProviderAuthUpdated('youtube')") &&
  app.includes("notifyProviderAuthUpdated('twitch')") &&
  app.includes("payload.platform === 'youtube' || payload.platform === 'twitch'") &&
  app.includes('refreshLocalProviderAuth') &&
  app.includes('plugin.signOut({ localOnly: true })') &&
  app.includes('if (!options.localOnly)') &&
  youtube.includes('signOut({ localOnly = false } = {})') &&
  twitch.includes('signOut({ localOnly = false } = {})'),
  'OAuth sign-out and completed reauthorization must synchronize locally without repeating the server token revoke');
assert.ok(app.includes("['youtube', 'twitch'].includes(plugin.id)") &&
  app.includes('needsProviderAuthorization'),
  'Only YouTube/Twitch reauthorization may bypass the provider runtime lease; other sources remain single-owner');

assert.ok(youtube.includes('isTransientApiError(error)') &&
  youtube.includes('handleTransientBroadcastDiscoveryError(error)') &&
  youtube.includes('schedulePollRetry(error, generation)') &&
  youtube.includes('getRetryAfterMs(response)'),
  'YouTube must retry transient discovery/poll failures with bounded backoff and Retry-After support');

console.log('Lite creator chat: provider sends, Capture-only diagnostics, composer placeholder and YouTube retry hooks pass');

import { DockMessenger } from './utils/dockMessenger.js';
import { LocalChatRelay } from './utils/localChatRelay.js';
import {
  createProviderRuntimeStatusPayload,
  applyProviderRuntimeStatus
} from './utils/providerRuntimeStatus.js';
import { storage } from './utils/storage.js';
import { randomSessionId, formatTime, safeHtml } from './utils/helpers.js';
import { EmoteManager } from './utils/emoteManager.js';
import { YoutubePlugin } from './plugins/youtubePlugin.js';

import { YoutubeStreamingPlugin } from './plugins/youtubeStreamingPlugin.js';
import { TwitchPlugin } from './plugins/twitchPlugin.js';
import { TikTokPlugin } from './plugins/tiktokPlugin.js';
import { FacebookPlugin } from './plugins/facebookPlugin.js';
import { FACEBOOK_ENABLED } from './features.js';

const overlayToggleDefs = [
  {
    key: 'sorTheme',
    id: 'session-opt-sor-theme',
    params: [
      'nooutline',
      'chroma=202124',
      'googlefont=Inter',
      'fontcolor=E8EDF4',
      'namecolor=C7D5E5',
      'fontweight=500',
      'nameweight=700'
    ]
  },
  { key: 'transparent', id: 'session-opt-transparent', params: ['transparent'] },
  { key: 'noavatar', id: 'session-opt-noavatar', params: ['noavatar'] },
  { key: 'reverse', id: 'session-opt-reverse', params: ['reverse'] }
];

const url = new URL(window.location.href);
const explicitSessionId = (url.searchParams.get('session') || '').trim();
// OAuth callbacks use the registered base URL. Restore this window's OBS view.
try {
  const callback = (url.searchParams.has('code') && url.searchParams.has('state')) ||
    (new URLSearchParams(url.hash.slice(1)).has('access_token') && new URLSearchParams(url.hash.slice(1)).has('state'));
  const savedView = sessionStorage.getItem('ssn-lite-obs-return-view');
  if (callback && !url.searchParams.has('view') && ['dock', 'overlay'].includes(savedView)) {
    url.searchParams.set('view', savedView);
    history.replaceState(null, '', url.toString());
  }
  if (['dock', 'overlay'].includes(url.searchParams.get('view'))) {
    sessionStorage.setItem('ssn-lite-obs-return-view', url.searchParams.get('view'));
  } else {
    sessionStorage.removeItem('ssn-lite-obs-return-view');
  }
} catch (_) {}
const focusParam = (url.searchParams.get('focus') || '').trim().toLowerCase();
const liteViewParam = (url.searchParams.get('view') || url.searchParams.get('liteView') || '').trim().toLowerCase();
const isStandaloneOverlay = liteViewParam === 'overlay';
const isObsDockView = !isStandaloneOverlay && (liteViewParam === 'dock' || Boolean(window.obsstudio));
const hasOpener = typeof window !== 'undefined' && Boolean(window.opener);
const isActivityPopoutView = liteViewParam === 'activity' || (!liteViewParam && focusParam === 'activity' && hasOpener);

const elements = {
  sessionInput: document.getElementById('session-id'),
  sessionUrl: document.getElementById('session-url'),
  quickStart: document.getElementById('quick-start'),
  sessionApply: document.getElementById('session-apply'),
  sessionCopy: document.getElementById('session-copy'),
  sessionTest: document.getElementById('session-test'),
  sessionToggle: document.getElementById('session-options-toggle'),
  sessionAdvanced: document.getElementById('session-advanced'),
  sessionIndicator: document.getElementById('session-indicator'),
  sessionOpen: document.getElementById('session-open'),
  sessionStatus: document.getElementById('session-status'),
  sourceList: document.getElementById('source-list'),
  activitySection: document.getElementById('activity'),
  activityLog: document.getElementById('activity-log'),
  activityClear: document.getElementById('activity-clear'),
  activityFullscreen: document.getElementById('activity-fullscreen'),
  activityFilterDonations: document.getElementById('activity-filter-donations'),
  activityToggleTts: document.getElementById('activity-toggle-tts'),
  activityMenuToggle: document.getElementById('activity-menu-toggle'),
  activityMenu: document.getElementById('activity-menu'),
  activityPopout: document.getElementById('activity-popout'),
  chatComposer: document.getElementById('chat-composer'),
  chatComposerInput: document.getElementById('chat-composer-input'),
  chatComposerStatus: document.getElementById('chat-composer-status'),
  chatEmojiToggle: document.getElementById('chat-emoji-toggle'),
  chatEmojiPicker: document.getElementById('chat-emoji-picker'),
  chatSendYoutube: document.getElementById('chat-send-youtube'),
  chatSendTwitch: document.getElementById('chat-send-twitch'),
  dockFrame: document.getElementById('dock-relay'),
  mobileNavButtons: Array.from(document.querySelectorAll('[data-mobile-nav-target]'))
};

if (isObsDockView) {
  applyObsDockLayout();
}

if (isActivityPopoutView) {
  applyActivityPopoutLayout();
}

const overlayToggleInputs = overlayToggleDefs.reduce((acc, def) => {
  acc[def.key] = document.getElementById(def.id);
  return acc;
}, {});

const sessionKey = 'session.currentId';
const overlayToggleStorageKey = 'session.overlayOptions';
const youtubeStreamingStorageKey = 'youtube.useStreaming';
const debugPreferenceKey = 'debug.enabled';
const activityLimit = 80;

const overlayToggleDefaults = overlayToggleDefs.reduce((acc, def) => {
  acc[def.key] = def.key === 'sorTheme';
  return acc;
}, {});

let overlayToggleState = { ...overlayToggleDefaults };
const storedOverlayToggleState = storage.get(overlayToggleStorageKey, null);
if (storedOverlayToggleState && typeof storedOverlayToggleState === 'object' && !Array.isArray(storedOverlayToggleState)) {
  overlayToggleState = { ...overlayToggleState, ...storedOverlayToggleState };
}


let youtubeStreamingEnabled = storage.get(youtubeStreamingStorageKey, null);
if (youtubeStreamingEnabled === null) {
  youtubeStreamingEnabled = !storage.get(sessionKey, '') && !storage.get('youtube.token', null);
  storage.set(youtubeStreamingStorageKey, youtubeStreamingEnabled);
}

const debugParam = url.searchParams.get('debug');
const storedDebugPreference = storage.get(debugPreferenceKey, null);
const debugEnabled = (() => {
  if (debugParam !== null) {
    const normalized = (debugParam || '').trim().toLowerCase();
    if (!normalized) {
      storage.set(debugPreferenceKey, true);
      return true;
    }
    const next = !['0', 'false', 'off', 'no'].includes(normalized);
    storage.set(debugPreferenceKey, next);
    return next;
  }
  if (typeof storedDebugPreference === 'boolean') {
    return storedDebugPreference;
  }
  return false;
})();
if (debugEnabled) {
  console.info('Social Stream Lite debug logging enabled. Add ?debug=0 to the URL or call window.SocialStreamLiteDebug.disable() to turn it off.');
} else {
  console.info('Social Stream Lite debug logging disabled. Add ?debug=1 to the URL or call window.SocialStreamLiteDebug.enable() to turn it on.');
}

window.SocialStreamLiteDebug = Object.freeze({
  enable() {
    storage.set(debugPreferenceKey, true);
    const next = new URL(window.location.href);
    next.searchParams.set('debug', '1');
    window.location.assign(next.toString());
  },
  disable() {
    storage.set(debugPreferenceKey, false);
    const next = new URL(window.location.href);
    next.searchParams.set('debug', '0');
    window.location.assign(next.toString());
  },
  clear() {
    storage.remove(debugPreferenceKey);
    const next = new URL(window.location.href);
    next.searchParams.delete('debug');
    window.location.assign(next.toString());
  },
  status() {
    return {
      param: new URL(window.location.href).searchParams.get('debug'),
      stored: storage.get(debugPreferenceKey, null),
      active: debugEnabled
    };
  }
});

const messenger = isStandaloneOverlay ? {
  ready: true,
  sessionId: null,
  getSessionId() { return this.sessionId; },
  setSessionId(value) { this.sessionId = value; },
  send(message) { handleRelayMessage(message); },
  sendDelete(message) {
    for (let i = activityEntries.length - 1; i >= 0; i--) {
      const entry = activityEntries[i];
      if (entry.payload?.type === message.type && String(entry.payload.id) === String(message.id)) {
        activityEntries.splice(i, 1);
        activityById.delete(entry.id);
      }
    }
    renderActivity();
  }
} : new DockMessenger(elements.dockFrame, {
  debug: debugEnabled,
  onDebug: debugEnabled ? addActivity : null,
  onMessage: ({ message }) => handleRelayMessage(message)
});
const localChatRelay = new LocalChatRelay({
  onMessage: message => handleRelayMessage(message),
  onStatus: ({ state, label }) => {
    if (!isActivityPopoutView) return;
    const status = document.getElementById('chat-relay-status');
    if (!status) return;
    status.hidden = false;
    status.dataset.state = state || 'connecting';
    status.textContent = label || 'Connecting to local relay';
    status.title = label || 'Connecting to local relay';
    const sendButton = document.getElementById('chat-composer-send');
    if (sendButton) sendButton.disabled = state !== 'connected';
  }
});
const emotes = new EmoteManager();
let plugins = [];

const pluginMap = new Map();
const providerRuntimeLeaseKey = 'providerRuntimeLease.v1';
const providerRuntimeLeaseTtlMs = 15000;
const providerRuntimeLeaseHeartbeatMs = 4000;
const providerRuntimeOwnerId = `sor-${Date.now()}-${Math.random().toString(36).slice(2)}`;
let providerRuntimeOwned = false;
let providerRuntimeLeaseTimer = null;
let providerRuntimeClaiming = false;
let applyingRemoteProviderStatus = false;
const processedCreatorSendIds = new Set();
const pendingCreatorSendIds = new Set();
let creatorSendCounter = 0;
const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function getProviderRuntimeLease() {
  const lease = storage.get(providerRuntimeLeaseKey, null);
  return lease && typeof lease === 'object' ? lease : null;
}

async function claimProviderRuntimeLease() {
  if (isStandaloneOverlay || providerRuntimeClaiming) return false;
  if (providerRuntimeOwned) return true;
  const current = getProviderRuntimeLease();
  if (current && current.expiresAt > Date.now() && current.ownerId !== providerRuntimeOwnerId) return false;
  providerRuntimeClaiming = true;
  try {
    storage.set(providerRuntimeLeaseKey, {
      ownerId: providerRuntimeOwnerId,
      view: isActivityPopoutView ? 'activity' : 'capture',
      expiresAt: Date.now() + providerRuntimeLeaseTtlMs
    });
    await new Promise(resolve => window.setTimeout(resolve, 125));
    providerRuntimeOwned = getProviderRuntimeLease()?.ownerId === providerRuntimeOwnerId;
    return providerRuntimeOwned;
  } finally {
    providerRuntimeClaiming = false;
  }
}

function publishProviderRuntimeStatus(platform, state, meta = null) {
  if (!providerRuntimeOwned) return;
  const payload = createProviderRuntimeStatusPayload({
    senderId: providerRuntimeOwnerId,
    platform,
    state,
    meta,
    timestamp: Date.now()
  });
  if (payload) void localChatRelay.publish(payload);
}

function publishProviderRuntimeStateSnapshot() {
  if (!providerRuntimeOwned) return;
  ['youtube', 'twitch'].forEach(platform => {
    const plugin = pluginMap.get(platform);
    if (plugin) publishProviderRuntimeStatus(platform, plugin.state, plugin.stateMeta);
  });
}

function requestProviderRuntimeStateSnapshot() {
  if (
    isStandaloneOverlay ||
    isActivityPopoutView ||
    providerRuntimeOwned ||
    !messenger.getSessionId()
  ) {
    return;
  }
  void localChatRelay.publish({
    type: 'sor-control',
    action: 'provider-state-request',
    senderId: providerRuntimeOwnerId,
    timestamp: Date.now()
  });
}

function handleProviderStatusChange({ kind = 'debug', plugin, state, meta }) {
  if (applyingRemoteProviderStatus) return;
  addActivity({
    kind,
    plugin,
    message: `Status changed: ${state}`,
    timestamp: Date.now()
  });
  if (providerRuntimeOwned && (plugin === 'youtube' || plugin === 'twitch')) {
    publishProviderRuntimeStatus(plugin, state, meta);
  }
}

function releaseProviderRuntimeLease() {
  if (getProviderRuntimeLease()?.ownerId === providerRuntimeOwnerId) storage.remove(providerRuntimeLeaseKey);
  providerRuntimeOwned = false;
}

function startProviderRuntimeLeaseMonitor() {
  if (isStandaloneOverlay || providerRuntimeLeaseTimer) return;
  providerRuntimeLeaseTimer = window.setInterval(async () => {
    const current = getProviderRuntimeLease();
    if (providerRuntimeOwned) {
      if (current?.ownerId === providerRuntimeOwnerId) {
        storage.set(providerRuntimeLeaseKey, { ...current, expiresAt: Date.now() + providerRuntimeLeaseTtlMs });
        return;
      }
      plugins.forEach(plugin => { if (plugin.state !== 'idle') plugin.handleDisconnect(); });
      providerRuntimeOwned = false;
      return;
    }
    if (!current || current.expiresAt <= Date.now()) {
      if (await claimProviderRuntimeLease() && messenger.getSessionId()) {
        notifyPluginsOfSession(messenger.getSessionId());
        publishProviderRuntimeStateSnapshot();
      }
    } else if (!providerRuntimeOwned) {
      // The other dock may own the providers. Re-request a status snapshot
      // until the owner's relay is available; ongoing transitions arrive
      // through provider-state messages.
      requestProviderRuntimeStateSnapshot();
    }
  }, providerRuntimeLeaseHeartbeatMs);
}

function guardPluginRuntimeControls(plugin) {
  if (plugin.__sorRuntimeControlsWrapped) return;
  plugin.__sorRuntimeControlsWrapped = true;

  const connect = plugin.handleConnect.bind(plugin);
  plugin.handleConnect = () => {
    const needsProviderAuthorization = ['youtube', 'twitch'].includes(plugin.id) &&
      typeof plugin.isTokenValid === 'function' && !plugin.isTokenValid();
    // Allow sign-in/reauthorization from Capture even when CHAT currently owns
    // the provider runtime, but never let unrelated sources bypass the lease.
    if (needsProviderAuthorization || isStandaloneOverlay || providerRuntimeOwned) return connect();
    void claimProviderRuntimeLease().then(claimed => {
      if (claimed) connect();
      else updateSessionStatus('The other SoR dock is managing the live chat connection.', 'info');
    });
  };

  const disconnect = plugin.handleDisconnect.bind(plugin);
  plugin.handleDisconnect = () => {
    if (isStandaloneOverlay || providerRuntimeOwned) disconnect();
    else updateSessionStatus('The other SoR dock is managing the live chat connection.', 'info');
  };

  if (typeof plugin.signOut === 'function') {
    const signOut = plugin.signOut.bind(plugin);
    plugin.signOut = (options = {}) => {
      const result = signOut(options);
      if (!options.localOnly) {
        localChatRelay.publish({
          type: 'sor-control',
          action: 'provider-signout',
          platform: plugin.id,
          senderId: providerRuntimeOwnerId,
          id: `provider-signout-${plugin.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          timestamp: Date.now()
        });
      }
      return result;
    };
  }
}

function debugActivityTrace(label, detail) {
  if (!debugEnabled) {
    return;
  }
  if (detail !== undefined) {
    console.info(`[Lite] ${label}`, detail);
  } else {
    console.info(`[Lite] ${label}`);
  }
}

function sanitizePayloadForDebug(payload) {
  if (!debugEnabled) {
    return payload;
  }
  if (!payload || typeof payload !== 'object') {
    return payload;
  }
  if (Array.isArray(payload)) {
    return payload.map((item) => sanitizePayloadForDebug(item));
  }
  const snapshot = { ...payload };
  if (Object.prototype.hasOwnProperty.call(snapshot, 'raw')) {
    snapshot.raw = '[omitted in debug log]';
  }
  if (snapshot.payload && typeof snapshot.payload === 'object') {
    snapshot.payload = sanitizePayloadForDebug(snapshot.payload);
  }
  if (snapshot.detail && typeof snapshot.detail === 'object') {
    snapshot.detail = sanitizePayloadForDebug(snapshot.detail);
  }
  return snapshot;
}

function snapshotActivityEntryForDebug(entry) {
  if (!debugEnabled) {
    return entry;
  }
  if (!entry || typeof entry !== 'object') {
    return entry;
  }
  if (Array.isArray(entry)) {
    return entry.map((item) => snapshotActivityEntryForDebug(item));
  }
  const snapshot = { ...entry };
  if (snapshot.payload && typeof snapshot.payload === 'object') {
    snapshot.payload = sanitizePayloadForDebug(snapshot.payload);
  }
  if (snapshot.detail && typeof snapshot.detail === 'object') {
    snapshot.detail = sanitizePayloadForDebug(snapshot.detail);
  }
  return snapshot;
}

const testMessagePresets = [
  () => ({
    type: 'youtube',
    chatname: 'Friendly Viewer',
    chatmessage: 'Thanks for keeping the stream fun tonight!',
    chatimg: '',
    chatbadges: []
  }),
  () => ({
    type: 'youtube',
    chatname: 'Generous Donor',
    chatmessage: 'hi doctor I unsubscribe on all your Youtubers old friends.they women',
    chatimg: 'https://yt4.ggpht.com/ytc/AIdro_lasYSs3mDnqKHgeUiaEgd69ZZBlwVe12Jmyv3DBtWMviA=s256-c-k-c0x00ffffff-no-rj',
    hasDonation: 'US$5.00',
    sourceName: 'DrDisRespect',
    sourceImg: 'https://yt3.ggpht.com/_0_SuenjzMocr2OTOHbGjEin5FcHOy-vRroLcEZtj0WfUMEQXVQqbtEuRaa-tIewyjbAkffR=s88-c-k-c0x00ffffff-no-rj',
    title: 'DONATION'
  }),
  () => ({
    type: 'youtube',
    chatname: 'Helpful Person',
    chatmessage: 'Appreciate the stream! Have a coffee on me ☕',
    chatimg: '',
    hasDonation: '$5.00',
    donationAmount: '$5.00',
    donationCurrency: 'USD'
  }),
  () => ({
    type: 'youtube',
    chatname: 'Longtime Member',
    nameColor: '#107516',
    chatbadges: ['https://yt3.ggpht.com/OIRwLP2qDr_Xgwr0qn2JBs-ZDDmy12_-DQ1LCKF-iFYE8DewzfcRWjGZy0FQ9n2DtxzpXp3e=s32-c-k'],
    chatmessage: '@Shredda HAHAHAH',
    chatimg: 'https://yt4.ggpht.com/XgKdw8fR3PAQpBoilC3V02G0ovthMxU6xaTVF3_iVr7x7XWmqBzTNeVws1yXRpTXucgpnDHniHE=s256-c-k-c0x00ffffff-no-rj',
    membership: 'MEMBERSHIP',
    sourceName: 'DrDisRespect',
    sourceImg: 'https://yt3.ggpht.com/_0_SuenjzMocr2OTOHbGjEin5FcHOy-vRroLcEZtj0WfUMEQXVQqbtEuRaa-tIewyjbAkffR=s88-c-k-c0x00ffffff-no-rj'
  }),
  () => ({
    type: 'youtube',
    chatname: 'Green Monkey',
    nameColor: '#107516',
    chatbadges: ['https://yt3.ggpht.com/VmHr8SQigQsXa4xw7pZLzxnzaOoWY8aLqBUdD0ohSTQZYA5n3ZeODIA6h9OkxN4UupD-xMGAQw=s32-c-k'],
    chatmessage: '<img class="regular-emote" src="https://yt3.ggpht.com/mOH-VvA-bB3wVX1xm0QpO61O9aqHJvpzrciu6kX_PdYCasFevfeDINFTn0yw5EvkSeysj_AzuA=w48-h48-c-k-nd" alt="stare" title="stare"><img class="regular-emote" src="https://yt3.ggpht.com/mOH-VvA-bB3wVX1xm0QpO61O9aqHJvpzrciu6kX_PdYCasFevfeDINFTn0yw5EvkSeysj_AzuA=w48-h48-c-k-nd" alt="stare" title="stare"><img class="regular-emote" src="https://yt3.ggpht.com/mOH-VvA-bB3wVX1xm0QpO61O9aqHJvpzrciu6kX_PdYCasFevfeDINFTn0yw5EvkSeysj_AzuA=w48-h48-c-k-nd" alt="stare" title="stare">',
    chatimg: 'https://yt4.ggpht.com/tNDmCXDa_lp98-5guXBtMwuiRM-DLER44mcLbfOcguZjHffkHAMsmpimbyzjN7mBj7QH9XmiPA=s256-c-k-c0x00ffffff-no-rj',
    membership: 'MEMBERSHIP',
    sourceName: 'DrDisRespect',
    sourceImg: 'https://yt3.ggpht.com/_0_SuenjzMocr2OTOHbGjEin5FcHOy-vRroLcEZtj0WfUMEQXVQqbtEuRaa-tIewyjbAkffR=s88-c-k-c0x00ffffff-no-rj'
  }),
  () => ({
    type: 'youtube',
    chatname: 'Gift Giver',
    chatmessage: '<i>Sent 10 TheBurntPeanut gift memberships</i>',
    chatimg: 'https://yt4.ggpht.com/ytc/AIdro_n6ZBBa_3wssvZ-3uYejR-pYif7bZ3F-sJr33JSyktwwYCCLRkkFCHIjZW7Up1yAzVU4w=s256-c-k-c0x00ffffff-no-rj',
    hasDonation: '10 Gifted',
    donoValue: 50,
    membership: 'SPONSORSHIP',
    event: 'sponsorship',
    title: 'DONATION',
    sourceName: 'TheBurntPeanut',
    sourceImg: 'https://yt3.ggpht.com/VKb63ulooe-XLiGFOnqqQiPO-dUflrqgLioSyERPyuBTqQ4_m5H1_-9JfhtoM7_sPkYBqqKQjQ=s88-c-k-c0x00ffffff-no-rj'
  }),
  () => ({
    type: 'youtube',
    chatname: 'Gift Recipient',
    chatmessage: '<i>received a gift membership by Ali G</i>',
    chatimg: 'https://yt4.ggpht.com/471qNrf01DUBIQEQHh4Hlny3JXyawMroXqaOPzBmtrvUHhwiJ2L26LbFxAPOeNUpIvOHB4Y0_w=s256-c-k-c0x00ffffff-no-rj',
    event: 'giftredemption',
    sourceName: 'TheBurntPeanut',
    sourceImg: 'https://yt3.ggpht.com/VKb63ulooe-XLiGFOnqqQiPO-dUflrqgLioSyERPyuBTqQ4_m5H1_-9JfhtoM7_sPkYBqqKQjQ=s88-c-k-c0x00ffffff-no-rj'
  }),
  () => ({
    type: 'youtube',
    chatname: 'Board Member',
    nameColor: '#107516',
    chatbadges: ['https://yt3.ggpht.com/xMtfL2zCOJLIkmWzToUm1Ol_-_b0RhhC5UqxYHdO3UOflOSveKOADd1PD9PBWyNvpsVwNqxN8YM=s32-c-k'],
    chatmessage: 'thank you mr bungus for all the silly dreams',
    chatimg: 'https://yt4.ggpht.com/ytc/AIdro_lbsPbvnSYefsc_2CWUuszhQuD2YW4sx4fTSQUD0n8BNaS1=s256-c-k-c0x00ffffff-no-rj',
    membership: 'Bungulator Board Member',
    subtitle: '2 months',
    sourceName: 'TheBurntPeanut',
    sourceImg: 'https://yt3.ggpht.com/VKb63ulooe-XLiGFOnqqQiPO-dUflrqgLioSyERPyuBTqQ4_m5H1_-9JfhtoM7_sPkYBqqKQjQ=s88-c-k-c0x00ffffff-no-rj'
  }),
  () => ({
    type: 'youtube',
    chatname: 'Road Tripper',
    chatmessage: 'Thank you for providing prime content during prime gaming time while i drive home from a camping trip. Love u fatass',
    chatimg: 'https://yt4.ggpht.com/ytc/AIdro_kx7LRXG9JxEQPwGG5Y-3-amHKIcX2nDJF5PElO758mf4e-_81WiP_1aIdW3MoO0j1Pgg=s256-c-k-c0x00ffffff-no-rj',
    hasDonation: 'US$4.99',
    sourceName: 'TheBurntPeanut',
    sourceImg: 'https://yt3.ggpht.com/VKb63ulooe-XLiGFOnqqQiPO-dUflrqgLioSyERPyuBTqQ4_m5H1_-9JfhtoM7_sPkYBqqKQjQ=s88-c-k-c0x00ffffff-no-rj',
    title: 'DONATION'
  }),
  () => ({
    type: 'twitch',
    chatname: 'BobTheBuilder',
    chatmessage: 'Thanks for the stream! Here are some bits ✨',
    chatimg: 'https://static-cdn.jtvnw.net/jtv_user_pictures/52f459a5-7f13-4430-8684-b6b43d1e6bba-profile_image-50x50.png',
    badges: { moderator: '1' },
    chatbadges: ['https://socialstream.ninja/icons/announcement.png'],
    bits: 500,
    isModerator: true
  }),
  () => ({
    type: 'twitch',
    chatname: 'VDO.Ninja',
    chatmessage: '<img src="https://github.com/steveseguin/social_stream/raw/main/icons/icon-128.png" alt="icon"> 😁 🇨🇦 https://vdo.ninja/',
    chatimg: 'https://socialstream.ninja/media/sampleavatar.png',
    vip: true,
    chatbadges: ['https://socialstream.ninja/icons/bot.png', 'https://socialstream.ninja/icons/announcement.png']
  }),
];

const AVATAR_FALLBACK_SRC = '../unknown.png';

let lastTestMessageSignature = null;

const PLATFORM_ICON_MAP = {
  youtube: '../sources/images/youtube.png',
  youtubeshorts: '../sources/images/youtubeshorts.png',
  twitch: '../sources/images/twitch.png',
  tiktok: '../sources/images/tiktok.png',
  discord: '../sources/images/discord.png',
  facebook: '../sources/images/facebook.png',
  zoom: '../sources/images/zoom.png',
  slack: '../sources/images/slack.png',
  default: '../sources/images/default.png'
};

const PLATFORM_LABEL_MAP = {
  youtube: 'YouTube',
  youtubeshorts: 'YouTube Shorts',
  twitch: 'Twitch',
  tiktok: 'TikTok',
  discord: 'Discord',
  facebook: 'Facebook',
  zoom: 'Zoom',
  slack: 'Slack'
};

const BADGE_ROLE_META = {
  owner: { label: 'Channel owner', symbol: '♛' },
  moderator: { label: 'Moderator', symbol: '◆' },
  vip: { label: 'VIP', symbol: '♦' },
  subscriber: { label: 'Subscriber', symbol: '★' },
  member: { label: 'Channel member', symbol: '★' },
  founder: { label: 'Founder', symbol: '★' },
  verified: { label: 'Verified channel', symbol: '✓' },
  partner: { label: 'Partner', symbol: '✓' },
  turbo: { label: 'Turbo', symbol: 'ϟ' },
  bits: { label: 'Bits', symbol: '◆' },
  staff: { label: 'Staff', symbol: '◆' },
  admin: { label: 'Administrator', symbol: '◆' }
};

function normalizeBadgeRole(role) {
  const value = String(role || '').toLowerCase();
  if (value === 'broadcaster') return 'owner';
  if (value === 'mod') return 'moderator';
  if (value === 'sponsor') return 'member';
  return value;
}

const activityEntries = [];
const activityById = new Map();

const activityState = {
  filters: {
    donationsOnly: false
  },
  ttsEnabled: false,
  fallbackFullscreen: false,
  lastSpokenId: null
};

const speechSupported = 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
const donationsFilterKey = isStandaloneOverlay ? 'obs.overlay.donationsOnly' : 'activity.filter.donationsOnly';
const ttsEnabledKey = isStandaloneOverlay ? 'obs.overlay.tts' : 'activity.tts.enabled';

const ALLOWED_ACTIVITY_TAGS = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'br', 'span', 'small', 'code', 'img']);
const ALLOWED_ACTIVITY_ATTRS = {
  a: new Set(['href', 'target', 'rel', 'title']),
  img: new Set(['src', 'alt', 'title', 'class', 'loading', 'decoding']),
  span: new Set(['class']),
  b: new Set(['class']),
  strong: new Set(['class']),
  i: new Set(['class']),
  em: new Set(['class']),
  u: new Set(['class']),
  s: new Set(['class']),
  small: new Set(['class']),
  code: new Set(['class'])
};

function sanitizeRenderableUrl(value, { allowDataImage = false, allowRelative = false } = {}) {
  const raw = String(value || '').trim();
  if (!raw) {
    return '';
  }

  if (allowRelative && /^(?:\/|\.\/|\.\.\/)/.test(raw)) {
    return raw;
  }

  if (allowDataImage && /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i.test(raw)) {
    return raw.replace(/\s+/g, '');
  }

  try {
    const parsed = new URL(raw, window.location.href);
    const protocol = (parsed.protocol || '').toLowerCase();
    if (protocol === 'http:' || protocol === 'https:') {
      return parsed.href;
    }
  } catch (err) {
    return '';
  }
  return '';
}

function sanitizeClassValue(value) {
  if (!value) {
    return '';
  }
  return String(value)
    .split(/\s+/)
    .filter((token) => /^[a-z0-9_-]+$/i.test(token))
    .join(' ');
}

function sanitizeActivityHtml(input) {
  if (input === null || input === undefined) {
    return '';
  }
  const html = String(input);
  if (!html.trim()) {
    return '';
  }

  const template = document.createElement('template');
  template.innerHTML = html;

  const sanitizeNode = (root) => {
    const children = Array.from(root.childNodes);
    children.forEach((node) => {
      if (node.nodeType === Node.COMMENT_NODE) {
        node.remove();
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return;
      }

      const tag = node.tagName.toLowerCase();
      if (!ALLOWED_ACTIVITY_TAGS.has(tag)) {
        const replacement = document.createTextNode(node.textContent || '');
        node.replaceWith(replacement);
        return;
      }

      const allowedAttrs = ALLOWED_ACTIVITY_ATTRS[tag] || new Set();
      Array.from(node.attributes).forEach((attr) => {
        const name = attr.name.toLowerCase();
        const value = attr.value || '';

        if (!allowedAttrs.has(name) || name.startsWith('on') || name === 'style' || name === 'srcdoc') {
          node.removeAttribute(attr.name);
          return;
        }

        if (name === 'href') {
          const safeHref = sanitizeRenderableUrl(value, { allowRelative: true });
          if (!safeHref) {
            node.removeAttribute('href');
          } else {
            node.setAttribute('href', safeHref);
          }
          return;
        }

        if (name === 'src') {
          const safeSrc = sanitizeRenderableUrl(value, { allowDataImage: true, allowRelative: true });
          if (!safeSrc) {
            node.removeAttribute('src');
          } else {
            node.setAttribute('src', safeSrc);
          }
          return;
        }

        if (name === 'target') {
          const normalizedTarget = value.toLowerCase();
          node.setAttribute('target', normalizedTarget === '_blank' ? '_blank' : '_self');
          return;
        }

        if (name === 'class') {
          const safeClass = sanitizeClassValue(value);
          if (safeClass) {
            node.setAttribute('class', safeClass);
          } else {
            node.removeAttribute('class');
          }
          return;
        }

        if (name === 'loading') {
          const normalizedLoading = value.toLowerCase();
          if (!['lazy', 'eager', 'auto'].includes(normalizedLoading)) {
            node.removeAttribute('loading');
          }
          return;
        }

        if (name === 'decoding') {
          const normalizedDecoding = value.toLowerCase();
          if (!['sync', 'async', 'auto'].includes(normalizedDecoding)) {
            node.removeAttribute('decoding');
          }
        }
      });

      if (tag === 'a') {
        const target = (node.getAttribute('target') || '').toLowerCase();
        if (target === '_blank') {
          node.setAttribute('rel', 'noopener noreferrer');
        } else {
          node.removeAttribute('rel');
        }
      }

      if (tag === 'img' && !node.getAttribute('src')) {
        node.remove();
        return;
      }

      sanitizeNode(node);
    });
  };

  sanitizeNode(template.content);
  return template.innerHTML;
}

function updateSessionStatus(message, tone = 'info', { html = false } = {}) {
  const target = elements.sessionStatus;
  if (!target) return;
  if (!message) {
    target.hidden = true;
    target.removeAttribute('data-tone');
    target.innerHTML = '';
    return;
  }

  target.hidden = false;
  if (html) {
    target.innerHTML = message;
  } else {
    target.textContent = message;
  }
  target.dataset.tone = tone;
}

function sessionUrl(sessionId, toggleState = overlayToggleState) {
  if (!sessionId) {
    return '#';
  }
  const url = new URL('../dock.html', window.location.href);
  url.searchParams.set('session', sessionId);
  url.searchParams.set('compact', "");
  url.searchParams.set('hidemenu', "");
  url.searchParams.set('hideshadow', "");
  url.searchParams.set('nomemberhighlight', "");
  url.searchParams.set('unhighlight', "");
  url.searchParams.set('nodonohighlight', "");
  url.searchParams.set('notime', "");
  url.searchParams.set('color', "");
  if (toggleState) {
    overlayToggleDefs.forEach(({ key, params }) => {
      if (toggleState[key]) {
        params.forEach((entry) => {
          if (!entry) {
            return;
          }
          const [name, value = ''] = entry.split('=');
          url.searchParams.set(name, value);
        });
      }
    });
  }
  if (toggleState?.transparent) {
    // A transparent overlay takes precedence over the SoR solid background.
    url.searchParams.delete('chroma');
  }
  return url.toString();
}

function updateSessionLink(sessionId) {
  if (!elements.sessionOpen) {
    return;
  }
  const effectiveSession = sessionId || messenger.getSessionId() || (elements.sessionInput?.value || '').trim();
  if (!effectiveSession) {
    elements.sessionOpen.href = '#';
    delete elements.sessionOpen.dataset.sessionId;
    return;
  }
  const dockLink = sessionUrl(effectiveSession);
  if (elements.sessionUrl) elements.sessionUrl.value = dockLink;
  elements.sessionOpen.href = dockLink;
  elements.sessionOpen.dataset.sessionId = effectiveSession;
  const dockLinks = [
    { fieldId: 'obs-dock-url', view: 'dock', includeSession: true },
    { fieldId: 'obs-chat-url', view: 'activity', includeSession: true },
    { fieldId: 'obs-overlay-url', view: 'overlay', includeSession: false }
  ];
  dockLinks.forEach(({ fieldId, view, includeSession }) => {
    const field = document.getElementById(fieldId);
    if (!field) return;
    const link = new URL('./index.html', window.location.href);
    link.searchParams.set('view', view);
    if (includeSession) link.searchParams.set('session', effectiveSession);
    field.value = link.toString();
  });
}

function handleOverlayToggleChange(key, checked) {
  overlayToggleState = { ...overlayToggleState, [key]: Boolean(checked) };
  storage.set(overlayToggleStorageKey, overlayToggleState);
  updateSessionLink();
}

function initOverlayToggleControls() {
  overlayToggleDefs.forEach(({ key }) => {
    const input = overlayToggleInputs[key];
    if (!input) {
      return;
    }
    input.checked = Boolean(overlayToggleState[key]);
    input.addEventListener('change', (event) => {
      handleOverlayToggleChange(key, event?.target?.checked);
    });
  });
}

function setSessionIndicator(state, label) {
  const indicator = elements.sessionIndicator;
  if (!indicator) return;
  indicator.dataset.state = state || 'idle';
  indicator.title = label || `Session ${state || 'idle'}`;
  const sr = indicator.querySelector('.sr-only');
  if (sr) {
    sr.textContent = label || `Session ${state || 'idle'}`;
  }
}

function startSession(sessionId) {
  let value = (sessionId || elements.sessionInput.value || '').trim();
  if (!value) {
    value = randomSessionId();
    if (elements.sessionInput) {
      elements.sessionInput.value = value;
    }
  }

  const previous = messenger.getSessionId();

  storage.set(sessionKey, value);
  messenger.setSessionId(value);
  localChatRelay.setSessionId(value, { mode: isStandaloneOverlay ? 'off' : 'duplex' });
  elements.sessionInput.value = value;

  if (elements.sessionTest) {
    elements.sessionTest.disabled = !value;
  }

  updateSessionLink(value);

  setSessionIndicator('ready', 'Overlay link ready');
  updateSessionStatus(previous && previous !== value ? 'Session changed. Copy the updated overlay URL into your browser source.' : 'Overlay link ready. Connect a source below, or send a test message.');

  const sessionChanged = !previous || previous !== value;

  if (sessionChanged && !isActivityPopoutView) {
    addActivity({
      plugin: 'system',
      message: `Session set to ${safeHtml(value)}`,
      timestamp: Date.now()
    });
  }

  if (sessionChanged) {
    notifyPluginsOfSession(value);
  }
  if (providerRuntimeOwned) {
    publishProviderRuntimeStateSnapshot();
  } else {
    requestProviderRuntimeStateSnapshot();
  }
}

function handleCopyLink() {
  const sessionId = messenger.getSessionId() || (elements.sessionInput.value || '').trim();
  if (!sessionId) {
    updateSessionStatus('Start a session before copying the dock link.', 'warn');
    return;
  }
  const url = sessionUrl(sessionId);
  const safeLink = safeHtml(url);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url)
      .then(() => {
        updateSessionStatus(
          `Dock link copied. <a href="${safeLink}" target="_blank" rel="noopener">Open dock overlay</a>.`,
          'success',
          { html: true }
        );
      })
      .catch(() => {
        elements.sessionUrl?.focus();
        elements.sessionUrl?.select();
        updateSessionStatus(
          `Clipboard copy failed. Use this link instead: <a href="${safeLink}" target="_blank" rel="noopener">${safeLink}</a>`,
          'warn',
          { html: true }
        );
      });
  } else {
    elements.sessionUrl?.focus();
    elements.sessionUrl?.select();
    updateSessionStatus(
      `Copy this link manually: <a href="${safeLink}" target="_blank" rel="noopener">${safeLink}</a>`,
      'info',
      { html: true }
    );
  }
}

function addActivity(entry, { publishToLocalRelay = true } = {}) {
  const normalized = normalizeActivityEntry(entry);
  if (!normalized) {
    debugActivityTrace('Activity entry dropped', { entry: snapshotActivityEntryForDebug(entry) });
    return;
  }

  debugActivityTrace('Activity entry accepted', snapshotActivityEntryForDebug(normalized));

  // SoR CHAT is a message display, not a second diagnostics console. When it
  // owns the provider runtime, relay non-chat activity back to Capture only.
  if (isActivityPopoutView && normalized.kind !== 'event') {
    if (publishToLocalRelay && messenger.getSessionId()) {
      localChatRelay.publish({
        type: 'sor-control',
        action: 'activity-log',
        senderId: providerRuntimeOwnerId,
        entry: {
          id: normalized.id,
          kind: normalized.kind,
          plugin: normalized.plugin,
          timestamp: normalized.timestamp,
          message: normalized.message
        },
        timestamp: normalized.timestamp || Date.now()
      });
    }
    return;
  }

  if (normalized.id && activityById.has(normalized.id)) {
    const existingIndex = activityEntries.findIndex((item) => item.id === normalized.id);
    if (existingIndex >= 0) {
      activityEntries.splice(existingIndex, 1);
    }
  }

  activityEntries.unshift(normalized);
  if (normalized.id) {
    activityById.set(normalized.id, normalized);
  }

  while (activityEntries.length > activityLimit) {
    const removed = activityEntries.pop();
    if (removed && removed.id) {
      activityById.delete(removed.id);
    }
  }

  renderActivity();

  if (publishToLocalRelay && normalized.kind === 'event' && !isStandaloneOverlay) {
    localChatRelay.publish(normalized.payload);
  }

  if (normalized.kind === 'event') {
    maybeSpeak(normalized);
  }
}

function normalizeActivityEntry(entry) {
  if (!entry) {
    debugActivityTrace('normalizeActivityEntry: empty entry', entry);
    return null;
  }

  const timestamp = entry.timestamp || Date.now();
  const kind = entry.kind || inferEntryKind(entry);

  if (kind === 'event') {
    const payload = entry.payload || entry.messageData || entry.detail || entry;
    if (!payload || typeof payload !== 'object') {
      debugActivityTrace('normalizeActivityEntry: invalid event payload', { entry: snapshotActivityEntryForDebug(entry) });
      return null;
    }
    if (!debugEnabled && !isDisplayableMessage(payload)) {
      return null;
    }
    if (debugEnabled && !isDisplayableMessage(payload)) {
      debugActivityTrace(
        'normalizeActivityEntry: payload filtered (not displayable)',
        { entry: snapshotActivityEntryForDebug(entry), payload: sanitizePayloadForDebug(payload) }
      );
      return null;
    }

    const id = entry.id || payload.id || `event-${timestamp}-${Math.floor(Math.random() * 1000)}`;
    const normalizedPayload = { ...payload };
    normalizedPayload.id = normalizedPayload.id || id;
    if (!normalizedPayload.timestamp) {
      normalizedPayload.timestamp = timestamp;
    }

    return {
      id,
      kind: 'event',
      plugin: normalizePlugin(entry.plugin, normalizedPayload.type),
      timestamp,
      payload: normalizedPayload
    };
  }

  const message = entry.message || '';
  const detail = entry.detail;
  const isDebugEntry = kind === 'debug' || (message && message.includes('[debug]'));

  const entryKind = isDebugEntry ? 'debug' : (kind === 'error' ? 'error' : 'status');

  if (!debugEnabled && entryKind === 'debug') {
    return null;
  }
  if (!debugEnabled && entryKind === 'status' && entry.plugin !== 'creator-chat') {
    return null;
  }

  if (entryKind === 'debug' && debugEnabled) {
    debugActivityTrace('normalizeActivityEntry: debug entry accepted', { entry: snapshotActivityEntryForDebug(entry) });
  }

  const id = entry.id || `log-${timestamp}-${Math.floor(Math.random() * 1000)}`;
  return {
    id,
    kind: entryKind,
    plugin: entry.plugin || 'system',
    timestamp,
    message,
    detail
  };
}

function inferEntryKind(entry) {
  if (!entry) {
    return 'status';
  }
  if (entry.kind) {
    return entry.kind;
  }
  if (entry.payload || entry.messageData) {
    return 'event';
  }
  if (entry.message && entry.message.includes('[debug]')) {
    return 'debug';
  }
  return 'status';
}

function normalizePlugin(plugin, type) {
  if (plugin) {
    return plugin;
  }
  if (type) {
    return String(type).toLowerCase();
  }
  return 'system';
}

function shouldDisplayEntry(entry) {
  if (!entry) {
    return false;
  }
  if (entry.kind === 'event') {
    if (activityState.filters.donationsOnly && !eventHasDonation(entry.payload)) {
      return false;
    }
    return true;
  }
  if (isStandaloneOverlay && !document.body.classList.contains('overlay-setup')) return false;
  if (entry.kind === 'error') {
    return true;
  }
  return debugEnabled || entry.plugin === 'creator-chat';
}

function renderActivity() {
  if (!elements.activityLog) return;
  const previousScrollTop = elements.activityLog.scrollTop;
  const wasFollowingBottom = isActivityPopoutView &&
    (elements.activityLog.scrollHeight - previousScrollTop - elements.activityLog.clientHeight <= 32);
  elements.activityLog.innerHTML = '';

  let visibleEntries = activityEntries.filter(shouldDisplayEntry);
  if (isActivityPopoutView) {
    visibleEntries = visibleEntries
      .map((entry, order) => ({ entry, order }))
      .sort((a, b) => (a.entry.timestamp - b.entry.timestamp) || (b.order - a.order))
      .map(({ entry }) => entry);
  }

  if (!visibleEntries.length) {
    if (isActivityPopoutView && !activityState.filters.donationsOnly) return;
    const empty = document.createElement('p');
    empty.className = 'activity-empty';
    empty.textContent = activityState.filters.donationsOnly
      ? 'No donations to show. Turn off Donations only to see all messages.'
      : isActivityPopoutView
        ? 'Waiting for chat messages. Keep SoR Capture open and a source connected.'
        : 'No messages yet. Connect a source or send a test message above.';
    elements.activityLog.appendChild(empty);
    if (isActivityPopoutView && wasFollowingBottom) {
      elements.activityLog.scrollTop = elements.activityLog.scrollHeight;
    }
    return;
  }

  const fragment = document.createDocumentFragment();
  visibleEntries.forEach((entry) => {
    if (entry.kind === 'event') {
      fragment.appendChild(buildActivityNode(entry));
    } else {
      fragment.appendChild(buildStatusNode(entry));
    }
  });

  elements.activityLog.appendChild(fragment);
  if (isActivityPopoutView) {
    elements.activityLog.scrollTop = wasFollowingBottom ? elements.activityLog.scrollHeight : previousScrollTop;
  }
}

function buildActivityNode(entry) {
  const payload = entry.payload || {};
  const platformIcon = getPlatformIcon(payload.type);
  const platformLabel = getPlatformLabel(payload.type);

  const card = document.createElement('article');
  card.className = 'activity-item';
  card.dataset.platform = (payload.type || 'unknown').toLowerCase();
  card.dataset.eventType = (payload.event || 'message').toLowerCase();

  if (payload.highlightColor) {
    card.style.setProperty('--activity-accent', payload.highlightColor);
  }

  const avatar = createAvatarNode(payload, platformIcon);
  card.appendChild(avatar);

  const body = document.createElement('div');
  body.className = 'activity-item__body';

  const meta = document.createElement('div');
  meta.className = 'activity-item__meta';

  const iconImg = document.createElement('img');
  iconImg.className = 'activity-item__platform-icon';
  iconImg.src = platformIcon;
  iconImg.alt = `${platformLabel} icon`;
  iconImg.loading = 'lazy';
  iconImg.decoding = 'async';
  meta.appendChild(iconImg);

  const platformSpan = document.createElement('span');
  platformSpan.className = 'activity-item__platform';
  platformSpan.textContent = platformLabel;
  meta.appendChild(platformSpan);

  const timeSpan = document.createElement('time');
  timeSpan.className = 'activity-item__time';
  timeSpan.dateTime = new Date(entry.timestamp).toISOString();
  timeSpan.textContent = formatTime(entry.timestamp);
  meta.appendChild(timeSpan);

  body.appendChild(meta);

  const headline = document.createElement('div');
  headline.className = 'activity-item__headline';

  const badgeContainer = renderBadgeElements(payload);
  if (badgeContainer) {
    headline.appendChild(badgeContainer);
  }

  const name = document.createElement('span');
  name.className = 'activity-item__name';
  name.textContent = payload.chatname || 'Unknown';
  if (payload.nameColor) {
    name.style.color = payload.nameColor;
  }
  headline.appendChild(name);

  body.appendChild(headline);

  if (payload.subtitle) {
    const subtitle = document.createElement('div');
    subtitle.className = 'activity-item__subtitle';
    subtitle.textContent = payload.subtitle;
    body.appendChild(subtitle);
  }

  const chips = buildChipRow(payload);
  if (chips) {
    body.appendChild(chips);
  }

  if (payload.chatmessage) {
    const messageEl = document.createElement('div');
    messageEl.className = 'activity-item__message';
    if (payload.textColor) {
      messageEl.style.color = payload.textColor;
    }
    if (payload.backgroundColor) {
      messageEl.style.background = payload.backgroundColor;
    }
    messageEl.innerHTML = sanitizeActivityHtml(payload.chatmessage);
    body.appendChild(messageEl);
  }

  if (payload.contentimg) {
    const safeMediaSrc = sanitizeRenderableUrl(payload.contentimg, { allowDataImage: true, allowRelative: true });
    if (safeMediaSrc) {
      const media = document.createElement('img');
      media.className = 'activity-item__media';
      media.src = safeMediaSrc;
      media.alt = payload.chatname ? `${payload.chatname} shared content` : 'Shared content';
      media.loading = 'lazy';
      media.decoding = 'async';
      body.appendChild(media);
    }
  }

  card.appendChild(body);
  return card;
}

function buildStatusNode(entry) {
  const row = document.createElement('div');
  const classes = ['activity-status'];
  if (entry.kind === 'error') {
    classes.push('activity-status--error');
    row.setAttribute('role', 'alert');
  } else if (entry.kind === 'debug') {
    classes.push('activity-status--debug');
  }
  row.className = classes.join(' ');

  const meta = document.createElement('div');
  meta.className = 'activity-status__meta';
  const pluginLabel = entry.plugin === 'creator-chat' ? 'Creator chat' : (entry.plugin || 'system');
  meta.textContent = `${formatTime(entry.timestamp)} · ${pluginLabel}`;
  row.appendChild(meta);

  const message = document.createElement('div');
  message.className = 'activity-status__message';
  message.textContent = entry.message || '';
  row.appendChild(message);

  return row;
}

function createAvatarNode(payload, fallbackIcon) {
  const wrapper = document.createElement('div');
  wrapper.className = 'activity-item__avatar';

  const safeAvatarSrc = sanitizeRenderableUrl(payload.chatimg, { allowDataImage: true, allowRelative: true });
  if (safeAvatarSrc) {
    const img = document.createElement('img');
    img.alt = payload.chatname ? `${payload.chatname} avatar` : 'Avatar';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.onerror = () => {
      img.onerror = null;
      wrapper.classList.add('activity-item__avatar--fallback');
      img.src = AVATAR_FALLBACK_SRC;
    };
    img.src = safeAvatarSrc;
    wrapper.appendChild(img);
    return wrapper;
  }

  const name = (payload.chatname || '').trim();
  if (name) {
    const initial = document.createElement('span');
    initial.className = 'activity-item__avatar-initial';
    initial.textContent = name[0].toUpperCase();
    wrapper.appendChild(initial);
    return wrapper;
  }

  const icon = document.createElement('img');
  icon.src = fallbackIcon;
  icon.alt = 'Platform';
  icon.loading = 'lazy';
  icon.decoding = 'async';
  wrapper.classList.add('activity-item__avatar--fallback');
  wrapper.appendChild(icon);
  return wrapper;
}

function renderBadgeElements(payload) {
  const nodes = [];
  const renderedRoles = new Set();
  const renderedSets = new Set();

  if (Array.isArray(payload.chatbadges)) {
    payload.chatbadges.forEach((badge) => {
      const node = createBadgeNode(badge);
      if (!node) return;
      nodes.push(node);
      if (badge?.type === 'role') renderedRoles.add(normalizeBadgeRole(badge.role));
      if (badge?.setId) renderedSets.add(String(badge.setId));
    });
  }

  const roleFlags = new Set();
  const addRole = (role) => {
    const normalized = normalizeBadgeRole(role);
    if (!BADGE_ROLE_META[normalized] || renderedRoles.has(normalized)) return;
    const aliases = normalized === 'owner'
      ? ['broadcaster']
      : normalized === 'member'
        ? ['subscriber', 'member', 'sponsor']
        : normalized === 'moderator'
          ? ['moderator', 'mod']
          : [normalized];
    if (payload.type === 'twitch' && aliases.some((setId) => renderedSets.has(setId))) return;
    roleFlags.add(normalized);
  };

  if (payload.badges && typeof payload.badges === 'object' && !Array.isArray(payload.badges)) {
    Object.entries(payload.badges).forEach(([flag, value]) => {
      if (value !== false && value !== null && value !== undefined && String(value) !== '0') addRole(flag);
    });
  }
  if (payload.isOwner) addRole('owner');
  if (payload.isModerator) addRole('moderator');
  if (payload.isVip) addRole('vip');
  if (payload.isSubscriber) addRole('subscriber');
  if (payload.isMember) addRole('member');
  if (payload.isVerified) addRole('verified');

  roleFlags.forEach((role) => {
    const node = createBadgeNode({ type: 'role', role });
    if (node) nodes.push(node);
  });

  if (!nodes.length) return null;

  const container = document.createElement('div');
  container.className = 'activity-item__badges';
  nodes.forEach((node) => container.appendChild(node));
  return container;
}

function createBadgeNode(badge) {
  if (!badge) {
    return null;
  }

  if (typeof badge === 'string') {
    const safeBadgeSrc = sanitizeRenderableUrl(badge, { allowDataImage: true, allowRelative: true });
    if (!safeBadgeSrc) {
      return null;
    }
    const img = document.createElement('img');
    img.className = 'activity-item__badge';
    img.src = safeBadgeSrc;
    img.alt = 'Badge';
    img.loading = 'lazy';
    img.decoding = 'async';
    return img;
  }

  if (typeof badge === 'object') {
    if (badge.type === 'role' && badge.role) {
      const role = normalizeBadgeRole(badge.role);
      const roleMeta = BADGE_ROLE_META[role];
      if (!roleMeta) return null;
      const marker = document.createElement('span');
      marker.className = `activity-item__badge-role activity-item__badge-role--${role}`;
      marker.textContent = roleMeta.symbol;
      marker.title = badge.label || roleMeta.label;
      marker.setAttribute('aria-label', marker.title);
      return marker;
    }
    if (badge.url || badge.image) {
      const safeBadgeSrc = sanitizeRenderableUrl(badge.url || badge.image, { allowDataImage: true, allowRelative: true });
      if (!safeBadgeSrc) {
        return null;
      }
      const img = document.createElement('img');
      img.className = 'activity-item__badge';
      img.src = safeBadgeSrc;
      img.alt = badge.alt || 'Badge';
      img.title = badge.title || badge.alt || 'Badge';
      img.loading = 'lazy';
      img.decoding = 'async';
      return img;
    }
    if (badge.type === 'svg' && badge.html) {
      return null;
    }
  }

  return null;
}

function buildChipRow(payload) {
  const chips = [];

  if (payload.bits) {
    const bitsValue = Number(payload.bits);
    const bitsLabel = `${bitsValue} bit${bitsValue === 1 ? '' : 's'}`;
    chips.push({ className: 'activity-chip activity-chip--bits', label: bitsLabel });
  } else if (payload.hasDonation) {
    chips.push({ className: 'activity-chip activity-chip--donation', label: payload.hasDonation });
  } else if (payload.donationAmount) {
    const amount = payload.donationCurrency ? `${payload.donationAmount} ${payload.donationCurrency}` : payload.donationAmount;
    chips.push({ className: 'activity-chip activity-chip--donation', label: amount });
  }

  if (payload.membership) {
    chips.push({ className: 'activity-chip activity-chip--membership', label: payload.membership });
  }

  const eventLabel = formatEventLabel(payload.event);
  if (eventLabel && eventLabel !== 'Message' && !chips.some((chip) => chip.label === eventLabel)) {
    chips.push({ className: 'activity-chip activity-chip--event', label: eventLabel });
  }

  if (payload.question) {
    chips.push({ className: 'activity-chip activity-chip--flag', label: 'Question' });
  }

  if (payload.private) {
    chips.push({ className: 'activity-chip activity-chip--flag', label: 'Private' });
  }

  if (!chips.length) {
    return null;
  }

  const container = document.createElement('div');
  container.className = 'activity-item__chips';
  chips.forEach(({ className, label }) => {
    const span = document.createElement('span');
    span.className = className || 'activity-chip';
    span.textContent = label;
    container.appendChild(span);
  });
  return container;
}

function eventHasDonation(payload) {
  if (!payload) {
    return false;
  }
  if (payload.hasDonation && String(payload.hasDonation).trim()) {
    return true;
  }
  if (payload.donationAmount && String(payload.donationAmount).trim()) {
    return true;
  }
  if (payload.donationCurrency && String(payload.donationCurrency).trim()) {
    return true;
  }
  const bits = Number(payload.bits || 0);
  if (!Number.isNaN(bits) && bits > 0) {
    return true;
  }
  if (payload.membership && String(payload.membership).trim()) {
    return true;
  }
  return false;
}

function isDisplayableMessage(payload) {
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  return Boolean(
    (payload.chatname && payload.chatname.toString().trim()) ||
    (payload.chatmessage && payload.chatmessage.toString().trim()) ||
    (payload.contentimg && payload.contentimg.toString().trim()) ||
    eventHasDonation(payload) ||
    (payload.subtitle && payload.subtitle.toString().trim()) ||
    (payload.question === true) ||
    (payload.vip === true)
  );
}

function formatEventLabel(value) {
  if (!value) {
    return '';
  }
  const normalized = String(value).toLowerCase();
  const map = {
    donation: 'Donation',
    bits: 'Cheer',
    cheer: 'Cheer',
    superchat: 'Super Chat',
    supersticker: 'Super Sticker',
    fanfunding: 'Fan Funding',
    action: 'Message',
    raid: 'Raid',
    host: 'Host',
    follow: 'Follow',
    subscription: 'Subscription',
    resubscription: 'Resub',
    gifted: 'Gift',
    gift: 'Gift',
    like: 'Like',
    join: 'Join',
    test: 'Test',
    message: 'Message'
  };
  if (map[normalized]) {
    return map[normalized];
  }
  return normalized.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

function getPlatformIcon(type) {
  const key = String(type || '').toLowerCase();
  return PLATFORM_ICON_MAP[key] || PLATFORM_ICON_MAP.default;
}

function getPlatformLabel(type) {
  const key = String(type || '').toLowerCase();
  if (PLATFORM_LABEL_MAP[key]) {
    return PLATFORM_LABEL_MAP[key];
  }
  if (!key) {
    return 'Unknown';
  }
  return key.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

function toPlainText(value) {
  if (!value) {
    return '';
  }
  const div = document.createElement('template').content.appendChild(document.createElement('div'));
  div.innerHTML = value;
  return div.textContent || div.innerText || '';
}

function maybeSpeak(entry) {
  if (!activityState.ttsEnabled || !speechSupported) {
    return;
  }
  if (!entry || entry.kind !== 'event') {
    return;
  }
  if (activityState.lastSpokenId === entry.id) {
    return;
  }

  const text = buildSpeechText(entry.payload);
  if (!text) {
    return;
  }

  try {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = 1;
    utterance.pitch = 1;
    window.speechSynthesis.speak(utterance);
    activityState.lastSpokenId = entry.id;
  } catch (err) {
    console.warn('Speech synthesis failed', err);
  }
}

function buildSpeechText(payload) {
  if (!payload) {
    return '';
  }
  const name = payload.chatname || 'Someone';
  const bits = Number(payload.bits || 0);
  if (!Number.isNaN(bits) && bits > 0) {
    return `${name} cheered ${bits} bits.`;
  }
  if (payload.hasDonation) {
    return `${name} sent a donation: ${payload.hasDonation}.`;
  }
  if (payload.donationAmount) {
    const amount = payload.donationCurrency ? `${payload.donationAmount} ${payload.donationCurrency}` : payload.donationAmount;
    return `${name} sent a donation of ${amount}.`;
  }
  if (payload.membership) {
    return `${name} membership: ${payload.membership}.`;
  }
  if (payload.chatmessage) {
    const message = toPlainText(payload.chatmessage).trim();
    if (message) {
      return `${name} said: ${message}`;
    }
  }
  if (payload.contentimg) {
    return `${name} shared an image.`;
  }
  const eventLabel = formatEventLabel(payload.event);
  if (eventLabel && eventLabel !== 'Message') {
    return `${name} triggered ${eventLabel}.`;
  }
  return '';
}

function clearActivity({ broadcast = true } = {}) {
  activityEntries.length = 0;
  activityById.clear();
  activityState.lastSpokenId = null;
  if (speechSupported) {
    try {
      window.speechSynthesis.cancel();
    } catch (err) {
      console.warn('Failed to cancel speech synthesis', err);
    }
  }
  renderActivity();
  if (broadcast && !isStandaloneOverlay && messenger.getSessionId()) {
    localChatRelay.publish({
      type: 'sor-control', action: 'clear',
      id: `sor-clear-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      timestamp: Date.now()
    });
  }
}

function setDonationsOnly(enabled, { persist = true } = {}) {
  activityState.filters.donationsOnly = Boolean(enabled);
  if (persist) {
    storage.set(donationsFilterKey, activityState.filters.donationsOnly);
  }
  if (elements.activityFilterDonations) {
    elements.activityFilterDonations.checked = activityState.filters.donationsOnly;
  }
  renderActivity();
}

function setTtsEnabled(enabled, { persist = true } = {}) {
  const intended = Boolean(enabled);
  if (!speechSupported) {
    activityState.ttsEnabled = false;
    if (elements.activityToggleTts) {
      elements.activityToggleTts.checked = false;
      elements.activityToggleTts.disabled = true;
    }
    if (persist) {
      storage.set(ttsEnabledKey, false);
    }
    return;
  }

  activityState.ttsEnabled = intended;
  if (!activityState.ttsEnabled) {
    activityState.lastSpokenId = null;
    try {
      window.speechSynthesis.cancel();
    } catch (err) {
      console.warn('Speech synthesis cancel failed', err);
    }
  }
  if (elements.activityToggleTts) {
    elements.activityToggleTts.checked = activityState.ttsEnabled;
  }
  if (persist) {
    storage.set(ttsEnabledKey, activityState.ttsEnabled);
  }
}

function toggleActivityMenu(forceState) {
  if (!elements.activityMenuToggle || !elements.activityMenu) {
    return;
  }
  const expanded = elements.activityMenuToggle.getAttribute('aria-expanded') === 'true';
  const next = typeof forceState === 'boolean' ? forceState : !expanded;
  elements.activityMenuToggle.setAttribute('aria-expanded', String(next));
  elements.activityMenu.hidden = !next;

  if (next) {
    document.addEventListener('mousedown', handleGlobalMenuClose, { capture: true });
    document.addEventListener('keydown', handleMenuKeydown);
    const firstItem = elements.activityMenu.querySelector('[role="menuitem"]');
    const focusTarget = firstItem || elements.activityMenu;
    focusTarget?.focus({ preventScroll: true });
  } else {
    document.removeEventListener('mousedown', handleGlobalMenuClose, { capture: true });
    document.removeEventListener('keydown', handleMenuKeydown);
  }
}

function handleGlobalMenuClose(event) {
  if (!elements.activityMenu || !elements.activityMenuToggle) {
    return;
  }
  if (elements.activityMenu.contains(event.target) || elements.activityMenuToggle.contains(event.target)) {
    return;
  }
  toggleActivityMenu(false);
}

function handleMenuKeydown(event) {
  if (event.key === 'Escape' && elements.activityMenuToggle?.getAttribute('aria-expanded') === 'true') {
    event.preventDefault();
    toggleActivityMenu(false);
    elements.activityMenuToggle?.focus({ preventScroll: true });
  }
}

function isFullscreenActive() {
  if (document.fullscreenElement) {
    return document.fullscreenElement === elements.activitySection;
  }
  return Boolean(activityState.fallbackFullscreen);
}

function updateFullscreenControl() {
  const target = elements.activityFullscreen;
  if (!target) {
    return;
  }
  const active = isFullscreenActive();
  target.setAttribute('aria-pressed', String(active));
  target.dataset.state = active ? 'exit' : 'enter';
  target.textContent = active ? 'Exit full screen' : 'Full screen';
}

async function toggleActivityFullscreen() {
  const section = elements.activitySection;
  if (!section) {
    return;
  }

  if (document.fullscreenElement === section) {
    try {
      await document.exitFullscreen();
    } catch (err) {
      console.warn('Exit fullscreen failed', err);
    }
    return;
  }

  if (!document.fullscreenElement && section.requestFullscreen) {
    try {
      await section.requestFullscreen({ navigationUI: 'hide' });
      return;
    } catch (err) {
      console.warn('Fullscreen request failed', err);
    }
  }

  activityState.fallbackFullscreen = !activityState.fallbackFullscreen;
  section.classList.toggle('activity--expanded', activityState.fallbackFullscreen);
  document.body.classList.toggle('activity-fallback-fullscreen', activityState.fallbackFullscreen);
  updateFullscreenControl();
}

function handleFullscreenChange() {
  if (!elements.activitySection) {
    return;
  }

  if (document.fullscreenElement === elements.activitySection) {
    activityState.fallbackFullscreen = false;
    document.body.classList.remove('activity-fallback-fullscreen');
    elements.activitySection.classList.add('activity--expanded');
  } else if (!document.fullscreenElement) {
    activityState.fallbackFullscreen = false;
    document.body.classList.remove('activity-fallback-fullscreen');
    elements.activitySection.classList.remove('activity--expanded');
  }
  updateFullscreenControl();
}

function openActivityPopout() {
  try {
    const popupUrl = new URL(window.location.href);
    popupUrl.searchParams.set('focus', 'activity');
    popupUrl.searchParams.set('view', 'activity');
    const activeSessionId = messenger.getSessionId() || storage.get(sessionKey, '');
    if (activeSessionId) popupUrl.searchParams.set('session', activeSessionId);
    window.open(popupUrl.toString(), '_blank', 'width=480,height=720,resizable=yes,scrollbars=yes');
  } catch (err) {
    console.warn('Unable to open activity pop-out', err);
  }
  toggleActivityMenu(false);
}

function applyObsDockLayout() {
  if (!document || !document.body) {
    return;
  }
  document.body.classList.add('obs-dock');

  const hideSelectors = ['.masthead', '.mobile-nav'];
  hideSelectors.forEach((selector) => {
    document.querySelectorAll(selector).forEach((node) => {
      node.setAttribute('aria-hidden', 'true');
      node.hidden = true;
    });
  });

  // A custom dock is also a configuration surface; keep session options usable.

  const sourcesFootnote = document.querySelector('.sources__footnote');
  if (sourcesFootnote) {
    sourcesFootnote.hidden = true;
    sourcesFootnote.setAttribute('aria-hidden', 'true');
  }
}

function applyActivityPopoutLayout() {
  if (!document || !document.body) {
    return;
  }
  document.body.classList.add('activity-popout');

  ['.masthead', '#session', '#sources', '.mobile-nav'].forEach((selector) => {
    document.querySelectorAll(selector).forEach((node) => {
      node.setAttribute('aria-hidden', 'true');
      node.hidden = true;
    });
  });

  if (elements.activityPopout) {
    elements.activityPopout.hidden = true;
    elements.activityPopout.setAttribute('aria-hidden', 'true');
  }
  if (elements.activityMenuToggle) {
    elements.activityMenuToggle.hidden = true;
    elements.activityMenuToggle.setAttribute('aria-hidden', 'true');
  }
  if (elements.activityMenu) {
    elements.activityMenu.hidden = true;
  }

  const layout = document.querySelector('main.layout');
  if (layout) {
    layout.setAttribute('data-view', 'chat');
  }

  const heading = document.getElementById('activity-heading');
  if (heading) {
    heading.hidden = true;
    heading.setAttribute('aria-hidden', 'true');
  }
  const chatComposer = document.getElementById('chat-composer');
  if (chatComposer) chatComposer.hidden = false;

  const relayStatus = document.getElementById('chat-relay-status');
  if (relayStatus) {
    relayStatus.hidden = false;
    relayStatus.dataset.state = 'connecting';
    relayStatus.textContent = 'Connecting to local relay';
  }

  document.title = 'SoR CHAT — State Of Reason';
}

function pickRandom(list) {
  if (!Array.isArray(list) || !list.length) {
    return null;
  }
  return list[Math.floor(Math.random() * list.length)];
}

function createTestMessage() {
  const now = Date.now();
  let attempts = 0;
  let candidate = null;
  do {
    const presetFactory = pickRandom(testMessagePresets);
    candidate = typeof presetFactory === 'function' ? presetFactory() : null;
    attempts += 1;
  } while (
    attempts < 4 &&
    candidate &&
    lastTestMessageSignature === `${candidate.type || candidate.platform || 'twitch'}|${candidate.chatname}|${candidate.chatmessage || candidate.contentimg || ''}`
  );

  const fallbackCandidate = {
    type: 'twitch',
    chatname: 'Test User',
    chatmessage: 'Hello from Social Stream test message!',
    event: 'message'
  };

  const source = candidate && typeof candidate === 'object' ? { ...candidate } : {};
  const baseCandidate = Object.keys(source).length ? source : fallbackCandidate;
  const type = baseCandidate.type || baseCandidate.platform || 'twitch';
  lastTestMessageSignature = `${type}|${baseCandidate.chatname}|${baseCandidate.chatmessage || baseCandidate.contentimg || ''}`;

  const bits = baseCandidate.bits ? Number(baseCandidate.bits) : 0;
  const donationText =
    typeof baseCandidate.hasDonation === 'string'
      ? baseCandidate.hasDonation
      : baseCandidate.hasDonation
        ? baseCandidate.donationAmount || ''
        : '';
  const event = baseCandidate.event || (bits ? 'bits' : donationText ? 'donation' : 'message');

  const rawData = {
    ...(baseCandidate.raw && typeof baseCandidate.raw === 'object' ? baseCandidate.raw : {}),
    test: true
  };

  const message = {
    ...baseCandidate,
    id: baseCandidate.id || `test-${now}-${Math.floor(Math.random() * 1000)}`,
    type,
    platform: baseCandidate.platform || type,
    chatname: baseCandidate.chatname || 'Test User',
    chatmessage: baseCandidate.chatmessage || '',
    chatimg: baseCandidate.chatimg || '',
    timestamp: now,
    event,
    // textonly=true carries literal chatmessage text: do not HTML-parse/encode it or add emotes. HTML mode uses the provider/adapter safety boundary; Lite bypasses background.js.
    textonly: Boolean(baseCandidate.textonly),
    raw: rawData
  };

  if (bits) {
    message.bits = bits;
    if (!donationText) {
      message.hasDonation = `${bits} bit${bits === 1 ? '' : 's'}`;
    }
  }
  if (donationText) {
    message.hasDonation = donationText;
  }
  if (baseCandidate.donationAmount) {
    message.donationAmount = baseCandidate.donationAmount;
  }
  if (baseCandidate.donationCurrency) {
    message.donationCurrency = baseCandidate.donationCurrency;
  }
  if (baseCandidate.membership) {
    message.membership = baseCandidate.membership;
  }
  if (baseCandidate.badges && typeof baseCandidate.badges === 'object') {
    message.badges = baseCandidate.badges;
  }
  if (Array.isArray(baseCandidate.chatbadges) && baseCandidate.chatbadges.length) {
    message.chatbadges = [...baseCandidate.chatbadges];
  }
  if (baseCandidate.nameColor) {
    message.nameColor = baseCandidate.nameColor;
  }
  if (baseCandidate.backgroundColor) {
    message.backgroundColor = baseCandidate.backgroundColor;
  }
  if (baseCandidate.highlightColor) {
    message.highlightColor = baseCandidate.highlightColor;
  }
  if (baseCandidate.subtitle) {
    message.subtitle = baseCandidate.subtitle;
  }
  if (baseCandidate.contentimg) {
    message.contentimg = baseCandidate.contentimg;
  }
  if (baseCandidate.private) {
    message.private = true;
  }
  if (baseCandidate.question) {
    message.question = true;
  }
  if (baseCandidate.vip) {
    message.vip = true;
  }
  if (baseCandidate.isModerator) {
    message.isModerator = true;
  }
  if (baseCandidate.sourceName) {
    message.sourceName = baseCandidate.sourceName;
  }
  if (baseCandidate.sourceImg) {
    message.sourceImg = baseCandidate.sourceImg;
  }
  if (baseCandidate.title) {
    message.title = baseCandidate.title;
  }
  const usdValue = typeof baseCandidate.donoValue === 'number' ? baseCandidate.donoValue :
    (typeof baseCandidate.donoValue === 'string' && baseCandidate.donoValue.trim() ? Number(baseCandidate.donoValue.replace(/,/g, '')) : NaN);
  if (Number.isFinite(usdValue)) {
    message.donoValue = usdValue;
  }

  return message;
}

function collectRelayPayloads(input) {
  if (input === null || input === undefined) {
    return [];
  }
  if (Array.isArray(input)) {
    const merged = [];
    input.forEach((item) => {
      const results = collectRelayPayloads(item);
      if (results && results.length) {
        merged.push(...results);
      }
    });
    return merged;
  }
  if (typeof input !== 'object') {
    return [];
  }

  if ('overlayNinja' in input) {
    return collectRelayPayloads(input.overlayNinja);
  }
  if ('dataReceived' in input) {
    return collectRelayPayloads(input.dataReceived);
  }
  if ('contents' in input) {
    return collectRelayPayloads(input.contents);
  }
  if ('detail' in input) {
    const detailPayloads = collectRelayPayloads(input.detail);
    if (detailPayloads.length) {
      return detailPayloads;
    }
  }

  return [input];
}

function handleRelayControl(payload) {
  if (!payload || payload.type !== 'sor-control') return;
  if (payload.action === 'provider-state-request') {
    if (providerRuntimeOwned && payload.senderId !== providerRuntimeOwnerId) {
      publishProviderRuntimeStateSnapshot();
    }
    return;
  }
  if (payload.action === 'provider-state') {
    const expectedOwnerId = getProviderRuntimeLease()?.ownerId || '';
    if (payload.senderId !== expectedOwnerId || providerRuntimeOwned) return;
    const plugin = pluginMap.get(payload.platform);
    applyingRemoteProviderStatus = true;
    try {
      applyProviderRuntimeStatus(plugin, payload, {
        expectedSenderId: expectedOwnerId,
        isOwner: providerRuntimeOwned,
        isActivityPopoutView
      });
    } finally {
      applyingRemoteProviderStatus = false;
    }
    return;
  }
  if (payload.action === 'activity-log') {
    const entry = payload.entry;
    if (!isActivityPopoutView &&
        typeof payload.senderId === 'string' &&
        payload.senderId !== providerRuntimeOwnerId &&
        entry && ['status', 'debug', 'error'].includes(entry.kind) &&
        typeof entry.message === 'string') {
      addActivity({
        id: typeof entry.id === 'string' ? entry.id.slice(0, 160) : undefined,
        kind: entry.kind,
        plugin: typeof entry.plugin === 'string' ? entry.plugin.slice(0, 64) : 'system',
        timestamp: Number(entry.timestamp) || Date.now(),
        message: entry.message.slice(0, 4000)
      }, { publishToLocalRelay: false });
    }
    return;
  }
  if (payload.action === 'clear') {
    clearActivity({ broadcast: false });
    return;
  }
  if (payload.action === 'send-message') {
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    const targets = Array.isArray(payload.targets)
      ? payload.targets.filter(platform => platform === 'youtube' || platform === 'twitch')
      : [];
    if (!providerRuntimeOwned || !payload.requestId || processedCreatorSendIds.has(payload.requestId) ||
        !text || text.length > 200 || !targets.length) return;
    processedCreatorSendIds.add(payload.requestId);
    if (processedCreatorSendIds.size > 200) processedCreatorSendIds.delete(processedCreatorSendIds.values().next().value);
    void executeCreatorMessageCommand({ ...payload, text, targets });
    return;
  }
  if (payload.action === 'send-result') {
    const results = Array.isArray(payload.results)
      ? payload.results.slice(0, 2).filter(result => result &&
        (result.platform === 'youtube' || result.platform === 'twitch'))
      : [];
    const summary = results.map(result => {
      const platform = result.platform === 'youtube' ? 'YouTube' : 'Twitch';
      const error = String(result.error || 'failed').replace(/\s+/g, ' ').trim().slice(0, 320) || 'failed';
      return `${platform}: ${result.ok === true ? 'sent' : error}`;
    }).join(' · ');
    const allSucceeded = results.length > 0 && results.every(result => result.ok === true);
    const timestampValue = Number(payload.timestamp);
    const timestamp = Number.isFinite(timestampValue) && timestampValue > 0 ? timestampValue : Date.now();
    const requestId = typeof payload.requestId === 'string'
      ? payload.requestId.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 120)
      : '';

    if (!isActivityPopoutView && requestId) {
      addActivity({
        id: `creator-send-result-${requestId}`,
        kind: allSucceeded ? 'status' : 'error',
        plugin: 'creator-chat',
        timestamp,
        message: summary || 'Message delivery returned no result.'
      }, { publishToLocalRelay: false });
    }

    if (isActivityPopoutView && pendingCreatorSendIds.has(payload.requestId)) {
      pendingCreatorSendIds.delete(payload.requestId);
      // The delivery outcome now lives in SoR CAPTURE Activity, not the CHAT footer.
      setCreatorComposerStatus('', 'idle');
    }
    return;
  }

  if (payload.action === 'provider-signout' && providerRuntimeOwned && payload.senderId !== providerRuntimeOwnerId) {
    const plugin = pluginMap.get(payload.platform);
    if (plugin && typeof plugin.signOut === 'function') plugin.signOut({ localOnly: true });
    return;
  }

  if (payload.action === 'auth-updated' && providerRuntimeOwned && payload.senderId !== providerRuntimeOwnerId) {
    if (payload.platform === 'youtube' || payload.platform === 'twitch') {
      void refreshLocalProviderAuth(payload.platform);
    }
  }
}

async function executeCreatorMessageCommand(command) {
  const results = await Promise.all((command.targets || []).map(async platform => {
    try {
      const plugin = pluginMap.get(platform);
      if (!plugin || typeof plugin.sendChatMessage !== 'function') throw new Error(`${platform} sender is unavailable.`);
      await plugin.sendChatMessage(command.text);
      return { platform, ok: true };
    } catch (error) {
      return { platform, ok: false, error: error?.message || String(error) };
    }
  }));
  await localChatRelay.publish({ type: 'sor-control', action: 'send-result', requestId: command.requestId, results, timestamp: Date.now() });
}

function setCreatorComposerStatus(message, state = 'idle') {
  if (!elements.chatComposerStatus) return;
  elements.chatComposerStatus.textContent = message || '';
  elements.chatComposerStatus.dataset.state = state;
}

function insertCreatorEmoji(emoji) {
  const input = elements.chatComposerInput;
  if (!input) return;
  const start = Number.isInteger(input.selectionStart) ? input.selectionStart : input.value.length;
  const end = Number.isInteger(input.selectionEnd) ? input.selectionEnd : start;
  input.setRangeText(emoji, start, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}

async function submitCreatorChatMessage() {
  const text = (elements.chatComposerInput?.value || '').trim();
  const targets = [
    elements.chatSendYoutube?.checked ? 'youtube' : null,
    elements.chatSendTwitch?.checked ? 'twitch' : null
  ].filter(Boolean);
  if (!text) return setCreatorComposerStatus('Type a message first.', 'error');
  if (!targets.length) return setCreatorComposerStatus('Select YouTube, Twitch, or both.', 'error');
  if (!messenger.getSessionId()) return setCreatorComposerStatus('The shared chat session is not ready.', 'error');

  const requestId = `creator-send-${Date.now()}-${++creatorSendCounter}`;
  pendingCreatorSendIds.add(requestId);
  if (pendingCreatorSendIds.size > 100) pendingCreatorSendIds.delete(pendingCreatorSendIds.values().next().value);
  setCreatorComposerStatus('Sending…', 'idle');
  const accepted = await localChatRelay.publish({ type: 'sor-control', action: 'send-message', requestId, text, targets, timestamp: Date.now() });
  if (!accepted) {
    pendingCreatorSendIds.delete(requestId);
    setCreatorComposerStatus('The local chat relay is unavailable; message was not sent.', 'error');
    return;
  }
  elements.chatComposerInput.value = '';
  elements.chatComposerInput.style.height = '';
}

function initChatComposer() {
  if (!elements.chatComposer) return;
  const relayStatus = document.getElementById('chat-relay-status');
  const sendButton = document.getElementById('chat-composer-send');
  if (sendButton) sendButton.disabled = relayStatus?.dataset.state !== 'connected';
  elements.chatComposer.addEventListener('submit', event => {
    event.preventDefault();
    void submitCreatorChatMessage();
  });
  elements.chatComposerInput?.addEventListener('input', () => {
    const input = elements.chatComposerInput;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 112)}px`;
  });
  elements.chatComposerInput?.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      elements.chatComposer.requestSubmit();
    }
  });
  elements.chatEmojiToggle?.addEventListener('click', () => {
    const open = elements.chatEmojiPicker?.hidden;
    if (elements.chatEmojiPicker) elements.chatEmojiPicker.hidden = !open;
    elements.chatEmojiToggle?.setAttribute('aria-expanded', String(Boolean(open)));
  });
  elements.chatEmojiPicker?.querySelectorAll('[data-emoji]').forEach(button => {
    button.addEventListener('click', () => {
      insertCreatorEmoji(button.dataset.emoji || '');
      if (elements.chatEmojiPicker) elements.chatEmojiPicker.hidden = true;
      elements.chatEmojiToggle?.setAttribute('aria-expanded', 'false');
    });
  });
  document.addEventListener('pointerdown', event => {
    if (!elements.chatEmojiPicker || elements.chatEmojiPicker.hidden) return;
    if (event.target === elements.chatEmojiToggle || elements.chatEmojiPicker.contains(event.target)) return;
    elements.chatEmojiPicker.hidden = true;
    elements.chatEmojiToggle?.setAttribute('aria-expanded', 'false');
  });
}

async function refreshLocalProviderAuth(platform) {
  const targets = platform === 'youtube'
    ? [pluginMap.get('youtube')]
    : (platform === 'twitch' ? [pluginMap.get('twitch')] : []);
  for (const plugin of targets) {
    if (!plugin || typeof plugin.restoreLocalAuth !== 'function') continue;
    await plugin.restoreLocalAuth();
    // An expired credential may have left this connector in an error/waiting
    // state. Reset only the updated provider; do not restart unrelated sources.
    if (!['idle', 'connected', 'connecting'].includes(plugin.state)) {
      plugin.setState('idle');
    }
    if (providerRuntimeOwned && messenger.getSessionId() && plugin.state !== 'connected' && plugin.state !== 'connecting') {
      plugin.handleSessionStarted(messenger.getSessionId());
    }
  }
}

async function notifyProviderAuthUpdated(platform) {
  if (platform !== 'youtube' && platform !== 'twitch') return;
  if (providerRuntimeOwned) {
    await refreshLocalProviderAuth(platform);
    return;
  }
  await localChatRelay.publish({
    type: 'sor-control',
    action: 'auth-updated',
    platform,
    senderId: providerRuntimeOwnerId,
    id: `auth-updated-${platform}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    timestamp: Date.now()
  });
}

function handleRelayMessage(message) {
  const payloads = collectRelayPayloads(message);
  if (!payloads.length) {
    return;
  }

  payloads.forEach((payload) => {
    if (!payload || typeof payload !== 'object') {
      return;
    }
    if (payload.type === 'sor-control') {
      handleRelayControl(payload);
      return;
    }

    debugActivityTrace('Relay payload received', sanitizePayloadForDebug(payload));

    addActivity({
      kind: 'event',
      plugin: payload.type || payload.platform || 'system',
      payload,
      timestamp: payload.timestamp || Date.now(),
      id: payload.id
    }, { publishToLocalRelay: false });
  });
}

function handleSendTestMessage() {
  if (!messenger.getSessionId()) {
    updateSessionStatus('Start a session before sending a test message.', 'warn');
    return;
  }

  const message = createTestMessage();
  messenger.send(message);
  localChatRelay.publish(message);
  handleRelayMessage(message);

  addActivity({
    plugin: 'system',
    message: `Sent test message (${message.type || 'test'})`,
    timestamp: Date.now()
  });

  updateSessionStatus(messenger.ready
    ? 'Test message sent. Check the open overlay to confirm delivery.'
    : 'Test message queued while the relay loads. Keep this page open and check the overlay.', 'info');
}

function notifyPluginsOfSession(sessionId) {
  if (!isStandaloneOverlay && !providerRuntimeOwned) return;
  plugins.forEach((plugin) => {
    if (typeof plugin.handleSessionStarted === 'function') {
      plugin.handleSessionStarted(sessionId);
    }
  });
}


function handleYoutubeStreamingPreferenceChange(useStreaming) {
  const nextValue = Boolean(useStreaming);
  if (nextValue === youtubeStreamingEnabled) {
    return;
  }

  youtubeStreamingEnabled = nextValue;
  storage.set(youtubeStreamingStorageKey, nextValue);
  swapYoutubePlugin(nextValue);
}

function createYoutubePluginInstance(useStreaming) {
  const PluginCtor = useStreaming ? YoutubeStreamingPlugin : YoutubePlugin;
  return new PluginCtor({
    messenger,
    emotes,
    icon: '../sources/images/youtube.png',
    debug: debugEnabled,
    onActivity: addActivity,
    onStatus: handleProviderStatusChange,
    autoConnect: true,
    controls: { connect: true, disconnect: true },
    useStreaming,
    onStreamingPreferenceChange: handleYoutubeStreamingPreferenceChange
  });
}

function rebuildPluginMap() {
  pluginMap.clear();
  plugins.forEach((plugin) => {
    pluginMap.set(plugin.id, plugin);
  });
}

function mountAllPlugins() {
  rebuildPluginMap();
  if (!elements.sourceList) {
    return;
  }
  elements.sourceList.innerHTML = '';
  plugins.forEach((plugin) => {
    plugin.mount(elements.sourceList);
    guardPluginRuntimeControls(plugin);
  });
}

function swapYoutubePlugin(useStreaming) {
  const previous = pluginMap.get('youtube');
  const sessionId = messenger.getSessionId();

  if (previous) {
    try {
      previous.handleDisconnect();
    } catch (err) {
      console.error('Failed to disconnect YouTube plugin', err);
    }
  }

  const remaining = plugins.filter((plugin) => plugin.id !== 'youtube');
  const next = createYoutubePluginInstance(useStreaming);

  plugins = [next, ...remaining];
  mountAllPlugins();

  addActivity({
    plugin: 'youtube',
    message: useStreaming ? 'YouTube streaming API enabled.' : 'YouTube polling API enabled.',
    timestamp: Date.now()
  });

  if (sessionId) {
    notifyPluginsOfSession(sessionId);
  }
}

function initMobileNav() {
  const buttons = elements.mobileNavButtons || [];
  if (!buttons.length) return;

  const sections = new Map();
  let activeId = null;

  const setActive = (id) => {
    if (!id || activeId === id) return;
    activeId = id;
    buttons.forEach((button) => {
      const match = button.dataset.mobileNavTarget === id;
      button.classList.toggle('is-active', match);
      button.setAttribute('aria-pressed', String(match));
      if (match) {
        button.setAttribute('aria-current', 'page');
      } else {
        button.removeAttribute('aria-current');
      }
    });
  };

  buttons.forEach((button) => {
    const targetId = button.dataset.mobileNavTarget;
    if (!targetId) return;
    const section = document.getElementById(targetId);
    if (!section) return;
    sections.set(targetId, section);

    button.addEventListener('click', () => {
      setActive(targetId);
      section.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'start'
      });
    });
  });

  if (!sections.size) return;

  const defaultTarget = buttons.find((button) => sections.has(button.dataset.mobileNavTarget));
  if (defaultTarget) {
    setActive(defaultTarget.dataset.mobileNavTarget);
  }

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting && entry.target.id) {
          setActive(entry.target.id);
        }
      });
    }, {
      rootMargin: '-20% 0px -55% 0px',
      threshold: 0.25
    });

    sections.forEach((section) => observer.observe(section));
  }
}

async function processOAuthCallback(pluginMap) {
  const localAuthUrl = new URL(window.location.href);
  if (localAuthUrl.searchParams.has('youtube_local_auth')) {
    localAuthUrl.searchParams.delete('youtube_local_auth');
    history.replaceState(null, '', localAuthUrl.pathname + localAuthUrl.search + localAuthUrl.hash);
    updateSessionStatus('YouTube authorization completed.', 'success');
    await notifyProviderAuthUpdated('youtube');
    return;
  }

  if (localAuthUrl.searchParams.has('twitch_local_auth')) {
    const result = localAuthUrl.searchParams.get('twitch_local_auth');
    const message = localAuthUrl.searchParams.get('twitch_local_auth_message') || '';
    localAuthUrl.searchParams.delete('twitch_local_auth');
    localAuthUrl.searchParams.delete('twitch_local_auth_message');
    history.replaceState(null, '', localAuthUrl.pathname + localAuthUrl.search + localAuthUrl.hash);
    if (result === 'complete') {
      updateSessionStatus('Twitch authorization completed.', 'success');
      await notifyProviderAuthUpdated('twitch');
    } else {
      updateSessionStatus(message ? `Twitch authorization failed: ${message}` : 'Twitch authorization failed. Start sign-in again from SoR CAPTURE.', 'warn');
    }
    return;
  }

  const handleParams = async (params) => {
    const state = params.get('state') || '';
    const provider = state.split(':')[0];
    const plugin = provider ? pluginMap.get(provider) : null;

    if (!plugin) {
      updateSessionStatus('Received OAuth response for unknown provider.', 'warn');
      return true;
    }

    try {
      await plugin.handleOAuthCallback(params);
      addActivity({
        plugin: provider,
        message: 'OAuth authorization completed.',
        timestamp: Date.now()
      });
    } catch (err) {
      console.error('OAuth handling failed', err);
      updateSessionStatus(err.message || 'OAuth handling failed.', 'warn');
    }

    return true;
  };

  if (window.location.search) {
    const searchParams = new URLSearchParams(window.location.search.slice(1));
    if (
      searchParams.has('state') &&
      (searchParams.has('code') || searchParams.has('error'))
    ) {
      await handleParams(searchParams);
      const url = new URL(window.location.href);
      url.hash = '';
      ['code', 'scope', 'state', 'error', 'error_description'].forEach((key) => url.searchParams.delete(key));
      const remainingSearch = url.searchParams.toString();
      const newUrl = remainingSearch ? `${url.pathname}?${remainingSearch}` : url.pathname;
      history.replaceState(null, '', newUrl);
      return;
    }
  }

  if (!window.location.hash) return;
  const params = new URLSearchParams(window.location.hash.slice(1));
  if (!params.has('access_token')) return;

  await handleParams(params);
  history.replaceState(null, '', window.location.pathname + window.location.search);
}

function setOverlaySetup(open) {
  document.body.classList.toggle('overlay-setup', open);
  document.getElementById('overlay-setup-bar').hidden = !open;
  if (!open) {
    storage.set('obs.overlayConfigured', true);
  }
  renderActivity();
}

async function init() {
  if (isStandaloneOverlay) {
    document.body.classList.add('standalone-overlay');
    const configured = storage.get('obs.overlayConfigured', false) === true;
    setOverlaySetup(!configured);
    document.getElementById('overlay-show').addEventListener('click', () => setOverlaySetup(false));
    document.getElementById('overlay-test').addEventListener('click', handleSendTestMessage);
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.repeat) {
        event.preventDefault();
        setOverlaySetup(!document.body.classList.contains('overlay-setup'));
      }
    });
  }
  ['obs-dock-url', 'obs-overlay-url'].forEach(id => {
    document.getElementById(id)?.addEventListener('click', event => event.target.select());
  });
  if (!isStandaloneOverlay) await claimProviderRuntimeLease();
  setSessionIndicator('idle', 'Session idle');
  initOverlayToggleControls();
  document.addEventListener('fullscreenchange', handleFullscreenChange);
  elements.dockFrame.addEventListener('load', () => {
    if (messenger.getSessionId()) {
      const sessionId = messenger.getSessionId();
      setSessionIndicator('ready', 'Relay page loaded; check your overlay to confirm delivery');
      updateSessionLink(sessionId);
    }
  });

  elements.sessionInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      startSession();
    }
  });

  if (elements.quickStart) {
    elements.quickStart.open = storage.get('guide.quickStartOpen', true) !== false;
    elements.quickStart.addEventListener('toggle', () => storage.set('guide.quickStartOpen', elements.quickStart.open));
  }
  elements.sessionUrl?.addEventListener('click', () => elements.sessionUrl.select());
  elements.sessionApply.addEventListener('click', () => startSession());
  elements.sessionCopy.addEventListener('click', () => handleCopyLink());
  elements.sessionTest?.addEventListener('click', () => handleSendTestMessage());
  elements.activityClear.addEventListener('click', () => clearActivity());
  elements.activityFilterDonations?.addEventListener('change', (event) => {
    const target = event.target;
    setDonationsOnly(Boolean(target && target.checked));
  });
  elements.activityToggleTts?.addEventListener('change', (event) => {
    const target = event.target;
    setTtsEnabled(Boolean(target && target.checked));
  });
  elements.activityFullscreen?.addEventListener('click', () => toggleActivityFullscreen());
  elements.activityMenuToggle?.addEventListener('click', () => toggleActivityMenu());
  elements.activityPopout?.addEventListener('click', openActivityPopout);

  if (elements.sessionToggle && elements.sessionAdvanced) {
    elements.sessionToggle.addEventListener('click', () => {
      const expanded = elements.sessionToggle.getAttribute('aria-expanded') === 'true';
      const next = !expanded;
      elements.sessionToggle.setAttribute('aria-expanded', String(next));
      elements.sessionAdvanced.hidden = !next;
      if (next && elements.sessionInput) {
        window.requestAnimationFrame(() => {
          elements.sessionInput.focus();
          elements.sessionInput.select();
        });
      }
    });
  }

  const storedSession = explicitSessionId || storage.get(sessionKey, '');
  if (storedSession) {
    elements.sessionInput.value = storedSession;
  }

  if (elements.sessionTest) {
    elements.sessionTest.disabled = !storedSession;
  }

  const storedDonationsOnly = storage.get(donationsFilterKey, false);
  setDonationsOnly(Boolean(storedDonationsOnly), { persist: false });

  const storedTtsEnabled = storage.get(ttsEnabledKey, false);
  setTtsEnabled(Boolean(storedTtsEnabled), { persist: false });
  if (!speechSupported && elements.activityToggleTts) {
    elements.activityToggleTts.title = 'Text-to-speech is not supported in this browser.';
  }

  updateFullscreenControl();

  plugins = [

      createYoutubePluginInstance(youtubeStreamingEnabled),

      new TwitchPlugin({
        messenger,
        emotes,
        icon: '../sources/images/twitch.png',
        debug: debugEnabled,
        onActivity: addActivity,
        onStatus: handleProviderStatusChange,
        autoConnect: true,
        controls: { connect: true, disconnect: true }
      }),
      new TikTokPlugin({
        messenger,
        icon: '../sources/images/tiktok.png',
        debug: debugEnabled,
        onActivity: addActivity,
        onStatus: ({ plugin, state }) => addActivity({ kind: 'debug', plugin, message: `Status changed: ${state}`, timestamp: Date.now() })
      })
    ];
    if (FACEBOOK_ENABLED) {
      plugins.push(new FacebookPlugin({
        messenger,
        icon: '../sources/images/facebook.png',
        debug: debugEnabled,
        autoConnect: true,
        onActivity: addActivity,
        onStatus: ({ plugin, state }) => addActivity({ kind: 'debug', plugin, message: `Status changed: ${state}`, timestamp: Date.now() })
      }));
    }
  rebuildPluginMap();
  if (!isActivityPopoutView) {
    mountAllPlugins();
  }

  {
    const youtubePlugin = pluginMap.get('youtube');
    if (youtubePlugin && typeof youtubePlugin.restoreLocalAuth === 'function') {
      await youtubePlugin.restoreLocalAuth();
    }
    const twitchPlugin = pluginMap.get('twitch');
    if (twitchPlugin && typeof twitchPlugin.restoreLocalAuth === 'function') {
      await twitchPlugin.restoreLocalAuth();
    }
  }

  startSession(storedSession);
  if (!isStandaloneOverlay) startProviderRuntimeLeaseMonitor();
  initChatComposer();
  if (!isActivityPopoutView) {
    processOAuthCallback(pluginMap).catch((err) => {
      console.error('OAuth processing failed', err);
      updateSessionStatus(err.message || 'OAuth callback handling failed.', 'warn');
    });
  }
  initMobileNav();

  if (!isActivityPopoutView && focusParam === 'activity' && elements.activitySection) {
    window.setTimeout(() => {
      elements.activitySection.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'start'
      });
    }, 150);
  }
}


window.addEventListener('beforeunload', () => {
  releaseProviderRuntimeLease();
  localChatRelay.close();
});

init().catch((error) => {
  console.error('SoR STREAM CONTROL initialization failed', error);
  updateSessionStatus(error?.message || 'SoR STREAM CONTROL failed to initialize.', 'warn');
});

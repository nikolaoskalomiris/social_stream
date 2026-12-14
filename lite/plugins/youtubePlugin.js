
import { BasePlugin } from './basePlugin.js';
import { storage } from '../utils/storage.js';
import { safeHtml, htmlToText, getChatPreviewText } from '../utils/helpers.js';


const TOKEN_KEY = 'youtube.token';
const LOCAL_TOKEN_SOURCE = 'sor-local-server';
const YOUTUBE_READONLY_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
const YOUTUBE_SEND_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const CHAT_ID_KEY = 'youtube.chatId';
const CHAT_ID_SOURCE_KEY = 'youtube.chatIdSource';
const CHANNEL_KEY = 'youtube.channel';
const SUBSCRIBER_CACHE_KEY = 'youtube.subscriberCache';
const SUBSCRIBER_CACHE_LIMIT = 200;
const SUBSCRIBER_POLL_INTERVAL = 120000;

const BROADCAST_DISCOVERY_INTERVAL_KEY = 'youtube.broadcastDiscoveryIntervalMs';
const DEFAULT_BROADCAST_DISCOVERY_INTERVAL_MS = 5000;
const BROADCAST_DISCOVERY_INTERVAL_OPTIONS = [2000, 3000, 5000, 10000, 30000, 60000, 0];

function normalizeBroadcastDiscoveryInterval(value) {
  if (value === null || value === undefined || value === '') {
    return DEFAULT_BROADCAST_DISCOVERY_INTERVAL_MS;
  }
  const parsed = Number(value);
  return BROADCAST_DISCOVERY_INTERVAL_OPTIONS.includes(parsed)
    ? parsed
    : DEFAULT_BROADCAST_DISCOVERY_INTERVAL_MS;
}

function formatBroadcastDiscoveryInterval(value) {
  return value > 0 ? `${Math.round(value / 1000)} seconds` : 'Never';
}



export class YoutubePlugin extends BasePlugin {
  constructor(options) {
    const { useStreaming = false, onStreamingPreferenceChange = null } = options || {};


    super({
      ...options,
      id: 'youtube',
      name: 'YouTube',
      description: 'Sign in to find your live broadcast, or choose one in Options.'
    });

    this.clientIdInput = null;
    this.chatIdInput = null;
    this.statusLabel = null;
    this.streamLabel = null;

    this.signOutBtn = null;
    this.authButton = null;

    this.token = storage.get(TOKEN_KEY, null);
    // Tokens from the previous hosted OAuth flow cannot authorize the local
    // helper's API client. Discard legacy browser-only tokens on migration.
    if (this.token && this.token.authSource !== LOCAL_TOKEN_SOURCE) {
      storage.remove(TOKEN_KEY);
      this.token = null;
    }
    this.channelInfo = storage.get(CHANNEL_KEY, null);
    this.pollTimer = null;
    this.pollGeneration = 0;
    this.nextPageToken = null;
    this.pollInterval = 5000;

    // Broadcast discovery is separate from live-chat message polling.
    this.broadcastDiscoveryIntervalMs = normalizeBroadcastDiscoveryInterval(
      storage.get(BROADCAST_DISCOVERY_INTERVAL_KEY, DEFAULT_BROADCAST_DISCOVERY_INTERVAL_MS)
    );
    this.broadcastDiscoveryTimer = null;
    this.broadcastDiscoveryInFlight = false;
    this.liveChatSetupGeneration = 0;
    // Keep the previous chat ID blocked during offline recovery retries. The
    // same ID becomes valid again when the stream resumes; a new broadcast
    // may instead supply a different chat ID.
    this.unavailableLiveChatId = '';
    this.broadcastWaitingLogged = false;
    this.broadcastDiscoveryRetryAttempt = 0;
    this.lastBroadcastDiscoveryRetryLogAt = 0;
    this.pollRetryAttempt = 0;
    this.lastPollRetryLogAt = 0;
    this.broadcastDiscoveryInput = null;

    const storedChatId = storage.get(CHAT_ID_KEY, '');
    const storedChatIdSource = storage.get(CHAT_ID_SOURCE_KEY, null);
    let ignoredManualChatId = null;

    this.liveChatId = '';
    this.chatIdSource = 'auto';
    this.chatIdIsLegacyManual = false;
    this.skipStoredManualOnce = false;

    if (storedChatIdSource === 'auto' && storedChatId) {
      this.liveChatId = storedChatId;
    } else if (storedChatId && storedChatIdSource === 'manual') {
      ignoredManualChatId = storedChatId;
      storage.remove(CHAT_ID_KEY);
      storage.remove(CHAT_ID_SOURCE_KEY);
    } else if (storedChatId && !storedChatIdSource) {
      ignoredManualChatId = storedChatId;
      storage.remove(CHAT_ID_KEY);
    }

    if (ignoredManualChatId) {
      this.debugLog('Ignored stored manual YouTube chat ID on startup to prioritize active broadcasts.', {
        chatId: ignoredManualChatId
      });
    }
    this.activeBroadcast = null;
    this.streamingToggleInput = null;
    this.useStreaming = Boolean(useStreaming);
    this.onStreamingPreferenceChange = typeof onStreamingPreferenceChange === 'function' ? onStreamingPreferenceChange : null;
    this.recoveringLiveChat = false;

    const cachedSubscribers = storage.get(SUBSCRIBER_CACHE_KEY, null);
    const cachedKeys = Array.isArray(cachedSubscribers?.keys) ? cachedSubscribers.keys.slice(0, SUBSCRIBER_CACHE_LIMIT) : [];
    this.seenSubscriberKeys = new Set(cachedKeys);
    this.lastSubscriberTimestamp = Number(cachedSubscribers?.timestamp) || 0;
    // The first successful poll is a baseline snapshot, not a notification batch.
    // Older cache records with keys are already initialized; new installs must seed.
    this.subscriberBaselineInitialized =
      cachedSubscribers?.baselineInitialized === true || cachedKeys.length > 0;
    this.subscriberPollGeneration = 0;
    this.subscriberPollTimer = null;
    this.subscriberFeatureUnavailable = false;
    this.subscriberErrorNotified = false;
  }

  renderPrimary(container) {
    const statusWrap = document.createElement('div');
    statusWrap.className = 'plugin-status';

    const statusLabel = document.createElement('div');
    statusLabel.className = 'source-card__subtext';
    statusLabel.textContent = '';
    statusLabel.hidden = true;

    const streamLabel = document.createElement('div');
    streamLabel.className = 'source-card__subtext';
    streamLabel.textContent = '';
    streamLabel.hidden = true;

    const controls = document.createElement('div');
    controls.className = 'plugin-actions';

    const authButton = document.createElement('button');
    authButton.type = 'button';
    authButton.className = 'btn';
    authButton.textContent = 'Sign in to YouTube';
    authButton.addEventListener('click', () => this.handleConnect());

    const signOut = document.createElement('button');
    signOut.type = 'button';
    signOut.className = 'btn btn--ghost';
    signOut.textContent = 'Sign out';
    signOut.addEventListener('click', () => this.signOut());
    signOut.disabled = !this.token;

    controls.append(authButton, signOut);
    statusWrap.append(statusLabel, streamLabel, controls);

    container.append(statusWrap);
    this.clientIdInput = null;
    this.chatIdInput = null;
    this.statusLabel = statusLabel;
    this.streamLabel = streamLabel;
    this.signOutBtn = signOut;
    this.authButton = authButton;

    this.refreshStatus();
    return statusWrap;
  }

  renderSettings(container) {
    const chatRow = document.createElement('label');
    chatRow.className = 'field';

    const chatLabel = document.createElement('span');
    chatLabel.className = 'field__label';
    chatLabel.textContent = 'Live Chat ID or Video ID (optional)';

    const chatInput = document.createElement('input');
    chatInput.type = 'text';
    chatInput.placeholder = 'e.g., dQw4w9WgXcQ (video ID) or Cg0KC... (chat ID)';
    chatInput.value = this.liveChatId || '';
    chatInput.addEventListener('change', () => {
      const newValue = chatInput.value.trim();
      const oldValue = this.liveChatId;
      this.rememberLiveChatId(newValue, { source: newValue ? 'manual' : 'auto', legacy: false });

      // If connected and the Video/Chat ID changed, reconnect
      if (this.state === 'connected' && newValue !== oldValue) {
        this.log('Video/Chat ID changed. Reconnecting...');
        this.setState('connecting');
        this.disable();
        this.refreshStatus();
        setTimeout(() => {
          this.setupLiveChat();
        }, 500);
      }
    });

    chatRow.append(chatLabel, chatInput);
    container.append(chatRow);

    this.chatIdInput = chatInput;

    const discoveryField = document.createElement('div');
    discoveryField.className = 'field';

    const discoveryLabel = document.createElement('label');
    discoveryLabel.className = 'field__label';
    discoveryLabel.htmlFor = 'youtube-broadcast-discovery-interval';
    discoveryLabel.textContent = 'Automatic live-broadcast detection';

    const discoverySelect = document.createElement('select');
    discoverySelect.id = 'youtube-broadcast-discovery-interval';

    const discoveryOptions = [
      { value: 2000, label: 'Every 2 seconds' },
      { value: 3000, label: 'Every 3 seconds' },
      { value: 5000, label: 'Every 5 seconds (recommended)' },
      { value: 10000, label: 'Every 10 seconds' },
      { value: 30000, label: 'Every 30 seconds' },
      { value: 60000, label: 'Every 60 seconds' },
      { value: 0, label: 'Never (manual Connect)' }
    ];

    discoveryOptions.forEach(({ value, label }) => {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = label;
      discoverySelect.append(option);
    });

    discoverySelect.value = String(this.broadcastDiscoveryIntervalMs);
    discoverySelect.addEventListener('change', () => {
      this.setBroadcastDiscoveryInterval(discoverySelect.value);
    });

    const discoveryHelp = document.createElement('small');
    discoveryHelp.className = 'field__help';
    discoveryHelp.textContent =
      'Checks for your own live broadcast until a live-chat ID is available. Faster checks use YouTube API quota. This does not change chat-message polling.';

    discoveryField.append(discoveryLabel, discoverySelect, discoveryHelp);
    container.append(discoveryField);
    this.broadcastDiscoveryInput = discoverySelect;

    const streamingGroup = document.createElement('div');
    streamingGroup.className = 'field field--checkbox-group';

    const streamingToggle = document.createElement('label');
    streamingToggle.className = 'checkbox';

    const streamingInput = document.createElement('input');
    streamingInput.type = 'checkbox';
    streamingInput.addEventListener('change', () => {
      this.setStreamingPreference(streamingInput.checked, { notify: true });
    });

    const streamingLabel = document.createElement('span');
    streamingLabel.textContent = 'Use YouTube streaming API (beta)';

    streamingToggle.append(streamingInput, streamingLabel);
    streamingGroup.append(streamingToggle);
    container.append(streamingGroup);

    this.streamingToggleInput = streamingInput;
    this.applyStreamingPreferenceToControl();

    return container;
  }

  setStreamingPreference(useStreaming, options = {}) {
    const { notify = false } = options || {};
    const nextValue = Boolean(useStreaming);

    if (nextValue === this.useStreaming) {
      this.applyStreamingPreferenceToControl();
      return;
    }

    this.useStreaming = nextValue;
    this.applyStreamingPreferenceToControl();

    if (notify && typeof this.onStreamingPreferenceChange === 'function') {
      this.onStreamingPreferenceChange(nextValue);
    }
  }

  applyStreamingPreferenceToControl() {
    if (this.streamingToggleInput) {
      this.streamingToggleInput.checked = this.useStreaming;
    }
  }

  refreshStatus() {
    if (this.statusLabel) {
      if (this.token && !this.isTokenExpired()) {
        const channelName = this.channelInfo?.title || 'Your channel';
        this.statusLabel.innerHTML = `Authorized as <strong>${safeHtml(channelName)}</strong>`;

        this.statusLabel.hidden = false;
      } else {
        this.statusLabel.textContent = '';
        this.statusLabel.hidden = true;
      }
    }

    if (this.streamLabel) {
      let labelText = '';

      if (this.activeBroadcast) {
        if (this.activeBroadcast.title) {
          labelText = `Active broadcast: ${this.activeBroadcast.title}`;
        } else if (this.activeBroadcast.videoId) {
          labelText = `Video ID: ${this.activeBroadcast.videoId}`;
        }
      }

      if (!labelText && this.state === 'connected' && this.liveChatId) {
        labelText = 'Connected to YouTube live chat';
      }

      if (!labelText && this.state === 'waiting') {
        labelText = this.broadcastDiscoveryIntervalMs > 0
          ? `Waiting for broadcast · checking every ${formatBroadcastDiscoveryInterval(this.broadcastDiscoveryIntervalMs)}`
          : 'Waiting for broadcast · automatic checks disabled';
      }

      if (labelText) {
        if (this.streamLabel.textContent !== labelText) {
          this.streamLabel.textContent = labelText;
        }
        if (this.streamLabel.hidden) {
          this.streamLabel.hidden = false;
        }
      } else {
        if (this.streamLabel.textContent) {
          this.streamLabel.textContent = '';
        }
        if (!this.streamLabel.hidden) {
          this.streamLabel.hidden = true;
        }
      }
    }

    if (this.signOutBtn) {
      const signedIn = Boolean(this.token) && !this.isTokenExpired();
      this.signOutBtn.disabled = !signedIn;
      this.signOutBtn.hidden = !signedIn;
    }

    if (this.authButton) {
      const needsAuth = !this.isTokenValid();
      this.authButton.hidden = !needsAuth;
      this.authButton.disabled = this.state === 'connecting';
    }
    if (this.connectBtn) {
      this.connectBtn.hidden = !this.isTokenValid() || this.state === 'connected';
    }
  }

  setActiveBroadcast(info) {
    if (!info) {
      this.activeBroadcast = null;
      return;
    }

    const title = info.title ? htmlToText(info.title).trim() : '';
    const videoId = info.videoId || '';
    const liveChatId = info.liveChatId || '';
    const type = info.type || 'custom';

    if (!title && !videoId) {
      this.activeBroadcast = null;
      return;
    }

    this.activeBroadcast = {
      title,
      videoId,
      liveChatId,
      type
    };
  }

  rememberLiveChatId(chatId, options = {}) {
    const { source = 'auto', silent = false, legacy = false } = options || {};
    const normalizedSource = source === 'manual' ? 'manual' : 'auto';
    const value = typeof chatId === 'string' ? chatId.trim() : '';

    this.liveChatId = value;
    this.chatIdSource = normalizedSource;
    this.chatIdIsLegacyManual = normalizedSource === 'manual' && Boolean(legacy);

    if (normalizedSource === 'manual') {
      storage.remove(CHAT_ID_KEY);
      storage.remove(CHAT_ID_SOURCE_KEY);
    } else if (this.liveChatId) {
      storage.set(CHAT_ID_KEY, this.liveChatId);
      storage.set(CHAT_ID_SOURCE_KEY, 'auto');
    } else {
      storage.remove(CHAT_ID_KEY);
      storage.remove(CHAT_ID_SOURCE_KEY);
    }

    if (this.chatIdInput && this.chatIdInput.value !== this.liveChatId) {
      this.chatIdInput.value = this.liveChatId;
    }

    if (!silent) {
      this.refreshStatus();
    }
  }

  clearStoredLiveChatId(options = {}) {
    const { silent = false } = options || {};
    this.rememberLiveChatId('', { source: 'auto', silent: true, legacy: false });
    this.nextPageToken = null;
    this.setActiveBroadcast(null);
    if (!silent) {
      this.refreshStatus();
    }
  }

  beginLiveChatRecovery(options = {}) {
    const { reason = null } = options || {};

    if (this.state === 'idle' || this.state === 'disabled') {
      return false;
    }

    const isManualSource = this.chatIdSource === 'manual';
    const canRecoverManual = isManualSource && this.chatIdIsLegacyManual;

    if (isManualSource && !canRecoverManual) {
      return false;
    }

    if (this.recoveringLiveChat) {
      return true;
    }

    this.recoveringLiveChat = true;

    const detail = {};
    if (this.liveChatId) {
      detail.liveChatId = this.liveChatId;
    }
    if (reason && (reason.reason || reason.message)) {
      detail.reason = reason.reason || reason.message;
    }

    this.log('YouTube live chat appears inactive. Attempting to find a current broadcast...', detail);

    this.stopListening();
    this.stopSubscriberWatcher();
    this.nextPageToken = null;
    this.setActiveBroadcast(null);

    const previousChatState = {
      id: this.liveChatId,
      source: this.chatIdSource,
      legacyManual: this.chatIdIsLegacyManual
    };
    this.unavailableLiveChatId = previousChatState.id || '';

    if (canRecoverManual) {
      this.skipStoredManualOnce = true;
    } else {
      this.clearStoredLiveChatId({ silent: true });
    }

    if (this.state !== 'connecting') {
      this.setState('connecting');
    }

    Promise.resolve().then(async () => {
      let restoredPrevious = false;
      try {
        if (this.state === 'idle' || this.state === 'disabled') {
          return;
        }
        if (!this.messenger.getSessionId()) {
          return;
        }
        await this.setupLiveChat(previousChatState.id);
      } catch (err) {
        if (canRecoverManual && previousChatState.id) {
          this.rememberLiveChatId(previousChatState.id, {
            source: previousChatState.source,
            legacy: previousChatState.legacyManual,
            silent: true
          });
          restoredPrevious = true;
        }
        super.reportError(err);
      } finally {
        if (canRecoverManual && !restoredPrevious && !this.liveChatId && previousChatState.id) {
          this.rememberLiveChatId(previousChatState.id, {
            source: previousChatState.source,
            legacy: previousChatState.legacyManual,
            silent: true
          });
        }
        this.skipStoredManualOnce = false;
        this.recoveringLiveChat = false;
      }
    });

    return true;
  }

  isLiveChatInactiveError(error) {
    if (!error) {
      return false;
    }

    // The REST and Streaming APIs expose the same failure in different
    // shapes: error.reason, error.code, or error.detail.error.errors[].reason.
    const reasons = [
      error.reason,
      error.code,
      error.detail?.error?.errors?.[0]?.reason,
      error.detail?.error?.status
    ].filter(value => typeof value === 'string').map(value => value.toLowerCase());
    const message = typeof error.message === 'string' ? error.message.toLowerCase() : '';
    const status = Number(error.status) || 0;

    if (reasons.some(reason =>
      reason.includes('livechatnotfound') ||
      reason.includes('livechatended') ||
      reason.includes('livechatinactive') ||
      reason.includes('livechatdisabled') ||
      reason.includes('livechatnotavailable') ||
      reason.includes('livechatunavailable') ||
      reason.includes('livestreamoffline')
    )) {
      return true;
    }

    if (message) {
      if (message.includes('live chat is no longer live') || message.includes('live chat has ended')) {
        return true;
      }
      if (message.includes('live chat is not live') || message.includes('live chat ended')) {
        return true;
      }
    }

    return status === 404;
  }

  async isLiveChatIdActive(chatId, setupGeneration = this.liveChatSetupGeneration) {
    const isCurrent = () => setupGeneration === this.liveChatSetupGeneration;
    const tokenReady = await this.ensureLocalAccessToken({ isCurrent });
    if (!tokenReady || !isCurrent()) return false;
    if (!chatId) {
      return false;
    }
    if (!this.isTokenValid()) {
      throw new Error('YouTube token expired. Please reconnect.');
    }

    const headers = {
      Authorization: `Bearer ${this.token.accessToken}`,
      Accept: 'application/json'
    };
    const params = new URLSearchParams({
      part: 'id',
      liveChatId: chatId,
      // liveChatMessages.list requires maxResults to be in the 200–2000 range.
      maxResults: '200'
    });

    const res = await fetch(`https://www.googleapis.com/youtube/v3/liveChat/messages?${params.toString()}`, { headers });
    if (!isCurrent()) return false;
    if (res.ok) {
      // A successful HTTP response can still describe a livestream that is
      // temporarily offline. Do not treat that as a reconnectable chat yet.
      const statusData = await res.json().catch(() => ({}));
      if (!isCurrent()) return false;
      return !statusData?.offlineAt;
    }

    const errBody = await res.json().catch(() => ({}));
    if (!isCurrent()) return false;
    const apiErr = this.createApiError(errBody, res.status, 'liveChat.messages', res);
    if (this.isLiveChatInactiveError(apiErr)) {
      return false;
    }
    throw apiErr;
  }

  enable() {
    if (!this.messenger.getSessionId()) {
      throw new Error('Start a session before connecting YouTube.');
    }

    if (this.isTokenValid()) {
      this.setupLiveChat();
      return;
    }

    this.beginAuth();
  }

  disable() {
    this.liveChatSetupGeneration += 1;
    this.broadcastDiscoveryInFlight = false;
    this.unavailableLiveChatId = '';
    this.stopBroadcastDiscovery();
    this.broadcastWaitingLogged = false;
    this.stopListening();
    this.nextPageToken = null;
    this.setActiveBroadcast(null);
    this.stopSubscriberWatcher();
  }

  beginAuth() {
    fetch('/api/youtube/start', {
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.authorizationUrl) {
          throw new Error(data.error || 'The SoR local server could not start YouTube sign-in.');
        }
        window.location.assign(data.authorizationUrl);
      })
      .catch((error) => {
        this.reportError(new Error(
          error?.message || 'YouTube sign-in failed. Check the SoR local server and OAuth configuration.'
        ));
      });
  }

  async handleOAuthCallback(params) {
    if (params?.has('code')) {
      throw new Error('YouTube authorization codes must return through the SoR local server. Start sign-in again from SoR CAPTURE.');
    }
    throw new Error('Unexpected YouTube OAuth response. Start sign-in again from SoR CAPTURE.');
  }


  async restoreLocalAuth() {
    try {
      const response = await fetch('/api/youtube/session', {
        headers: { Accept: 'application/json' },
        cache: 'no-store'
      });
      if (!response.ok) {
        this.debugLog('Local YouTube auth helper is not configured or unavailable.', { status: response.status });
        return false;
      }
      const data = await response.json();
      if (!data.authenticated || !data.access_token) {
        return false;
      }
      this.applyLocalTokenResponse(data);
      this.debugLog('Restored YouTube authorization from the local SoR auth helper.');
      return true;
    } catch (error) {
      this.debugLog('Could not restore local YouTube authorization.', { error: error?.message || error });
      return false;
    }
  }

  applyLocalTokenResponse(data) {
    const accessToken = typeof data?.access_token === 'string' ? data.access_token.trim() : '';
    const expiresAt = Number(data?.expires_at);
    if (!accessToken) {
      throw new Error('The SoR local server returned no YouTube access token.');
    }
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new Error('The SoR local server returned an invalid or expired YouTube access token.');
    }

    const tokenData = {
      accessToken,
      scope: typeof data.scope === 'string' && data.scope.trim()
        ? data.scope
        : YOUTUBE_READONLY_SCOPE,
      tokenType: data.token_type || 'Bearer',
      expiresAt,
      refreshToken: null,
      authSource: LOCAL_TOKEN_SOURCE
    };

    storage.set(TOKEN_KEY, tokenData);
    this.token = tokenData;
    this.refreshSubscriberCapability(tokenData, { force: true });
    this.refreshStatus();
    return tokenData;
  }

  async ensureLocalAccessToken(options = {}) {
    const isCurrent = typeof options?.isCurrent === 'function' ? options.isCurrent : () => true;
    if (!isCurrent()) return false;

    if (
      !options.forceRefresh &&
      !options.refreshFromServer &&
      this.token?.authSource === LOCAL_TOKEN_SOURCE &&
      !this.isTokenExpired() &&
      Number(this.token.expiresAt) > Date.now() + 60_000
    ) {
      return true;
    }

    let response;
    try {
      response = await fetch(
        options.forceRefresh ? '/api/youtube/session?force_refresh=1' : '/api/youtube/session',
        {
          headers: { Accept: 'application/json' },
          cache: 'no-store'
        }
      );
    } catch (error) {
      if (!isCurrent()) return false;
      throw new Error('The SoR local server is unavailable. Start it with: node scripts/sor-local-server.cjs');
    }

    if (!isCurrent()) return false;
    const data = await response.json().catch(() => ({}));
    if (!isCurrent()) return false;
    if (!response.ok || !data.authenticated || !data.access_token) {
      const error = new Error(data.error || 'YouTube authorization expired. Sign in again through SoR CAPTURE.');
      error.code = 'LOCAL_AUTH_ERROR';
      throw error;
    }

    this.applyLocalTokenResponse(data);
    return true;
  }


  isTokenExpired() {
    if (!this.token || !this.token.expiresAt) {
      return true;
    }
    return Date.now() >= this.token.expiresAt;
  }

  isTokenValid() {
    return this.token && !this.isTokenExpired();
  }

  hasYouTubeChatSendScope(token = this.token) {
    const scopeValue = token?.scope;
    const scopes = Array.isArray(scopeValue)
      ? scopeValue
      : (typeof scopeValue === 'string' ? scopeValue.split(/\s+/) : []);
    return scopes.includes(YOUTUBE_SEND_SCOPE) || scopes.includes('https://www.googleapis.com/auth/youtube');
  }

  async sendChatMessage(messageText) {
    const text = String(messageText || '').replace(/\s*\r?\n\s*/g, ' ').trim();
    if (!text) throw new Error('YouTube message cannot be empty.');
    if (this.state !== 'connected' || !this.liveChatId) throw new Error('YouTube live chat is not connected.');

    const tokenReady = await this.ensureLocalAccessToken();
    if (!tokenReady || !this.isTokenValid()) throw new Error('YouTube authorization is unavailable. Sign in again through SoR CAPTURE.');
    if (!this.hasYouTubeChatSendScope()) {
      throw new Error('YouTube chat sending is not authorized. Sign out of YouTube in SoR CAPTURE, then sign in again to grant the YouTube chat permission.');
    }

    const response = await fetch('https://youtube.googleapis.com/youtube/v3/liveChat/messages?part=snippet', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        snippet: {
          liveChatId: this.liveChatId,
          type: 'textMessageEvent',
          textMessageDetails: { messageText: text }
        }
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error?.message || `YouTube chat send failed (${response.status}).`);
    return data;
  }

  signOut({ localOnly = false } = {}) {
    if (!localOnly) fetch('/api/youtube/signout', { method: 'POST' }).catch(() => {});
    this.disable();
    this.broadcastWaitingLogged = false;
    storage.remove(TOKEN_KEY);
    storage.remove(CHANNEL_KEY);
    this.token = null;
    this.channelInfo = null;
    this.setActiveBroadcast(null);
    this.clearStoredLiveChatId({ silent: true });
    this.stopSubscriberWatcher();
    this.seenSubscriberKeys.clear();
    this.lastSubscriberTimestamp = 0;
    this.subscriberBaselineInitialized = false;
    this.subscriberFeatureUnavailable = false;
    this.subscriberErrorNotified = false;
    storage.remove(SUBSCRIBER_CACHE_KEY);
    this.setState('idle');
    this.refreshStatus();
  }

  setBroadcastDiscoveryInterval(value) {
    const nextValue = normalizeBroadcastDiscoveryInterval(value);
    this.broadcastDiscoveryIntervalMs = nextValue;
    storage.set(BROADCAST_DISCOVERY_INTERVAL_KEY, nextValue);

    if (this.broadcastDiscoveryInput) {
      this.broadcastDiscoveryInput.value = String(nextValue);
    }

    this.stopBroadcastDiscovery();
    if (this.state === 'waiting' && nextValue > 0) {
      this.scheduleBroadcastDiscovery();
    }

    this.refreshStatus();
    this.log(nextValue > 0
      ? `Automatic broadcast detection set to every ${formatBroadcastDiscoveryInterval(nextValue)}.`
      : 'Automatic broadcast detection disabled. Use Connect to check manually.');
  }

  stopBroadcastDiscovery() {
    if (this.broadcastDiscoveryTimer !== null) {
      window.clearTimeout(this.broadcastDiscoveryTimer);
      this.broadcastDiscoveryTimer = null;
    }
  }

  formatTransientErrorContext(error, fallbackEndpoint) {
    const endpoint = String(error?.endpoint || fallbackEndpoint || 'YouTube API');
    const status = Number(error?.status) || 0;
    const reason = String(error?.reason || error?.code || '').trim();
    const message = String(error?.message || '')
      .replaceAll('\r', ' ')
      .replaceAll('\n', ' ')
      .replaceAll('\t', ' ')
      .split(' ').filter(Boolean).join(' ').slice(0, 160);
    return [
      endpoint,
      status ? `HTTP ${status}` : null,
      reason || (message || null)
    ].filter(Boolean).join(' · ');
  }

  isTransientApiError(error) {
    if (!error) return false;
    const status = Number(error.status) || 0;
    const reason = String(error.reason || error.code || '')
      .toLowerCase()
      .replaceAll(' ', '')
      .replaceAll('_', '')
      .replaceAll('-', '');
    const message = String(error.message || '').toLowerCase();

    if ([408, 429, 500, 502, 503, 504].includes(status)) return true;
    if ([
      'backenderror',
      'serviceunavailable',
      'backendnotconnected',
      'notready',
      'internalerror',
      'ratelimitexceeded',
      'userratelimitexceeded'
    ].includes(reason)) return true;

    return error.name === 'TypeError' && /fetch|network|connection/.test(message);
  }

  getTransientRetryDelay(attempt, baseDelayMs = 5000, retryAfterMs = 0) {
    const retryIndex = Math.max(1, Number(attempt) || 1) - 1;
    const baseDelay = Math.max(5000, Number(baseDelayMs) || 5000);
    const exponentialDelay = Math.min(60000, baseDelay * (2 ** Math.min(retryIndex, 6)));
    const jitter = Math.floor(Math.random() * Math.min(1000, Math.max(1, Math.floor(exponentialDelay * 0.1))));
    return Math.max(exponentialDelay + jitter, Number(retryAfterMs) || 0);
  }

  handleTransientBroadcastDiscoveryError(error) {
    this.broadcastDiscoveryRetryAttempt += 1;
    const delay = this.broadcastDiscoveryIntervalMs > 0
      ? this.getTransientRetryDelay(
        this.broadcastDiscoveryRetryAttempt,
        Math.max(5000, this.broadcastDiscoveryIntervalMs),
        error?.retryAfterMs
      )
      : 0;

    if (this.state !== 'waiting') {
      this.setState('waiting', { message: 'YouTube broadcast discovery is temporarily unavailable.' });
    }
    if (delay > 0) this.scheduleBroadcastDiscovery(delay);

    const now = Date.now();
    if (this.broadcastDiscoveryRetryAttempt === 1 || now - this.lastBroadcastDiscoveryRetryLogAt >= 60000) {
      this.lastBroadcastDiscoveryRetryLogAt = now;
      const retryMessage = delay > 0
        ? `Retrying in ${Math.ceil(delay / 1000)} seconds.`
        : 'Automatic discovery is disabled; press Connect to retry.';
      const errorContext = this.formatTransientErrorContext(error, 'liveBroadcasts');
      this.log(`YouTube broadcast discovery temporarily unavailable (${errorContext}). ${retryMessage}`, {
        endpoint: error?.endpoint || null,
        status: Number(error?.status) || null,
        reason: error?.reason || error?.code || null
      }, { kind: 'warn' });
    }
  }

  scheduleBroadcastDiscovery(delayOverride = null) {
    const delayMs = Number.isFinite(delayOverride)
      ? Math.max(1000, Math.ceil(delayOverride))
      : this.broadcastDiscoveryIntervalMs;
    if (
      delayMs <= 0 ||
      this.state !== 'waiting' ||
      !this.isTokenValid() ||
      !this.messenger.getSessionId()
    ) {
      this.stopBroadcastDiscovery();
      return;
    }

    this.stopBroadcastDiscovery();
    this.broadcastDiscoveryTimer = window.setTimeout(() => {
      this.broadcastDiscoveryTimer = null;
      if (
        this.state !== 'waiting' ||
        !this.isTokenValid() ||
        !this.messenger.getSessionId()
      ) {
        return;
      }

      // Automatic discovery runs in the background. Keep the existing
      // waiting state so the manual Connect control and status label stay stable.
      void this.setupLiveChat();
    }, delayMs);
  }

  waitForBroadcast() {
    this.broadcastDiscoveryRetryAttempt = 0;
    this.lastBroadcastDiscoveryRetryLogAt = 0;
    if (this.state !== 'waiting') {
      this.setState('waiting', { message: 'Waiting for an active YouTube broadcast.' });
    }

    if (!this.broadcastWaitingLogged) {
      const intervalMessage = this.broadcastDiscoveryIntervalMs > 0
        ? `Automatic discovery will retry every ${formatBroadcastDiscoveryInterval(this.broadcastDiscoveryIntervalMs)}.`
        : 'Automatic discovery is disabled; press Connect to check again.';
      this.log(`No active YouTube live chat is available yet. ${intervalMessage}`);
      this.broadcastWaitingLogged = true;
    }

    this.scheduleBroadcastDiscovery();
    this.refreshStatus();
  }

  async setupLiveChat(unavailableChatId = '') {
    if (!this.messenger.getSessionId()) {
      throw new Error('Start a session before connecting YouTube.');
    }
    if (this.broadcastDiscoveryInFlight) {
      return;
    }

    this.broadcastDiscoveryInFlight = true;
    const setupGeneration = ++this.liveChatSetupGeneration;
    this.stopBroadcastDiscovery();
    try {
      const resolvedChat = await this.resolveLiveChatId(setupGeneration);
      if (setupGeneration !== this.liveChatSetupGeneration) return;
      const chatId = typeof resolvedChat === 'object' && resolvedChat !== null ? resolvedChat.id : resolvedChat;
      const chatSource = typeof resolvedChat === 'object' && resolvedChat !== null && resolvedChat.source
        ? resolvedChat.source
        : this.chatIdSource || 'auto';
      const chatLegacy = typeof resolvedChat === 'object' && resolvedChat !== null && Object.prototype.hasOwnProperty.call(resolvedChat, 'legacy')
        ? Boolean(resolvedChat.legacy)
        : false;
      if (!chatId) {
        this.waitForBroadcast();
        return;
      }

      const blockedChatId = unavailableChatId || this.unavailableLiveChatId;
      if (blockedChatId && chatId === blockedChatId) {
        const chatIsOnline = await this.isLiveChatIdActive(chatId, setupGeneration);
        if (setupGeneration !== this.liveChatSetupGeneration) return;
        if (!chatIsOnline) {
          this.log('The previous YouTube live chat is still offline. Waiting for it to resume or for a new broadcast.', {
            liveChatId: chatId
          });
          this.waitForBroadcast();
          return;
        }
      }
      // A different chat ID is a new broadcast. The old ID is also cleared
      // after the same chat becomes online again.
      this.unavailableLiveChatId = '';

      this.stopBroadcastDiscovery();
      this.broadcastWaitingLogged = false;
      this.broadcastDiscoveryRetryAttempt = 0;
      this.lastBroadcastDiscoveryRetryLogAt = 0;
      this.rememberLiveChatId(chatId, { source: chatSource, legacy: chatLegacy, silent: true });
      this.setState('connected');
      this.log('Connected to YouTube live chat.', { liveChatId: this.liveChatId });
      await this.prepareEmotesForChannel();
      if (setupGeneration !== this.liveChatSetupGeneration || this.state !== 'connected') return;
      this.stopListening();
      this.startListening();
      this.startSubscriberWatcher();
    } catch (err) {
      if (setupGeneration !== this.liveChatSetupGeneration) return;
      if (this.isTransientApiError(err)) {
        this.handleTransientBroadcastDiscoveryError(err);
        return;
      }
      this.reportError(err);
    } finally {
      if (setupGeneration === this.liveChatSetupGeneration) {
        this.broadcastDiscoveryInFlight = false;
      }
    }
  }

  async getLiveChatIdFromVideoId(videoId, setupGeneration = this.liveChatSetupGeneration) {
    const isCurrent = () => setupGeneration === this.liveChatSetupGeneration;
    const tokenReady = await this.ensureLocalAccessToken({ isCurrent });
    if (!tokenReady || !isCurrent()) return null;
    if (!this.isTokenValid()) {
      throw new Error('YouTube token expired. Please reconnect.');
    }

    const headers = {
      Authorization: `Bearer ${this.token.accessToken}`,
      Accept: 'application/json'
    };

    // Fetch video details to get the live chat ID
    const videoRes = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=snippet,liveStreamingDetails&id=${videoId}`, { headers });
    if (setupGeneration !== this.liveChatSetupGeneration) return null;
    if (!videoRes.ok) {
      const errBody = await videoRes.json().catch(() => ({}));
      throw this.createApiError(errBody, videoRes.status, 'videos', videoRes);
    }

    const videoData = await videoRes.json();
    if (setupGeneration !== this.liveChatSetupGeneration) return null;
    if (videoData.items && videoData.items.length > 0) {
      const videoItem = videoData.items[0] || {};
      const liveChatId = videoItem?.liveStreamingDetails?.activeLiveChatId;
      if (liveChatId) {
        this.log(`Resolved video ID ${videoId} to live chat ID: ${liveChatId}`);
        this.setActiveBroadcast({
          title: videoItem?.snippet?.title,
          videoId,
          liveChatId,
          type: 'video'
        });
        return liveChatId;
      }
      const noLiveChatErr = new Error(`Video ${videoId} does not have an active live chat. Make sure the video is currently live.`);
      noLiveChatErr.code = 'VIDEO_HAS_NO_LIVE_CHAT';
      throw noLiveChatErr;
    }

    const notFoundErr = new Error(`Video ${videoId} not found or inaccessible.`);
    notFoundErr.code = 'VIDEO_NOT_FOUND';
    throw notFoundErr;
  }

  async discoverActiveBroadcastForLiveChatId(liveChatId, setupGeneration = this.liveChatSetupGeneration) {
    const isCurrent = () => setupGeneration === this.liveChatSetupGeneration;
    if (!liveChatId || !isCurrent() || !this.isTokenValid()) return false;
    this.setActiveBroadcast(null);

    try {
      const params = new URLSearchParams({
        part: 'snippet,contentDetails,status',
        mine: 'true',
        maxResults: '50'
      });
      const response = await fetch(
        `https://www.googleapis.com/youtube/v3/liveBroadcasts?${params.toString()}`,
        {
          headers: {
            Authorization: `Bearer ${this.token.accessToken}`,
            Accept: 'application/json'
          }
        }
      );
      if (!isCurrent()) return false;
      if (!response.ok) {
        const errorBody = await response.json().catch(() => ({}));
        if (!isCurrent()) return false;
        throw this.createApiError(errorBody, response.status, 'liveBroadcasts', response);
      }

      const data = await response.json();
      if (!isCurrent() || !Array.isArray(data.items)) return false;
      const active = data.items.find(item =>
        item.snippet?.liveChatId === liveChatId &&
        (item.status?.lifeCycleStatus === 'live' || item.status?.lifeCycleStatus === 'liveStarting')
      );
      if (!active) return false;

      this.channelInfo = {
        id: active.snippet?.channelId,
        title: active.snippet?.channelTitle,
        thumbnail: active.snippet?.thumbnails?.default?.url
      };
      storage.set(CHANNEL_KEY, this.channelInfo);
      this.setActiveBroadcast({
        title: active.snippet?.title,
        videoId: active.id,
        liveChatId: active.snippet?.liveChatId,
        type: 'broadcast'
      });
      this.debugLog('Recovered active YouTube broadcast metadata for the stored live chat.', {
        videoId: active.id
      });
      return true;
    } catch (error) {
      if (isCurrent()) {
        this.debugLog('Could not recover video metadata for the stored live chat; continuing without native emote discovery.', {
          error: error?.message || String(error)
        });
      }
      return false;
    }
  }

  async resolveLiveChatId(setupGeneration = this.liveChatSetupGeneration) {
    const isCurrent = () => setupGeneration === this.liveChatSetupGeneration;
    const tokenReady = await this.ensureLocalAccessToken({ isCurrent });
    if (!tokenReady || !isCurrent()) return null;
    const bypassStoredManual = this.skipStoredManualOnce;
    if (this.skipStoredManualOnce) {
      this.skipStoredManualOnce = false;
    }

    let manualId = '';
    let manualSource = null;
    let manualLegacy = false;

    const inputChatId = this.chatIdInput && typeof this.chatIdInput.value === 'string'
      ? this.chatIdInput.value.trim()
      : '';
    // The settings field mirrors the currently selected chat ID. A value that
    // still matches an automatically discovered ID is not a manual override.
    // Only treat the field as manual when it differs from the synchronized
    // auto value, or when the current source is already explicitly manual.
    const inputIsMirroredAutoId = Boolean(
      inputChatId &&
      this.chatIdSource === 'auto' &&
      this.liveChatId &&
      inputChatId === this.liveChatId.trim()
    );

    if (inputChatId && !inputIsMirroredAutoId) {
      manualId = inputChatId;
      manualSource = 'manual';
      manualLegacy = false;
    } else if ((this.liveChatId && this.liveChatId.trim()) && (!bypassStoredManual || this.chatIdSource !== 'manual')) {
      manualId = this.liveChatId.trim();
      manualSource = this.chatIdSource === 'manual' ? 'manual' : 'auto';
      manualLegacy = this.chatIdIsLegacyManual;
    }

    if (manualId && manualSource === 'auto') {
      try {
        const active = await this.isLiveChatIdActive(manualId, setupGeneration);
        if (setupGeneration !== this.liveChatSetupGeneration) return null;
        if (!active) {
          this.log('Stored YouTube live chat ID is no longer active. Clearing saved value.', { liveChatId: manualId });
          this.clearStoredLiveChatId({ silent: true });
          manualId = '';
          manualSource = null;
        }
      } catch (err) {
        if (setupGeneration !== this.liveChatSetupGeneration) return null;
        if (this.isLiveChatInactiveError(err)) {
          this.log('Stored YouTube live chat ID is no longer active. Clearing saved value.', { liveChatId: manualId });
          this.clearStoredLiveChatId({ silent: true });
          manualId = '';
          manualSource = null;
        } else {
          throw err;
        }
      }
    }

    if (manualId) {
      if (manualSource === 'manual') {
        const legacyFlag = manualLegacy;
        if (manualId.length === 11) {
          try {
            const liveChatId = await this.getLiveChatIdFromVideoId(manualId, setupGeneration);
            if (setupGeneration !== this.liveChatSetupGeneration) return null;
            return { id: liveChatId, source: 'manual', legacy: legacyFlag };
          } catch (err) {
            if (setupGeneration !== this.liveChatSetupGeneration) return null;
            const fallbackReasons = new Set(['notFound', 'videoNotFound', 'invalidParameter', 'badRequest', 'idNotFound']);
            if (err?.code === 'VIDEO_NOT_FOUND' || fallbackReasons.has(err?.reason) || err?.status === 404) {
              this.debugLog('Manual ID fallback to live chat ID', { manualId, error: err?.message });
              this.setActiveBroadcast(null);
              return { id: manualId, source: 'manual', legacy: legacyFlag };
            }
            throw err;
          }
        }
        this.setActiveBroadcast(null);
        return { id: manualId, source: 'manual', legacy: legacyFlag };
      }

      if (manualSource === 'auto') {
        if (manualId.length === 11) {
          try {
            const liveChatId = await this.getLiveChatIdFromVideoId(manualId, setupGeneration);
            if (setupGeneration !== this.liveChatSetupGeneration) return null;
            return { id: liveChatId, source: 'auto' };
          } catch (err) {
            if (setupGeneration !== this.liveChatSetupGeneration) return null;
            const fallbackReasons = new Set(['notFound', 'videoNotFound', 'invalidParameter', 'badRequest', 'idNotFound']);
            if (err?.code === 'VIDEO_NOT_FOUND' || fallbackReasons.has(err?.reason) || err?.status === 404) {
              this.debugLog('Stored video ID fallback to provided ID', { manualId, error: err?.message });
              this.setActiveBroadcast(null);
              return { id: manualId, source: 'auto' };
            }
            throw err;
          }
        }
        await this.discoverActiveBroadcastForLiveChatId(manualId, setupGeneration);
        return { id: manualId, source: 'auto' };
      }
    }

    if (!this.isTokenValid()) {
      throw new Error('YouTube token expired. Please reconnect.');
    }

    const headers = {
      Authorization: `Bearer ${this.token.accessToken}`,
      Accept: 'application/json'
    };

    const broadcastParams = new URLSearchParams({
      part: 'snippet,contentDetails,status',
      mine: 'true',
      maxResults: '50'
    });
    const broadcastRes = await fetch(
      `https://www.googleapis.com/youtube/v3/liveBroadcasts?${broadcastParams.toString()}`,
      { headers }
    );
    if (setupGeneration !== this.liveChatSetupGeneration) return null;
    if (!broadcastRes.ok) {
      const errBody = await broadcastRes.json().catch(() => ({}));
      throw this.createApiError(errBody, broadcastRes.status, 'liveBroadcasts', broadcastRes);
    }
    const broadcastData = await broadcastRes.json();
    if (setupGeneration !== this.liveChatSetupGeneration) return null;
    if (broadcastData.items && broadcastData.items.length) {
      const activeItems = broadcastData.items.filter(item =>
        item.status?.lifeCycleStatus === 'live' ||
        item.status?.lifeCycleStatus === 'liveStarting'
      );
      if (activeItems.length) {
        // More than one broadcast can be returned during a Studio restart.
        // Prefer the newest live broadcast instead of trusting API array order.
        const live = activeItems
          .filter(item => item.snippet?.liveChatId)
          .sort((left, right) => {
            const leftStart = Date.parse(left.snippet?.actualStartTime || left.snippet?.scheduledStartTime || '') || 0;
            const rightStart = Date.parse(right.snippet?.actualStartTime || right.snippet?.scheduledStartTime || '') || 0;
            return rightStart - leftStart;
          })[0] || activeItems[0];
        this.channelInfo = {
          id: live?.snippet?.channelId,
          title: live?.snippet?.channelTitle,
          thumbnail: live?.snippet?.thumbnails?.default?.url
        };
        storage.set(CHANNEL_KEY, this.channelInfo);
        this.setActiveBroadcast({
          title: live?.snippet?.title,
          videoId: live?.id,
          liveChatId: live?.snippet?.liveChatId,
          type: 'broadcast'
        });
        return { id: live?.snippet?.liveChatId || null, source: 'auto' };
      }
    }

    if (broadcastData.items && broadcastData.items.length) {
      const upcomingItems = broadcastData.items.filter(item =>
        item.status?.lifeCycleStatus === 'ready' ||
        item.status?.lifeCycleStatus === 'testing'
      );
      if (upcomingItems.length) {
        this.channelInfo = {
          id: upcomingItems[0]?.snippet?.channelId,
          title: upcomingItems[0]?.snippet?.channelTitle
        };
        storage.set(CHANNEL_KEY, this.channelInfo);
      }
    }

    this.setActiveBroadcast(null);
    return { id: null, source: 'auto' };
  }

  startListening() {
    this.stopListening();
    this.pollChat();
  }

  stopListening() {
    this.pollGeneration++;
    if (this.pollTimer) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollRetryAttempt = 0;
    this.lastPollRetryLogAt = 0;
  }

  schedulePollRetry(error, generation = this.pollGeneration) {
    const isCurrentPoll = () => generation === this.pollGeneration && this.state === 'connected';
    if (!isCurrentPoll()) return;

    this.pollRetryAttempt += 1;
    const delay = this.getTransientRetryDelay(
      this.pollRetryAttempt,
      Math.max(5000, this.pollInterval || 5000),
      error?.retryAfterMs
    );
    const now = Date.now();
    if (this.pollRetryAttempt === 1 || now - this.lastPollRetryLogAt >= 60000) {
      this.lastPollRetryLogAt = now;
      const errorContext = this.formatTransientErrorContext(error, 'liveChat.messages');
      this.log(`YouTube chat polling temporarily unavailable (${errorContext}). Retrying in ${Math.ceil(delay / 1000)} seconds.`, {
        endpoint: error?.endpoint || 'liveChat.messages',
        status: Number(error?.status) || null,
        reason: error?.reason || error?.code || null
      }, { kind: 'warn' });
    }

    this.pollTimer = window.setTimeout(async () => {
      this.pollTimer = null;
      if (isCurrentPoll()) await this.pollChat();
    }, delay);
  }

  async pollChat() {
    const generation = this.pollGeneration;
    const isCurrentPoll = () => generation === this.pollGeneration && this.state === 'connected';
    if (!isCurrentPoll()) {
      return;
    }
    try {
      const tokenReady = await this.ensureLocalAccessToken({ isCurrent: isCurrentPoll });
      if (!tokenReady || !isCurrentPoll()) return;
    } catch (error) {
      if (!isCurrentPoll()) return;
      if (this.isTransientApiError(error)) {
        this.schedulePollRetry(error, generation);
        return;
      }
      this.reportError(error);
      return;
    }
    if (!this.isTokenValid()) {
      this.setState('idle');
      this.log('YouTube token expired during polling.');
      return;
    }
    if (!this.liveChatId) {
      this.setState('idle');
      this.log('Live chat ID missing; stopping YouTube polling.');
      return;
    }

    try {
      const params = new URLSearchParams({
        part: 'snippet,authorDetails',
        liveChatId: this.liveChatId,
        maxResults: '200'
      });
      if (this.nextPageToken) {
        params.set('pageToken', this.nextPageToken);
      }

      const res = await fetch(`https://www.googleapis.com/youtube/v3/liveChat/messages?${params.toString()}`, {
        headers: {
          Authorization: `Bearer ${this.token.accessToken}`,
          Accept: 'application/json'
        }
      });
      if (!isCurrentPoll()) return;

      if (res.status === 401) {
        throw new Error('YouTube authentication expired. Please reconnect.');
      }

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw this.createApiError(err, res.status, 'liveChat.messages', res);
      }

      const data = await res.json();
      if (!isCurrentPoll()) {
        return;
      }
      this.pollRetryAttempt = 0;
      this.lastPollRetryLogAt = 0;
      this.nextPageToken = data.nextPageToken || null;
      this.pollInterval = data.pollingIntervalMillis ? Math.max(data.pollingIntervalMillis, 1200) : this.pollInterval;

      if (Array.isArray(data.items) && data.items.length) {
        await Promise.all(
          data.items.map((item) =>
            this.transformAndPublish(item, { isCurrent: isCurrentPoll }).catch((err) => {
              this.debugLog('Failed to process YouTube chat item', {
                error: err?.message || err,
                itemId: item?.id
              });
              return null;
            })
          )
        );
      }

      if (data.offlineAt) {
        const offlineError = new Error(`The YouTube livestream went offline at ${data.offlineAt}.`);
        offlineError.reason = 'liveStreamOffline';
        offlineError.offlineAt = data.offlineAt;
        if (this.beginLiveChatRecovery({ reason: offlineError })) {
          return;
        }
      }
    } catch (err) {
      if (!isCurrentPoll()) {
        return;
      }
      if (this.isLiveChatInactiveError(err) && this.beginLiveChatRecovery({ reason: err })) {
        return;
      }
      if (this.isTransientApiError(err)) {
        this.schedulePollRetry(err, generation);
        return;
      }
      this.reportError(err);
      return;
    }

    if (!isCurrentPoll()) {
      return;
    }
    this.pollTimer = window.setTimeout(() => {
      this.pollTimer = null;
      void this.pollChat();
    }, this.pollInterval);
  }

  reportError(error) {
    if (this.isLiveChatInactiveError(error) && this.beginLiveChatRecovery({ reason: error })) {
      return;
    }
    super.reportError(error);
  }

  getRetryAfterMs(response) {
    const value = response?.headers?.get?.('Retry-After');
    if (!value) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const retryAt = Date.parse(value);
    return Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : 0;
  }

  createApiError(body, status, endpoint, response = null) {
    const errorInfo = body?.error || {};
    const firstError = Array.isArray(errorInfo.errors) ? errorInfo.errors[0] : null;
    const reason = firstError?.reason || errorInfo.status || '';
    const rawMessage = typeof errorInfo.message === 'string' ? errorInfo.message : '';
    const scrubbedMessage = rawMessage.replace(/<[^>]*>/g, '').trim();
    const fallback = endpoint ? `YouTube ${endpoint} error (${status})` : `YouTube API error (${status})`;

    let message = scrubbedMessage || fallback;
    const messageLower = scrubbedMessage.toLowerCase();
    if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded' || messageLower.includes('quota')) {
      message = 'YouTube API quota exhausted. Please wait for the daily quota reset or add your own YouTube API credentials in Settings.';
    }

    const error = new Error(message);
    error.detail = body;
    error.status = status;
    error.reason = reason;
    error.endpoint = endpoint;
    error.retryAfterMs = this.getRetryAfterMs(response);
    return error;
  }

  async transformAndPublish(item, options = {}) {
    if (!item) {
      return;
    }

    const setupGeneration = this.liveChatSetupGeneration;
    const isCurrent = () =>
      this.state === 'connected' &&
      setupGeneration === this.liveChatSetupGeneration &&
      (typeof options.isCurrent !== 'function' || options.isCurrent());
    if (!isCurrent()) return;

    const transport =
      options.transport ||
      (this.useStreaming ? 'youtube_streaming_api' : 'youtube_data_api');

    const snippet = item?.snippet || {};
    const author = item?.authorDetails || {};
    const publishedAt = snippet.publishedAt || new Date().toISOString();
    const timestamp = Number.isNaN(Date.parse(publishedAt)) ? Date.now() : Date.parse(publishedAt);

    const rawMessage = snippet.displayMessage || '';
    const sanitizedMessage = safeHtml(rawMessage);
    const giftInfo = this.deriveGiftMetadata(snippet, sanitizedMessage);

    const message = {
      id: item?.id ? `youtube-${item.id}` : undefined,
      platform: 'youtube',
      type: 'youtube',
      chatname: author.displayName || 'YouTube User',
      chatmessage: sanitizedMessage,
      chatimg: author.profileImageUrl || '',
      timestamp,
      hasDonation:
        snippet.superChatDetails?.amountDisplayString ||
        snippet.superStickerDetails?.amountDisplayString ||
        giftInfo?.donationText ||
        '',
      donationAmount:
        snippet.superChatDetails?.amountDisplayString ||
        snippet.superStickerDetails?.amountDisplayString ||
        giftInfo?.donationText,
      donationCurrency: snippet.superChatDetails?.currency || snippet.superStickerDetails?.currency,
      isModerator: !!author.isChatModerator,
      isOwner: !!author.isChatOwner,
      isMember: !!author.isChatSponsor,
      isVerified: !!author.isVerified,
      event: this.resolveEvent(snippet),
      previewText: rawMessage,
      raw: item
    };

    if (item?.id) {
      message.sourceId = item.id;
    }
    if (author?.channelId) {
      message.userid = author.channelId;
    }
    if (snippet.superChatDetails) {
      message.color = snippet.superChatDetails.tier || null;
    }
    if (snippet.superStickerDetails?.superStickerMetadata?.altText) {
      message.subtitle = snippet.superStickerDetails.superStickerMetadata.altText;
    }
    if (giftInfo) {
      message.hasDonation = giftInfo.donationText || message.hasDonation || '';
      message.donationAmount = giftInfo.donationText || message.donationAmount;
      message.subtitle = giftInfo.giftName || giftInfo.altText || message.subtitle;
      message.previewText = rawMessage || giftInfo.previewText;
      if (!message.chatmessage && giftInfo.previewText) {
        message.chatmessage = safeHtml(giftInfo.previewText);
      }
      if (giftInfo.giftUrl) {
        message.contentimg = giftInfo.giftUrl;
      }
    }

    const membershipInfo = this.deriveMembershipMetadata(snippet, sanitizedMessage);
    let note = giftInfo?.note || null;
    if (membershipInfo) {
      if (membershipInfo.membership) {
        message.membership = membershipInfo.membership;
      }
      if (membershipInfo.subtitle) {
        message.subtitle = membershipInfo.subtitle;
      }
      if (membershipInfo.event) {
        message.event = membershipInfo.event;
      }
      if (membershipInfo.previewText) {
        message.previewText = membershipInfo.previewText;
      }
      if (membershipInfo.chatmessage) {
        message.chatmessage = membershipInfo.chatmessage;
      }
      note = membershipInfo.note || null;
    }

    const badges = this.buildChatBadges(author, { includeMemberBadge: membershipInfo?.includeMemberBadge });
    if (badges.length) {
      message.chatbadges = badges;
    }

    const membershipMeta = membershipInfo
      ? this.buildMembershipMeta(snippet, membershipInfo)
      : null;
    const giftMeta = giftInfo ? this.buildGiftMeta(giftInfo) : null;

    const meta = {};
    if (membershipMeta) {
      meta.membership = membershipMeta;
    }
    if (giftMeta) {
      meta.youtubeGift = giftMeta;
    }
    if (transport) {
      meta.transport = transport;
    }
    if (Object.keys(meta).length) {
      message.meta = meta;
    }

    if (this.debug) {
      const debugSnapshot = { ...message };
      if (debugSnapshot.raw) {
        debugSnapshot.raw = '[omitted in debug log]';
      }
      this.debugLog('Prepared YouTube chat payload', debugSnapshot);
    }

    await this.publishWithEmotes(message, { silent: true, note, isCurrent });
  }

  deriveGiftMetadata(snippet, sanitizedMessage = '') {
    if (!snippet) {
      return null;
    }
    const type = typeof snippet.type === 'string' ? snippet.type.trim().toLowerCase() : '';
    const eventDetails = snippet.giftEventDetails || snippet.gift_event_details || null;
    const eventMetadata =
      eventDetails && typeof eventDetails === 'object'
        ? eventDetails.giftMetadata || eventDetails.gift_metadata || eventDetails
        : null;
    const directDetails = snippet.giftDetails || snippet.gift_details || null;
    const metadata =
      (eventMetadata && typeof eventMetadata === 'object' ? eventMetadata : null) ||
      (directDetails && typeof directDetails === 'object' ? directDetails : null);

    if (!metadata && type !== 'giftevent') {
      return null;
    }

    const source = metadata || {};
    const toPlainText = (value) => htmlToText(value || '').trim();
    const parseInteger = (value) => {
      if (value === undefined || value === null || value === '') {
        return null;
      }
      if (typeof value === 'number') {
        return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null;
      }
      const parsed = parseInt(String(value).replace(/,/g, '').trim(), 10);
      return Number.isFinite(parsed) ? Math.max(0, parsed) : null;
    };

    const jewelsAmount = parseInteger(source.jewelsAmount ?? source.jewels_amount);
    const donationText = Number.isFinite(jewelsAmount) && jewelsAmount > 0 ? `${jewelsAmount} Jewels` : '1 YouTube Gift';
    const giftName = toPlainText(source.giftName || source.gift_name || '');
    const altText = toPlainText(source.altText || source.alt_text || '');
    const giftLabel = giftName || altText || 'Gift';
    const fromSnippet = toPlainText(snippet.displayMessage || '');
    const fromSanitized = toPlainText(sanitizedMessage);
    const fallback = donationText ? `sent a gift: ${giftLabel} (${donationText})` : `sent a gift: ${giftLabel}`;
    const duration = source.giftDuration || source.gift_duration || null;
    const giftDuration = duration && typeof duration === 'object'
      ? {
          seconds: parseInteger(duration.seconds),
          nanos: parseInteger(duration.nanos)
        }
      : null;

    return {
      giftName,
      altText,
      jewelsAmount,
      donationText,
      giftUrl: source.giftUrl || source.gift_url || '',
      language: source.language || '',
      giftDuration,
      hasVisualEffect: Boolean(source.hasVisualEffect || source.has_visual_effect),
      comboCount: parseInteger(source.comboCount ?? source.combo_count),
      previewText: fromSnippet || fromSanitized || fallback,
      note: donationText ? `${giftLabel} (${donationText})` : giftLabel
    };
  }

  buildGiftMeta(giftInfo = {}) {
    const meta = {};
    if (giftInfo.giftName) {
      meta.giftName = giftInfo.giftName;
    }
    if (giftInfo.altText) {
      meta.altText = giftInfo.altText;
    }
    if (Number.isFinite(giftInfo.jewelsAmount)) {
      meta.jewelsAmount = giftInfo.jewelsAmount;
    }
    if (giftInfo.giftUrl) {
      meta.giftUrl = giftInfo.giftUrl;
    }
    if (giftInfo.language) {
      meta.language = giftInfo.language;
    }
    if (giftInfo.giftDuration && (Number.isFinite(giftInfo.giftDuration.seconds) || Number.isFinite(giftInfo.giftDuration.nanos))) {
      meta.giftDuration = {};
      if (Number.isFinite(giftInfo.giftDuration.seconds)) {
        meta.giftDuration.seconds = giftInfo.giftDuration.seconds;
      }
      if (Number.isFinite(giftInfo.giftDuration.nanos)) {
        meta.giftDuration.nanos = giftInfo.giftDuration.nanos;
      }
    }
    if (typeof giftInfo.hasVisualEffect === 'boolean') {
      meta.hasVisualEffect = giftInfo.hasVisualEffect;
    }
    if (Number.isFinite(giftInfo.comboCount)) {
      meta.comboCount = giftInfo.comboCount;
    }
    return meta;
  }

  resolveEvent(snippet) {
    if (!snippet) {
      return null;
    }
    const type = typeof snippet.type === 'string' ? snippet.type.trim().toLowerCase() : '';
    const hasJewelGiftDetails = Boolean(
      snippet?.giftEventDetails ||
      snippet?.giftDetails ||
      snippet?.gift_event_details ||
      snippet?.gift_details
    );
    if (type === 'giftevent' || hasJewelGiftDetails) {
      return 'jeweldonation';
    }
    if (!type || type === 'textmessageevent') {
      return null;
    }
    if (type === 'superchatevent') {
      return 'superchat';
    }
    if (type === 'superstickerevent') {
      return 'supersticker';
    }
    if (type === 'fanfundingevent') {
      return 'fanfunding';
    }
    if (type === 'newsponsorevent') {
      return 'sponsorship';
    }
    if (type === 'membermilestonechatevent') {
      return 'membermilestone';
    }
    if (type === 'membershipgiftingevent' || snippet?.membershipGiftingDetails) {
      return 'giftpurchase';
    }
    if (type === 'giftmembershipreceivedevent' || snippet?.giftMembershipReceivedDetails) {
      return 'giftredemption';
    }
    return type;
  }

  buildChatBadges(author, options = {}) {
    const includeMemberBadge = Boolean(options?.includeMemberBadge);
    const badges = [];

    if (author?.isChatOwner) {
      badges.push({ type: 'role', role: 'owner', label: 'Channel owner' });
    }
    if (author?.isChatModerator) {
      badges.push({ type: 'role', role: 'moderator', label: 'Moderator' });
    }
    if (author?.isChatSponsor || includeMemberBadge) {
      badges.push({ type: 'role', role: 'member', label: 'Channel member' });
    }
    if (author?.isVerified) {
      badges.push({ type: 'role', role: 'verified', label: 'Verified channel' });
    }

    return badges;
  }

  deriveMembershipMetadata(snippet, sanitizedMessage) {
    if (!snippet) {
      return null;
    }

    const type = typeof snippet.type === 'string' ? snippet.type.trim().toLowerCase() : '';
    const toPlainText = (value) => htmlToText(value || '').trim();
    const fallbackPreview = () => {
      const fromSnippet = toPlainText(snippet.displayMessage || '');
      if (fromSnippet) {
        return fromSnippet;
      }
      if (sanitizedMessage) {
        const fromSanitized = toPlainText(sanitizedMessage);
        if (fromSanitized) {
          return fromSanitized;
        }
      }
      return '';
    };

    let result = null;

    if (type === 'newsponsorevent') {
      const details = snippet.newSponsorDetails || {};
      const level = toPlainText(details.memberLevelName);
      const isUpgrade = Boolean(details.isUpgrade);
      const membershipLabel = isUpgrade ? 'Membership Upgrade' : 'New Member';
      const subtitle = level || (isUpgrade ? 'Upgraded channel membership' : 'Joined channel membership');

      result = {
        membership: membershipLabel,
        subtitle,
        event: isUpgrade ? 'resub' : 'sponsorship',
        note: level ? `${membershipLabel}: ${level}` : membershipLabel,
        includeMemberBadge: true
      };

      if (level) {
        result.membershipLevel = level;
      }
    } else if (type === 'membermilestonechatevent') {
      const details = snippet.memberMilestoneChatDetails || {};
      const level = toPlainText(details.memberLevelName);
      const monthsRaw = Number(details.memberMonth);
      const hasMonths = Number.isFinite(monthsRaw) && monthsRaw > 0;
      const monthLabel = hasMonths ? `${monthsRaw} month${monthsRaw === 1 ? '' : 's'}` : '';
      const subtitleParts = [];
      if (monthLabel) {
        subtitleParts.push(monthLabel);
      }
      if (level) {
        subtitleParts.push(level);
      }

      result = {
        membership: 'Membership Milestone',
        subtitle: subtitleParts.join(' · ') || null,
        event: 'membermilestone',
        note: subtitleParts.join(' · ') || 'Membership Milestone',
        includeMemberBadge: true
      };

      if (hasMonths) {
        result.membershipMonths = monthsRaw;
      }
      if (level) {
        result.membershipLevel = level;
      }
    } else if (type === 'membershipgiftingevent' || snippet.membershipGiftingDetails) {
      const details = snippet.membershipGiftingDetails || {};
      const level = toPlainText(details.giftMembershipsLevelName);
      const countRaw = Number(details.giftMembershipsCount);
      const count = Number.isFinite(countRaw) && countRaw > 0 ? countRaw : 1;
      const membershipLabel = count === 1 ? 'Gifted a Membership' : `Gifted ${count} Memberships`;

      result = {
        membership: membershipLabel,
        subtitle: level || null,
        event: 'giftpurchase',
        note: level ? `${membershipLabel} (${level})` : membershipLabel,
        includeMemberBadge: true,
        membershipGiftCount: count
      };

      if (level) {
        result.membershipLevel = level;
      }
    } else if (type === 'giftmembershipreceivedevent' || snippet.giftMembershipReceivedDetails) {
      const details = snippet.giftMembershipReceivedDetails || {};
      const level = toPlainText(details.memberLevelName);
      const gifter = toPlainText(details.gifterDisplayName);
      const subtitleParts = [];
      if (level) {
        subtitleParts.push(level);
      }
      if (gifter) {
        subtitleParts.push(`From ${gifter}`);
      }

      result = {
        membership: 'Gift Membership',
        subtitle: subtitleParts.join(' · ') || null,
        event: 'giftredemption',
        note: subtitleParts.join(' · ') || 'Gift Membership',
        includeMemberBadge: true
      };

      if (level) {
        result.membershipLevel = level;
      }
      if (gifter) {
        result.membershipGifter = gifter;
      }
    }

    if (!result && snippet.membershipDetails) {
      const details = snippet.membershipDetails;
      const level = toPlainText(details.memberLevelName);

      result = {
        membership: 'Membership',
        subtitle: level || null,
        event: 'sponsorship',
        note: level ? `Membership: ${level}` : 'Membership',
        includeMemberBadge: true
      };

      if (level) {
        result.membershipLevel = level;
      }
    }

    if (!result) {
      return null;
    }

    if (!result.previewText) {
      const preview = fallbackPreview();
      result.previewText = preview || result.membership || '';
    }

    return result;
  }

  buildMembershipMeta(snippet, membershipInfo = {}) {
    const meta = {};
    const info = membershipInfo || {};
    const toPlainText = (value) => htmlToText(value || '').trim();

    if (info.membershipLevel) {
      meta.levelName = info.membershipLevel;
    }
    if (Number.isFinite(info.membershipMonths)) {
      meta.totalMonths = info.membershipMonths;
    }
    if (Number.isFinite(info.membershipGiftCount)) {
      meta.giftCount = info.membershipGiftCount;
    }
    if (info.membershipGifter) {
      meta.giftedBy = info.membershipGifter;
    }
    if (info.event) {
      meta.eventType = info.event;
    }
    if (info.previewText) {
      meta.previewText = info.previewText;
    }
    if (info.chatmessage) {
      const highlightText = toPlainText(info.chatmessage);
      if (highlightText) {
        meta.highlightText = highlightText;
      }
    }

    const snippetType = typeof snippet?.type === 'string' ? snippet.type.trim() : '';
    if (snippetType) {
      meta.snippetType = snippetType;
    }

    const membershipDetails = snippet?.membershipDetails;
    if (membershipDetails) {
      if (membershipDetails.highestAccessibleLevel) {
        meta.highestLevelId = membershipDetails.highestAccessibleLevel;
      }
      if (membershipDetails.highestAccessibleLevelDisplayName) {
        meta.highestLevelName = membershipDetails.highestAccessibleLevelDisplayName;
      }
      if (Array.isArray(membershipDetails.accessibleLevels) && membershipDetails.accessibleLevels.length) {
        meta.accessibleLevels = membershipDetails.accessibleLevels.slice();
      }

      const duration = membershipDetails.membershipsDuration || null;
      if (duration && (duration.memberSince || duration.memberTotalDurationMonths !== undefined)) {
        const normalizedDuration = {};
        if (duration.memberSince) {
          normalizedDuration.memberSince = duration.memberSince;
        }
        const totalMonths = Number(duration.memberTotalDurationMonths);
        if (Number.isFinite(totalMonths)) {
          normalizedDuration.totalMonths = totalMonths;
        }
        if (Object.keys(normalizedDuration).length) {
          meta.duration = normalizedDuration;
        }
      }

      const durationAtLevel = membershipDetails.membershipsDurationAtLevel;
      if (Array.isArray(durationAtLevel) && durationAtLevel.length) {
        const normalizedLevels = durationAtLevel
          .map((entry) => {
            if (!entry) {
              return null;
            }
            const normalizedEntry = {};
            if (entry.level) {
              normalizedEntry.levelId = entry.level;
            }
            if (entry.memberSince) {
              normalizedEntry.memberSince = entry.memberSince;
            }
            const totalMonths = Number(entry.memberTotalDurationMonths);
            if (Number.isFinite(totalMonths)) {
              normalizedEntry.totalMonths = totalMonths;
            }
            return Object.keys(normalizedEntry).length ? normalizedEntry : null;
          })
          .filter(Boolean);
        if (normalizedLevels.length) {
          meta.durationByLevel = normalizedLevels;
        }
      }
    }

    const milestoneDetails = snippet?.memberMilestoneChatDetails;
    if (milestoneDetails) {
      const milestoneMeta = {};
      const levelName = toPlainText(milestoneDetails.memberLevelName || '');
      if (levelName) {
        milestoneMeta.levelName = levelName;
      }
      const milestoneMonths = Number(milestoneDetails.memberMonth);
      if (Number.isFinite(milestoneMonths)) {
        milestoneMeta.months = milestoneMonths;
      }
      const userComment = toPlainText(milestoneDetails.userComment || '');
      if (userComment) {
        milestoneMeta.userComment = userComment;
      }
      if (Object.keys(milestoneMeta).length) {
        meta.milestone = milestoneMeta;
      }
    }

    const newSponsorDetails = snippet?.newSponsorDetails;
    if (newSponsorDetails) {
      const sponsorMeta = {};
      const levelName = toPlainText(newSponsorDetails.memberLevelName || '');
      if (levelName) {
        sponsorMeta.levelName = levelName;
      }
      if (Object.prototype.hasOwnProperty.call(newSponsorDetails, 'isUpgrade')) {
        sponsorMeta.isUpgrade = Boolean(newSponsorDetails.isUpgrade);
      }
      if (Object.keys(sponsorMeta).length) {
        meta.newSponsor = sponsorMeta;
      }
    }

    const giftingDetails = snippet?.membershipGiftingDetails;
    if (giftingDetails) {
      const giftingMeta = {};
      const levelName = toPlainText(giftingDetails.giftMembershipsLevelName || '');
      if (levelName) {
        giftingMeta.levelName = levelName;
      }
      const giftCount = Number(giftingDetails.giftMembershipsCount);
      if (Number.isFinite(giftCount)) {
        giftingMeta.count = giftCount;
      }
      if (Object.keys(giftingMeta).length) {
        meta.gifting = giftingMeta;
      }
    }

    const receivedDetails = snippet?.giftMembershipReceivedDetails;
    if (receivedDetails) {
      const receivedMeta = {};
      const levelName = toPlainText(receivedDetails.memberLevelName || '');
      if (levelName) {
        receivedMeta.levelName = levelName;
      }
      const gifter = toPlainText(receivedDetails.gifterDisplayName || '');
      if (gifter) {
        receivedMeta.gifter = gifter;
      }
      if (Object.keys(receivedMeta).length) {
        meta.receivedGift = receivedMeta;
      }
    }

    return Object.keys(meta).length ? meta : null;
  }

  hasYouTubeReadOnlyScope(token = this.token) {
    const scopeValue = token?.scope;
    if (!scopeValue) {
      return false;
    }
    const requiredScope = YOUTUBE_READONLY_SCOPE;
    if (Array.isArray(scopeValue)) {
      return scopeValue.includes(requiredScope);
    }
    if (typeof scopeValue === 'string') {
      return scopeValue.split(/\s+/).includes(requiredScope);
    }
    return false;
  }

  refreshSubscriberCapability(token = this.token, options = {}) {
    const { force = false } = options;
    // subscriptions.list?myRecentSubscribers uses youtube.readonly. The
    // channel-memberships.creator scope is for members.list, which Lite does
    // not call.
    if (force || this.hasYouTubeReadOnlyScope(token)) {
      this.subscriberFeatureUnavailable = false;
      this.subscriberErrorNotified = false;
    }
  }

  startSubscriberWatcher() {
    if (this.subscriberFeatureUnavailable) {
      this.refreshSubscriberCapability();
      if (this.subscriberFeatureUnavailable) {
        return;
      }
    }
    if (this.state !== 'connected') {
      return;
    }
    const generation = ++this.subscriberPollGeneration;
    this.scheduleSubscriberPoll(0, generation);
  }

  scheduleSubscriberPoll(delay = SUBSCRIBER_POLL_INTERVAL, generation = this.subscriberPollGeneration) {
    if (this.subscriberFeatureUnavailable || generation !== this.subscriberPollGeneration) {
      return;
    }
    if (this.subscriberPollTimer) {
      window.clearTimeout(this.subscriberPollTimer);
    }
    this.subscriberPollTimer = window.setTimeout(async () => {
      this.subscriberPollTimer = null;
      const isCurrentPoll = () =>
        generation === this.subscriberPollGeneration &&
        this.state === 'connected' &&
        !this.subscriberFeatureUnavailable;
      try {
        await this.pollRecentSubscribers(generation);
      } catch (err) {
        if (isCurrentPoll()) {
          this.debugLog('YouTube subscriber poll failed', { error: err?.message || err });
        }
      }
      if (isCurrentPoll()) {
        this.scheduleSubscriberPoll(SUBSCRIBER_POLL_INTERVAL, generation);
      }
    }, Math.max(0, delay));
  }

  stopSubscriberWatcher() {
    // Invalidate any request already in flight before a disconnect/reconnect.
    this.subscriberPollGeneration += 1;
    if (this.subscriberPollTimer) {
      window.clearTimeout(this.subscriberPollTimer);
      this.subscriberPollTimer = null;
    }
  }

  async pollRecentSubscribers(generation = this.subscriberPollGeneration) {
    const isCurrentPoll = () =>
      generation === this.subscriberPollGeneration &&
      this.state === 'connected' &&
      !this.subscriberFeatureUnavailable;
    if (!isCurrentPoll()) {
      return;
    }

    await this.ensureLocalAccessToken({ isCurrent: isCurrentPoll });
    if (!isCurrentPoll() || !this.isTokenValid()) {
      return;
    }

    const headers = {
      Authorization: `Bearer ${this.token.accessToken}`,
      Accept: 'application/json'
    };

    const params = new URLSearchParams({
      part: 'snippet,subscriberSnippet',
      myRecentSubscribers: 'true',
      maxResults: '50'
    });

    const res = await fetch(`https://www.googleapis.com/youtube/v3/subscriptions?${params.toString()}`, {
      headers
    });
    if (!isCurrentPoll()) return;

    if (res.status === 401) {
      throw new Error('YouTube authentication expired while checking subscribers.');
    }

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      if (!isCurrentPoll()) return;
      const apiErr = this.createApiError(errBody, res.status, 'subscriptions', res);
      if (apiErr.status === 403 || apiErr.reason === 'subscriptionForbidden' || apiErr.reason === 'insufficientPermissions') {
        if (!this.subscriberErrorNotified) {
          this.subscriberErrorNotified = true;
          this.log('Unable to access YouTube subscriber list; subscriber events disabled for this session.', { reason: apiErr.reason || apiErr.status }, { kind: 'warn' });
        }
        this.subscriberFeatureUnavailable = true;
        this.stopSubscriberWatcher();
        return;
      }
      throw apiErr;
    }

    const data = await res.json();
    if (!isCurrentPoll()) return;
    if (!Array.isArray(data.items) || data.items.length === 0) {
      if (!this.subscriberBaselineInitialized) {
        this.subscriberBaselineInitialized = true;
        this.persistSubscriberCache();
      }
      return;
    }

    const previousKeys = Array.from(this.seenSubscriberKeys);
    const batchKeys = [];
    const newEntries = [];
    let maxTimestamp = this.lastSubscriberTimestamp || 0;

    data.items.forEach((item) => {
      const snippet = item?.snippet || {};
      const subscriberSnippet = item?.subscriberSnippet || {};
      const publishedRaw = snippet?.publishedAt || subscriberSnippet?.publishedAt || '';
      const parsed = publishedRaw ? Date.parse(publishedRaw) : NaN;
      const publishedAt = Number.isFinite(parsed) ? parsed : Date.now();
      if (Number.isFinite(parsed) && parsed > maxTimestamp) {
        maxTimestamp = parsed;
      }
      const subscriberId = subscriberSnippet?.channelId || item?.id || '';
      const key = `${subscriberId}:${publishedAt}`;
      batchKeys.push(key);
      if (!this.seenSubscriberKeys.has(key)) {
        newEntries.push({ item, snippet, subscriberSnippet, publishedAt, key });
      }
    });

    if (!this.subscriberBaselineInitialized) {
      // myRecentSubscribers returns a snapshot, not a "new since last poll" feed.
      // Seed the initial snapshot without replaying pre-existing followers.
      this.seenSubscriberKeys = new Set(batchKeys.slice(0, SUBSCRIBER_CACHE_LIMIT));
      this.lastSubscriberTimestamp = maxTimestamp || this.lastSubscriberTimestamp;
      this.subscriberBaselineInitialized = true;
      this.persistSubscriberCache();
      this.debugLog('Established initial YouTube subscriber baseline.', {
        subscriberCount: this.seenSubscriberKeys.size
      });
      return;
    }

    const merged = [];
    const pushUnique = (value) => {
      if (!merged.includes(value)) {
        merged.push(value);
      }
    };
    batchKeys.forEach(pushUnique);
    previousKeys.forEach(pushUnique);
    const limited = merged.slice(0, SUBSCRIBER_CACHE_LIMIT);
    const cacheChanged = limited.length !== previousKeys.length ||
      limited.some((value, index) => value !== previousKeys[index]);
    if (cacheChanged) {
      this.seenSubscriberKeys = new Set(limited);
    }

    const timestampChanged = maxTimestamp > (this.lastSubscriberTimestamp || 0);
    if (timestampChanged) {
      this.lastSubscriberTimestamp = maxTimestamp;
    }
    if (cacheChanged || timestampChanged) {
      this.persistSubscriberCache();
    }

    if (!isCurrentPoll() || !newEntries.length) {
      return;
    }

    for (let index = newEntries.length - 1; index >= 0; index -= 1) {
      if (!isCurrentPoll()) return;
      const message = this.buildSubscriberEventMessage(newEntries[index]);
      if (message) {
        this.publish(message, { note: 'New YouTube subscriber relayed' });
      }
    }
  }

  persistSubscriberCache() {
    const keys = Array.from(this.seenSubscriberKeys).slice(0, SUBSCRIBER_CACHE_LIMIT);
    storage.set(SUBSCRIBER_CACHE_KEY, {
      keys,
      timestamp: this.lastSubscriberTimestamp || Date.now(),
      baselineInitialized: this.subscriberBaselineInitialized === true
    });
  }

  buildSubscriberEventMessage(entry) {
    if (!entry) {
      return null;
    }
    const { item, snippet, subscriberSnippet, publishedAt } = entry;
    const displayName = (subscriberSnippet?.title || snippet?.title || '').trim() || 'YouTube user';
    const avatar =
      subscriberSnippet?.thumbnails?.high?.url ||
      subscriberSnippet?.thumbnails?.default?.url ||
      subscriberSnippet?.thumbnails?.medium?.url ||
      '';
    const timestamp = Number.isFinite(publishedAt) ? publishedAt : Date.now();
    const payload = {
      platform: 'youtube',
      type: 'youtube',
      chatname: displayName,
      chatmessage: 'followed',
      event: 'followed',
      chatimg: avatar,
      timestamp,
      previewText: `${displayName} followed`,
      raw: { subscriber: item }
    };
    if (item?.id) {
      payload.sourceId = item.id;
    }
    if (subscriberSnippet?.channelId) {
      payload.userid = subscriberSnippet.channelId;
    }
    return payload;

  }

  async publishWithEmotes(message, options = {}) {
    if (!message) {
      return;
    }
    const { silent = true, note = null } = options;
    const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : () => true;
    if (!isCurrent()) return;

    if (typeof message.previewText !== 'string' || !message.previewText.length) {
      // textonly=true carries literal chatmessage text: do not HTML-parse/encode it or add emotes. HTML mode uses the provider/adapter safety boundary; Lite bypasses background.js.
      message.previewText = message.textonly ? String(message.chatmessage || '') : htmlToText(message.chatmessage || '');
    }

    // textonly=true carries literal chatmessage text: do not HTML-parse/encode it or add emotes. HTML mode uses the provider/adapter safety boundary; Lite bypasses background.js.
    if (this.emotes && message.chatmessage && !message.textonly) {
      try {
        message.chatmessage = await this.emotes.render(message.chatmessage, this.buildEmoteContext());
      } catch (err) {
        this.debugLog('Failed to render YouTube emotes', { error: err?.message || err });
      }
    }

    if (!isCurrent()) return;

    const publishOptions = { silent, preview: this.formatChatPreview(message) };
    if (note) {
      publishOptions.note = note;
    }
    this.publish(message, publishOptions);
  }

  buildEmoteContext() {

    const context = { platform: 'youtube' };
    if (this.activeBroadcast?.videoId) {
      context.videoId = this.activeBroadcast.videoId;
    }
    if (this.channelInfo?.title) {
      context.channelName = this.channelInfo.title.toLowerCase();
    }
    if (this.channelInfo?.id) {
      context.channelId = this.channelInfo.id;
      context.userId = this.channelInfo.id;
    }
    return context;
  }

  async prepareEmotesForChannel() {
    if (!this.emotes) {
      return;
    }
    const context = this.buildEmoteContext();
    if (!context.channelId && !context.channelName && !context.videoId) {
      return;
    }
    await this.emotes.prepareChannel(context).catch(() => {});
  }

  resolveEvent(snippet) {
    if (!snippet) {
      return null;
    }

    const rawType = typeof snippet.type === 'string' ? snippet.type.trim() : '';
    const normalized = rawType.toLowerCase();
    const hasJewelGiftDetails = Boolean(
      snippet.giftEventDetails ||
      snippet.giftDetails ||
      snippet.gift_event_details ||
      snippet.gift_details
    );

    if (normalized === 'giftevent' || hasJewelGiftDetails) {
      return 'jeweldonation';
    }

    if (!normalized || normalized === 'textmessageevent') {
      return null;
    }

    if (normalized === 'superchatevent' || normalized === 'superstickerevent' || normalized === 'fanfundingevent') {
      return null;
    }

    if (normalized === 'newsponsorevent') {
      return 'sponsorship';
    }

    if (normalized === 'membermilestonechatevent') {
      return 'membermilestone';
    }

    if (normalized === 'membershipgiftingevent' || snippet.membershipGiftingDetails) {
      return 'giftpurchase';
    }

    if (normalized === 'giftmembershipreceivedevent' || snippet.giftMembershipReceivedDetails) {
      return 'giftredemption';
    }

    return normalized;
  }

  formatChatPreview(chat) {
    if (!chat) {
      return 'New YouTube message';
    }

    const name = chat.chatname || 'YouTube user';
    const trimmed = getChatPreviewText(chat)
      .replace(/\s+/g, ' ')
      .trim();

    if (chat.event === 'superchat') {
      return trimmed ? `${name} sent a Super Chat: ${trimmed}` : `${name} sent a Super Chat`;
    }

    if (chat.event === 'supersticker') {
      return `${name} sent a Super Sticker`; // stickers rarely include text
    }

    if (chat.event && chat.event !== 'chat' && !trimmed) {
      return `${name} ${chat.event}`;
    }

    return trimmed ? `${name}: ${trimmed}` : name;
  }

  shouldAutoConnect() {
    return super.shouldAutoConnect() && this.isTokenValid();
  }
}

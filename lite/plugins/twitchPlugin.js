import { BasePlugin } from './basePlugin.js';
import { storage } from '../utils/storage.js';
import { safeHtml, htmlToText, getChatPreviewText } from '../utils/helpers.js';
import { loadScriptSequential } from '../../shared/utils/scriptLoader.js';
import { renderTwitchNativeEmotes } from '../../shared/utils/twitchEmotes.js';
import {
  createTwitchChatClient,
  createTmiClientFactory,
  TWITCH_CHAT_EVENTS,
  TWITCH_CHAT_STATUS
} from '../../providers/twitch/chatClient.js';

const TOKEN_KEY = 'twitch.token';
const LOCAL_TOKEN_SOURCE = 'sor-local-server';
const CLIENT_ID_KEY = 'twitch.clientId';
const CHANNEL_KEY = 'twitch.channel';
const TWITCH_BADGE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const TWITCH_BADGE_RETRY_TTL_MS = 60 * 1000;

const LEGACY_SHARED_CLIENT_ID = 'sjjsgy1sgzxmy346tdkghbyz4gtx0k';
const TWITCH_SCOPES = [
  'chat:read',
  'chat:edit',
  'bits:read',
  'channel:read:subscriptions',
  'channel:read:redemptions'
];

const TMI_SOURCES = [
  '../../shared/vendor/tmi.js'
];

let tmiLoaderPromise = null;


export class TwitchPlugin extends BasePlugin {
  constructor(options) {
    super({
      ...options,
      id: 'twitch',
      name: 'Twitch',
      description: 'Sign in for your channel, or choose another in Options.'
    });

    this.clientIdInput = null;
    this.channelInput = null;
    this.statusLabel = null;
    this.channelLabel = null;
    this.signOutBtn = null;
    this.authButton = null;

    this.token = storage.get(TOKEN_KEY, null);
    // Tokens from the previous browser-only implicit flow are not managed by
    // the local SoR token helper. Discard them during migration.
    if (this.token && this.token.authSource !== LOCAL_TOKEN_SOURCE) {
      storage.remove(TOKEN_KEY);
      this.token = null;
    }
    // The old shared client ID belongs to the hosted Social Stream app, not
    // this local SoR origin. Require the user's own registered Twitch app.
    if (storage.get(CLIENT_ID_KEY, '') === LEGACY_SHARED_CLIENT_ID) {
      storage.remove(CLIENT_ID_KEY);
    }
    this.identity = null;
    this.client = null;
    this.connectionAttempt = 0;
    this.chatConnectionGeneration = 0;
    this.channelUserId = null;
    this.badgeCatalog = null;
    this.badgeCatalogChannelId = null;
    this.badgeCatalogExpiresAt = 0;
    this.badgeCatalogPromise = null;
    this.chatClient = null;
    this.chatClientOffHandlers = [];
  }

  renderPrimary(container) {
    const statusLabel = document.createElement('div');
    statusLabel.className = 'source-card__subtext';
    statusLabel.textContent = '';
    statusLabel.hidden = true;

    const channelStatus = document.createElement('div');
    channelStatus.className = 'source-card__subtext';
    channelStatus.textContent = '';
    channelStatus.hidden = true;

    const controls = document.createElement('div');
    controls.className = 'plugin-actions';

    const authButton = document.createElement('button');
    authButton.type = 'button';
    authButton.className = 'btn';
    authButton.textContent = 'Sign in to Twitch';
    authButton.addEventListener('click', () => this.handleConnect());

    const signOut = document.createElement('button');
    signOut.type = 'button';
    signOut.className = 'btn btn--ghost';
    signOut.textContent = 'Sign out';
    signOut.addEventListener('click', () => this.signOut());
    signOut.disabled = !this.token;

    controls.append(authButton, signOut);

    container.append(statusLabel, channelStatus, controls);
    this.clientIdInput = null;
    this.channelInput = null;
    this.statusLabel = statusLabel;
    this.channelLabel = channelStatus;
    this.signOutBtn = signOut;
    this.authButton = authButton;

    this.refreshStatus();
    return container;
  }

  renderSettings(container) {
    const clientIdRow = document.createElement('div');
    clientIdRow.className = 'field';

    const clientIdLabel = document.createElement('label');
    clientIdLabel.className = 'field__label';
    clientIdLabel.htmlFor = 'twitch-client-id';
    clientIdLabel.textContent = 'Twitch Client ID';

    const clientIdInput = document.createElement('input');
    clientIdInput.id = 'twitch-client-id';
    clientIdInput.type = 'text';
    clientIdInput.autocomplete = 'off';
    clientIdInput.spellcheck = false;
    clientIdInput.readOnly = true;
    clientIdInput.placeholder = 'Loaded from local Twitch OAuth configuration';
    clientIdInput.value = storage.get(CLIENT_ID_KEY, '') || '';

    const clientIdHelp = document.createElement('small');
    clientIdHelp.className = 'field__help';
    clientIdHelp.textContent =
      'Configured by the local SoR server. Register http://localhost:8080/api/twitch/callback as the Twitch OAuth Redirect URL. The Client Secret stays in ~/.config/sor-stream-control/twitch-oauth-client.json.';

    clientIdRow.append(clientIdLabel, clientIdInput, clientIdHelp);
    container.append(clientIdRow);
    this.clientIdInput = clientIdInput;

    const channelRow = document.createElement('label');
    channelRow.className = 'field';

    const channelLabel = document.createElement('span');
    channelLabel.className = 'field__label';
    channelLabel.textContent = 'Channel (optional)';

    const channelInput = document.createElement('input');
    channelInput.type = 'text';
    channelInput.placeholder = 'Defaults to the authenticated channel';
    channelInput.value = storage.get(CHANNEL_KEY, '');
    channelInput.addEventListener('change', () => {
      storage.set(CHANNEL_KEY, channelInput.value.trim());
      this.refreshStatus();
    });

    channelRow.append(channelLabel, channelInput);
    container.append(channelRow);

    this.channelInput = channelInput;

    return container;
  }

  refreshStatus() {
    if (this.statusLabel) {
      if (this.token && !this.isTokenExpired()) {
        const name = this.identity?.display_name || this.identity?.login;
        this.statusLabel.innerHTML = name ? `Authorized as <strong>${safeHtml(name)}</strong>` : 'Authorized.';
        this.statusLabel.hidden = false;
      } else {
        this.statusLabel.textContent = '';
        this.statusLabel.hidden = true;
      }
    }

    if (this.channelLabel) {
      const channel = this.channelInput?.value.trim();
      if (channel) {
        this.channelLabel.textContent = `Configured channel: ${channel}`;
        this.channelLabel.hidden = false;
      } else {
        this.channelLabel.textContent = '';
        this.channelLabel.hidden = true;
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

  enable() {
    if (!this.messenger.getSessionId()) {
      throw new Error('Start a session before connecting Twitch.');
    }

    if (this.isTokenValid()) {
      this.connectToChat();
      return;
    }

    this.beginAuth();
  }

  disable() {
    this.connectionAttempt = (this.connectionAttempt || 0) + 1;
    if (this.chatClientOffHandlers?.length) {
      this.chatClientOffHandlers.forEach((off) => {
        try {
          off();
        } catch (err) {
          console.warn('Failed to remove Twitch chat listener', err);
        }
      });
    }
    this.chatClientOffHandlers = [];
    if (this.chatClient) {
      try {
        this.chatClient.destroy();
      } catch (err) {
        console.warn('Twitch chat client destroy failed', err);
      }
    }
    this.chatClient = null;
    this.client = null;
  }

  beginAuth() {
    fetch('/api/twitch/start', {
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.authorizationUrl || !data.client_id) {
          throw new Error(data.error || 'The SoR local server could not start Twitch sign-in. Configure twitch-oauth-client.json first.');
        }
        storage.set(CLIENT_ID_KEY, data.client_id);
        if (this.clientIdInput) {
          this.clientIdInput.value = data.client_id;
        }
        window.location.assign(data.authorizationUrl);
      })
      .catch((error) => {
        this.reportError(new Error(
          error?.message || 'Twitch sign-in failed. Check the SoR local server and Twitch OAuth configuration.'
        ));
      });
  }

  handleOAuthCallback() {
    throw new Error('Twitch authorization must return through the local SoR callback. Start sign-in again from SoR CAPTURE.');
  }

  async restoreLocalAuth() {
    try {
      const response = await fetch('/api/twitch/session', {
        headers: { Accept: 'application/json' },
        cache: 'no-store'
      });
      const data = await response.json().catch(() => ({}));
      if (data.client_id) {
        storage.set(CLIENT_ID_KEY, data.client_id);
        if (this.clientIdInput) this.clientIdInput.value = data.client_id;
      }
      if (!response.ok) {
        this.debugLog('Local Twitch auth helper is not configured or could not restore authorization.', {
          status: response.status,
          error: data.error || ''
        });
        return false;
      }
      if (!data.authenticated || !data.access_token) {
        return false;
      }
      this.applyLocalTokenResponse(data);
      this.debugLog('Restored Twitch authorization from the local SoR auth helper.');
      return true;
    } catch (error) {
      this.debugLog('Could not restore local Twitch authorization.', { error: error?.message || error });
      return false;
    }
  }

  applyLocalTokenResponse(data) {
    const accessToken = typeof data?.access_token === 'string' ? data.access_token.trim() : '';
    const expiresAt = Number(data?.expires_at);
    if (!accessToken) {
      throw new Error('The SoR local server returned no Twitch access token.');
    }
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new Error('The SoR local server returned an invalid or expired Twitch access token.');
    }

    const tokenData = {
      accessToken,
      tokenType: data.token_type || 'bearer',
      scope: typeof data.scope === 'string' ? data.scope : TWITCH_SCOPES.join(' '),
      expiresAt,
      authSource: LOCAL_TOKEN_SOURCE
    };
    storage.set(TOKEN_KEY, tokenData);
    this.token = tokenData;
    this.refreshStatus();
    return tokenData;
  }

  async ensureLocalAccessToken(options = {}) {
    const isCurrent = typeof options?.isCurrent === 'function' ? options.isCurrent : () => true;
    if (!isCurrent()) return false;

    if (
      this.token?.authSource === LOCAL_TOKEN_SOURCE &&
      !this.isTokenExpired() &&
      Number(this.token.expiresAt) > Date.now() + 60_000
    ) {
      return true;
    }

    let response;
    try {
      response = await fetch('/api/twitch/session', {
        headers: { Accept: 'application/json' },
        cache: 'no-store'
      });
    } catch (_) {
      if (!isCurrent()) return false;
      throw new Error('The SoR local server is unavailable. Restart sor-stream-control.service.');
    }

    if (!isCurrent()) return false;
    const data = await response.json().catch(() => ({}));
    if (!isCurrent()) return false;
    if (!response.ok || !data.authenticated || !data.access_token) {
      throw new Error(data.error || 'Twitch authorization is missing or expired. Sign in again through SoR CAPTURE.');
    }
    if (data.client_id) {
      storage.set(CLIENT_ID_KEY, data.client_id);
      if (this.clientIdInput) this.clientIdInput.value = data.client_id;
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

  async sendChatMessage(messageText) {
    const text = String(messageText || '').replace(/\s*\r?\n\s*/g, ' ').trim();
    if (!text) throw new Error('Twitch message cannot be empty.');
    if (this.state !== 'connected' || !this.chatClient) throw new Error('Twitch chat is not connected.');
    const tokenReady = await this.ensureLocalAccessToken();
    if (!tokenReady || !this.isTokenValid()) throw new Error('Twitch authorization is unavailable. Sign in again through SoR CAPTURE.');
    const scopes = Array.isArray(this.token.scope) ? this.token.scope : String(this.token.scope || '').split(/\s+/);
    if (!scopes.includes('chat:edit')) throw new Error('Twitch chat sending requires chat:edit. Sign out and authorize Twitch again.');
    return this.chatClient.sendMessage(text, this.channelName || this.identity?.login);
  }

  signOut({ localOnly = false } = {}) {
    this.disable();
    if (!localOnly) fetch('/api/twitch/signout', { method: 'POST' }).catch(() => {});
    storage.remove(TOKEN_KEY);
    this.token = null;
    this.identity = null;
    this.refreshStatus();
    this.setState('idle');
  }

  shouldAutoConnect() {
    return super.shouldAutoConnect() && this.isTokenValid();
  }

  async connectToChat() {
    if (!this.messenger.getSessionId()) {
      throw new Error('Start a session before connecting Twitch.');
    }
    const attempt = this.connectionAttempt = (this.connectionAttempt || 0) + 1;
    try {
      const tokenReady = await this.ensureLocalAccessToken({
        isCurrent: () => attempt === this.connectionAttempt
      });
      if (!tokenReady || attempt !== this.connectionAttempt) return;
      this.debugLog('Validating Twitch token before chat connect');
      await this.validateToken(attempt);
      if (attempt !== this.connectionAttempt) return;
      const channelName = this.resolveChannel();
      storage.set(CHANNEL_KEY, channelName);

      if (this.channelName !== channelName) {
        this.channelUserId = null;
      }
      this.channelName = channelName;

      await this.resolveChannelUserId(channelName, attempt);
      if (attempt !== this.connectionAttempt) return;
      this.ensureTwitchBadgeCatalog().catch((error) => {
        this.debugLog('Twitch badge catalogue warmup failed', { error: error?.message || error });
      });
      if (this.emotes) {
        const context = this.buildEmoteContext(channelName);
        await this.emotes.prepareChannel(context).catch(() => {});
        if (attempt !== this.connectionAttempt) return;
      }

      const chatClient = this.ensureChatClient();

      this.setState('connecting');

      const clientFactory = createTmiClientFactory(() => ensureTmiClient());
      this.debugLog('Initializing Twitch chat connection', {
        channel: channelName,
        identity: this.identity?.login
      });

      await chatClient.connect({
        channel: channelName,
        credentials: {
          token: this.token.accessToken,
          identity: this.identity
        },
        clientFactory
      });

      if (attempt !== this.connectionAttempt) return;
      this.client = chatClient.getClient();
    } catch (err) {
      if (attempt !== this.connectionAttempt) return;
      this.debugLog('Twitch connectToChat failed', { error: err?.message || err });
      this.reportError(err);
    }
  }

  ensureChatClient() {
    if (!this.chatClient) {
      const chatClient = createTwitchChatClient({
        logger: this,
        tokenProvider: async () => {
          // Keep the refresh callback valid for this client's lifetime, not a
          // single manual Connect attempt. Manual retries may reuse this client.
          const isCurrent = () => this.chatClient === chatClient;
          const tokenReady = await this.ensureLocalAccessToken({ isCurrent });
          if (!tokenReady || !isCurrent()) return null;
          return {
            token: this.token?.accessToken || null,
            identity: this.identity || null
          };
        },
        formatters: {
          sanitize: safeHtml,
          avatarUrl
        }
      });
      this.chatClient = chatClient;
      this.chatClientOffHandlers = [];
    }

    if (!Array.isArray(this.chatClientOffHandlers)) {
      this.chatClientOffHandlers = [];
    }
    if (!this.chatClientOffHandlers.length) {
      const add = (event, handler) => {
        const off = this.chatClient.on(event, handler);
        this.chatClientOffHandlers.push(off);
      };

      add(TWITCH_CHAT_EVENTS.STATUS, (payload) => this.handleChatStatus(payload));
      add(TWITCH_CHAT_EVENTS.MESSAGE, (payload) => {
        this.handleChatMessage(payload).catch((err) => {
          this.debugLog('Failed to handle Twitch chat message', { error: err?.message || err });
        });
      });
      add(TWITCH_CHAT_EVENTS.MEMBERSHIP, (payload) => {
        this.handleChatMembership(payload).catch((err) => {
          this.debugLog('Failed to handle Twitch membership event', { error: err?.message || err });
        });
      });
      add(TWITCH_CHAT_EVENTS.RAID, (payload) => {
        this.handleChatRaid(payload).catch((err) => {
          this.debugLog('Failed to handle Twitch raid/host event', { error: err?.message || err });
        });
      });
      add(TWITCH_CHAT_EVENTS.NOTICE, (payload) => this.handleChatNotice(payload));
      add(TWITCH_CHAT_EVENTS.CLEAR_CHAT, (payload) => this.handleChatClear(payload));
      add(TWITCH_CHAT_EVENTS.WHISPER, (payload) => this.handleChatWhisper(payload));
      add(TWITCH_CHAT_EVENTS.ERROR, (error) => this.handleChatError(error));
    }

    return this.chatClient;
  }

  async validateToken(attempt = this.connectionAttempt) {
    const res = await fetch('https://id.twitch.tv/oauth2/validate', {
      headers: {
        Authorization: `OAuth ${this.token.accessToken}`
      }
    });

    if (attempt !== this.connectionAttempt) return;
    if (!res.ok) {
      this.signOut();
      this.reportError(new Error('Twitch token invalid or expired. Please reconnect.'));
      return;
    }

    const data = await res.json();
    if (attempt !== this.connectionAttempt) return;
    this.identity = {
      login: data.login,
      userId: data.user_id,
      display_name: data.login,
      scopes: data.scopes || []
    };
    this.debugLog('Validated Twitch token response', {
      login: data.login,
      userId: data.user_id,
      scopes: data.scopes
    });

    if (this.statusLabel) {
      this.statusLabel.innerHTML = `Authorized as <strong>${safeHtml(this.identity.login)}</strong>`;
    }
    return this.identity;
  }

  resolveChannel() {
    const inputChannel = this.channelInput?.value.trim();
    const resolved = inputChannel ? sanitizeChannel(inputChannel) : sanitizeChannel(this.identity?.login || '');
    if (!resolved) {
      throw new Error('Unable to determine Twitch channel.');
    }
    return resolved;
  }

  handleChatStatus({ status, meta = {} }) {
    switch (status) {
      case TWITCH_CHAT_STATUS.CONNECTING:
        this.chatConnectionGeneration = (this.chatConnectionGeneration || 0) + 1;
        if (this.state !== 'connecting') {
          this.setState('connecting');
        }
        break;
      case TWITCH_CHAT_STATUS.CONNECTED:
        this.client = this.chatClient?.getClient() || null;
        // A successful IRC socket handshake is not enough: wait for tmi.js to
        // confirm that this client joined the configured channel.
        if (meta?.joined !== true) {
          if (this.state !== 'connecting') this.setState('connecting');
          if (this.statusNode) {
            this.statusNode.title = 'Twitch IRC is connected; waiting to join the configured channel.';
          }
          break;
        }
        if (this.state !== 'connected') {
          this.setState('connected');
          this.log('Joined Twitch chat.', { channel: this.channelName || meta.channel || '' });
        }
        break;
      case TWITCH_CHAT_STATUS.DISCONNECTED:
      case TWITCH_CHAT_STATUS.ERROR:
      case TWITCH_CHAT_STATUS.IDLE:
      default:
        if (status === TWITCH_CHAT_STATUS.DISCONNECTED) {
          this.log('Twitch socket disconnected', { reason: meta?.reason || 'unknown' });
        }
        if (this.state !== 'idle') {
          this.setState('idle');
        }
        this.client = null;
        break;
    }
  }

  async handleChatMessage(payload) {
    if (!payload) {
      return;
    }
    const tags = payload.raw?.tags || {};
    const channel = payload.raw?.channel || this.channelName || storage.get(CHANNEL_KEY, '');
    this.debugLog('Received Twitch chat message', {
      channel,
      messageType: payload.event,
      tags,
      message: payload.rawMessage,
      self: payload.isSelf
    });
    await this.publishWithDecorations(payload, {
      channel,
      overrides: { userId: tags?.['room-id'] || tags?.roomId },
      rawMessage: payload.rawMessage || '',
      silent: true
    });
  }

  async handleChatMembership(payload) {
    if (!payload) {
      return;
    }
    const channel = payload.raw?.channel || this.channelName || storage.get(CHANNEL_KEY, '');
    const userstate = payload.raw?.userstate || {};
    const baseOptions = {
      channel,
      overrides: { userId: userstate?.['room-id'] || userstate?.roomId },
      rawMessage: payload.rawMessage || '',
      silent: false
    };

    switch (payload.event) {
      case 'new_subscriber':
      case 'resub':
        this.debugLog('Received Twitch subscription', {
          channel,
          event: payload.event,
          user: payload.chatname,
          userstate
        });
        await this.publishWithDecorations(payload, {
          ...baseOptions,
          note: payload.event === 'resub' ? 'Twitch resubscription' : 'New Twitch subscription'
        });
        break;
      case 'subscription_gift':
        this.debugLog('Received Twitch gifted sub', {
          channel,
          recipient: payload.raw?.recipient,
          userstate
        });
        await this.publishWithDecorations(payload, {
          ...baseOptions,
          note: payload.chatname === 'Anonymous' ? 'Anonymous gifted sub' : 'Twitch gifted sub'
        });
        break;
      case 'cheer':
        this.debugLog('Received Twitch cheer', {
          channel,
          bits: payload.bits,
          userstate
        });
        await this.publishWithDecorations(payload, {
          ...baseOptions,
          silent: false,
          note: 'Twitch cheer'
        });
        break;
      default:
        this.debugLog('Unhandled Twitch membership event', { event: payload.event });
        break;
    }
  }

  async handleChatRaid(payload) {
    if (!payload) {
      return;
    }
    const channel = payload.raw?.channel || this.channelName || storage.get(CHANNEL_KEY, '');
    const note = payload.event === 'raid' ? 'Incoming raid' : 'New host';
    this.debugLog('Received Twitch raid/host', {
      channel,
      event: payload.event,
      viewers: payload.viewers,
      chatname: payload.chatname
    });
    await this.publishWithDecorations(payload, {
      channel,
      silent: false,
      note
    });
  }

  handleChatNotice(payload) {
    if (!payload) {
      return;
    }
    this.debugLog('Twitch notice event', payload);
  }

  handleChatClear(payload) {
    if (!payload) {
      return;
    }
    this.debugLog('Twitch clear chat event', payload);
  }

  handleChatWhisper(payload) {
    if (!payload) {
      return;
    }
    this.debugLog('Twitch whisper event', payload);
  }

  handleChatError(error) {
    if (!error) {
      return;
    }
    this.debugLog('Twitch chat error', { error: error?.message || error });
    this.reportError(error);
  }

  async ensureTwitchBadgeCatalog() {
    const channelId = this.channelUserId ? String(this.channelUserId) : '';
    if (
      this.badgeCatalog &&
      this.badgeCatalogChannelId === channelId &&
      Date.now() < this.badgeCatalogExpiresAt
    ) {
      return this.badgeCatalog;
    }
    if (this.badgeCatalogPromise) return this.badgeCatalogPromise;

    const accessToken = this.token?.accessToken;
    const clientId = storage.get(CLIENT_ID_KEY, '');
    if (!accessToken || !clientId) return new Map();

    const requestBadgeSets = async (endpoint) => {
      const response = await fetch(endpoint, {
        headers: {
          'Client-Id': clientId,
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json'
        },
        cache: 'no-store'
      });
      if (!response.ok) {
        throw new Error(`Twitch badge lookup failed (${response.status}).`);
      }
      const result = await response.json().catch(() => null);
      if (!result || !Array.isArray(result.data)) {
        throw new Error('Twitch returned an invalid badge catalogue.');
      }
      return result.data;
    };

    const load = async () => {
      let failures = 0;
      const globalResult = await requestBadgeSets('https://api.twitch.tv/helix/chat/badges/global')
        .then((data) => ({ data }))
        .catch((error) => {
          failures += 1;
          this.debugLog('Global Twitch badge lookup failed', { error: error?.message || error });
          return { data: [] };
        });
      const channelResult = channelId
        ? await requestBadgeSets(`https://api.twitch.tv/helix/chat/badges?broadcaster_id=${encodeURIComponent(channelId)}`)
            .then((data) => ({ data }))
            .catch((error) => {
              failures += 1;
              this.debugLog('Channel Twitch badge lookup failed', { error: error?.message || error });
              return { data: [] };
            })
        : { data: [] };

      const catalog = new Map();
      const addSets = (sets) => {
        sets.forEach((set) => {
          if (!set || typeof set.set_id !== 'string' || !Array.isArray(set.versions)) return;
          set.versions.forEach((version) => {
            if (!version || version.id === undefined || version.id === null) return;
            const url = version.image_url_2x || version.image_url_1x || version.image_url_4x;
            if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return;
            catalog.set(`${set.set_id}/${String(version.id)}`, {
              setId: set.set_id,
              version: String(version.id),
              url,
              title: version.title || version.description || set.set_id,
              description: version.description || ''
            });
          });
        });
      };

      addSets(globalResult.data);
      // Channel artwork overrides a global set only when the exact set/version key overlaps.
      addSets(channelResult.data);

      this.badgeCatalog = catalog;
      this.badgeCatalogChannelId = channelId;
      this.badgeCatalogExpiresAt = Date.now() + (failures ? TWITCH_BADGE_RETRY_TTL_MS : TWITCH_BADGE_CACHE_TTL_MS);
      return catalog;
    };

    this.badgeCatalogPromise = load().finally(() => {
      this.badgeCatalogPromise = null;
    });
    return this.badgeCatalogPromise;
  }

  decorateTwitchBadges(payload) {
    if (!payload || (payload.platform || payload.type) !== 'twitch') return;

    const rawTags = payload.raw?.tags || payload.raw?.userstate || {};
    const badgeSource = payload.badges || rawTags.badges;
    let entries = [];
    if (typeof badgeSource === 'string') {
      entries = badgeSource.split(',').map((entry) => {
        const separator = entry.indexOf('/');
        return separator > 0
          ? [entry.slice(0, separator).trim(), entry.slice(separator + 1).trim()]
          : null;
      }).filter((entry) => entry && entry[0] && entry[1]);
    } else if (badgeSource && typeof badgeSource === 'object' && !Array.isArray(badgeSource)) {
      entries = Object.entries(badgeSource).filter(([setId, version]) =>
        Boolean(setId) && version !== undefined && version !== null && String(version).length
      );
    }
    if (!entries.length) {
      payload.chatbadges = [];
      return;
    }

    const channelId = this.channelUserId ? String(this.channelUserId) : '';
    const hasChannelCatalog = this.badgeCatalog instanceof Map &&
      this.badgeCatalogChannelId === channelId;
    const catalog = hasChannelCatalog ? this.badgeCatalog : null;

    // Badge artwork is optional presentation data. Refresh it in the background,
    // but never make message publication wait for Twitch Helix.
    if (!catalog || Date.now() >= this.badgeCatalogExpiresAt) {
      this.ensureTwitchBadgeCatalog().catch((error) => {
        this.debugLog('Twitch badge rendering data unavailable', { error: error?.message || error });
      });
    }

    const badgeInfo = payload.badgeInfo || rawTags['badge-info'] || {};
    const resolvedBadges = [];
    entries.forEach(([setId, version]) => {
      const resolved = catalog?.get(`${setId}/${String(version)}`);
      if (!resolved) return;
      const months = badgeInfo && typeof badgeInfo === 'object' ? badgeInfo[setId] : null;
      const title = months ? `${resolved.title} · ${months} months` : resolved.title;
      resolvedBadges.push({
        type: 'image',
        setId: resolved.setId,
        version: resolved.version,
        url: resolved.url,
        alt: title,
        title
      });
    });
    payload.chatbadges = resolvedBadges;
  }

  async publishWithDecorations(payload, { channel, overrides = {}, rawMessage = '', silent = true, note = null } = {}) {
    if (!payload) {
      return;
    }

    const connectionAttempt = this.connectionAttempt;
    const chatConnectionGeneration = this.chatConnectionGeneration || 0;
    const isCurrentConnection = () =>
      connectionAttempt === this.connectionAttempt &&
      chatConnectionGeneration === (this.chatConnectionGeneration || 0) &&
      this.state === 'connected';
    if (!isCurrentConnection()) return;

    if ((payload.platform || payload.type) === 'twitch') {
      try {
        this.decorateTwitchBadges(payload);
      } catch (error) {
        this.debugLog('Twitch badge rendering data unavailable', { error: error?.message || error });
      }
    }

    if (typeof rawMessage === 'string' && rawMessage.length) {
      payload.previewText = rawMessage;
    } else if (typeof payload.previewText !== 'string' || !payload.previewText.length) {
      // textonly=true carries literal chatmessage text: do not HTML-parse/encode it or add emotes. HTML mode uses the provider/adapter safety boundary; Lite bypasses background.js.
      payload.previewText = payload.textonly ? String(payload.chatmessage || '') : htmlToText(payload.chatmessage || '');
    }

    const context = this.buildEmoteContext(channel, overrides);
    // textonly=true carries literal chatmessage text: do not HTML-parse/encode it or add emotes. HTML mode uses the provider/adapter safety boundary; Lite bypasses background.js.
    const textOnly = Boolean(payload.textonly);
    const twitchEmotes = payload?.raw?.tags?.emotes || null;
    const nativeEmoteSource =
      typeof rawMessage === 'string' && rawMessage.length
        ? rawMessage
        : typeof payload.rawMessage === 'string' && payload.rawMessage.length
          ? payload.rawMessage
          : '';

    let replyPrefix = '';
    let replySeparator = '';
    if (typeof payload.chatmessage === 'string') {
      const replyMatch = payload.chatmessage.match(/^(<i><small>[\s\S]*?<\/small><\/i>)([\s\S]*)/i);
      if (replyMatch) {
        replyPrefix = replyMatch[1];
        const remainder = replyMatch[2] || '';
        const separatorMatch = remainder.match(/^((?:&nbsp;|\s)+)/);
        replySeparator = separatorMatch ? separatorMatch[1] : ' ';
      }
    }

    // textonly=true carries literal chatmessage text: do not HTML-parse/encode it or add emotes. HTML mode uses the provider/adapter safety boundary; Lite bypasses background.js.
    if (!textOnly && twitchEmotes && nativeEmoteSource && typeof renderTwitchNativeEmotes === 'function') {
      try {
        const renderedNativeMessage = renderTwitchNativeEmotes(nativeEmoteSource, twitchEmotes, {
          // textonly=true carries literal chatmessage text: do not HTML-parse/encode it or add emotes. HTML mode uses the provider/adapter safety boundary; Lite bypasses background.js.
          textOnly,
          escapeHtml: safeHtml,
          imageClassName: 'native-emote',
          imageAttributes: { loading: 'lazy', decoding: 'async' },
          textIsSafe: false
        });
        if (replyPrefix) {
          payload.chatmessage = `${replyPrefix}${replySeparator || ' '}${renderedNativeMessage}`;
        } else {
          payload.chatmessage = renderedNativeMessage;
        }
      } catch (err) {
        this.debugLog('Failed to render native Twitch emotes', { error: err?.message || err });
      }
    } else if (!payload.chatmessage && rawMessage && !payload.meta?.gifLabel) {
      // Match the payload format: keep plain fallback text literal; encode only HTML-mode output.
      payload.chatmessage = textOnly ? String(rawMessage) : safeHtml(rawMessage);
    }

    // textonly=true carries literal chatmessage text: do not HTML-parse/encode it or add emotes. HTML mode uses the provider/adapter safety boundary; Lite bypasses background.js.
    if (this.emotes && payload.chatmessage && !textOnly) {
      try {
        payload.chatmessage = await this.emotes.render(payload.chatmessage, context);
      } catch (err) {
        this.debugLog('Failed to render Twitch emotes', { error: err?.message || err });
      }
    }

    if (!isCurrentConnection()) return;

    const options = { silent };
    if (note) {
      options.note = note;
    }
    options.preview = this.formatChatPreview(payload);
    this.publish(payload, options);
  }

  buildEmoteContext(channel, overrides = {}) {
    const context = {
      platform: 'twitch'
    };
    const normalizedChannel = channel ? sanitizeChannel(channel) : (this.channelName ? sanitizeChannel(this.channelName) : '');
    if (normalizedChannel) {
      context.channelName = normalizedChannel;
    }

    const overrideId = overrides?.userId || overrides?.channelId;
    if (overrideId) {
      this.channelUserId = String(overrideId);
    }

    if (!this.channelUserId && this.identity?.userId && normalizedChannel && sanitizeChannel(this.identity.login) === normalizedChannel) {
      this.channelUserId = String(this.identity.userId);
    }

    if (this.channelUserId) {
      context.userId = String(this.channelUserId);
      context.channelId = String(this.channelUserId);
    }

    return context;
  }

  async resolveChannelUserId(channelName, attempt = this.connectionAttempt) {
    const normalized = sanitizeChannel(channelName || '');
    if (!normalized) {
      return null;
    }
    if (this.channelUserId) {
      return this.channelUserId;
    }
    if (this.identity?.userId && sanitizeChannel(this.identity.login || '') === normalized) {
      this.channelUserId = String(this.identity.userId);
      return this.channelUserId;
    }
    try {
      const fetched = await this.fetchTwitchUserId(normalized);
      if (attempt !== this.connectionAttempt) return null;
      if (fetched) {
        this.channelUserId = String(fetched);
        return this.channelUserId;
      }
    } catch (err) {
      this.debugLog('Twitch user ID lookup failed', { error: err?.message || err });
    }
    return null;
  }

  async fetchTwitchUserId(username) {
    if (!username) {
      return null;
    }
    const url = `https://api.socialstream.ninja/twitch/user?username=${encodeURIComponent(username)}`;
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Lookup failed (${response.status})`);
    }
    const data = await response.json().catch(() => null);
    const id = data && data.data && data.data[0] && data.data[0].id ? data.data[0].id : null;
    return id ? String(id) : null;
  }

  formatChatPreview(chat) {
    if (!chat) {
      return 'New Twitch message';
    }

    const name = chat.chatname || 'Twitch user';
    const trimmed = getChatPreviewText(chat)
      .replace(/\s+/g, ' ')
      .trim();

    if (chat.event === 'bits' && chat.bits) {
      const bits = Number.isFinite(chat.bits) ? chat.bits : parseInt(chat.bits, 10);
      const bitLabel = Number.isFinite(bits) ? `${bits} bit${bits === 1 ? '' : 's'}` : 'bits';
      return trimmed ? `${name} cheered ${bitLabel}: ${trimmed}` : `${name} cheered ${bitLabel}`;
    }

    if (chat.event && chat.event !== 'message' && !trimmed) {
      return `${name} ${chat.event}`;
    }

    return trimmed ? `${name}: ${trimmed}` : name;
  }

}

async function ensureTmiClient() {
  if (window.tmi?.Client) {
    return window.tmi;
  }

  if (!tmiLoaderPromise) {
    tmiLoaderPromise = (async () => {
      await loadScriptSequential(TMI_SOURCES, { timeout: 20000 });
      return window.tmi;
    })();
  }

  const library = await tmiLoaderPromise;
  if (!library || !library.Client) {
    throw new Error('tmi.js loaded but Twitch client is unavailable.');
  }
  return library;
}

function sanitizeChannel(value) {
  return value.replace(/^#+/, '').trim().toLowerCase();
}

function avatarUrl(username) {
  if (!username) return '';
  return `https://api.socialstream.ninja/twitch/large?username=${encodeURIComponent(username)}`;
}

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { parseYouTubeLiveChatEmotes } = require('./youtube-live-chat-emotes.cjs');

const ROOT = path.resolve(__dirname, '..');
const HOST = process.env.SOR_HOST || '127.0.0.1';
const PORT = Number(process.env.SOR_PORT || 8080);
const ORIGIN = `http://${HOST}:${PORT}`;
// The server binds to loopback IPv4 by default. Accept both loopback URL
// hostnames so Twitch can use localhost while Google's registered callback
// continues to use 127.0.0.1.
const LOCAL_HOSTS = new Set([ `${HOST}:${PORT}`, `127.0.0.1:${PORT}`, `localhost:${PORT}` ]);
const LOCAL_ORIGINS = new Set([...LOCAL_HOSTS].map((host) => `http://${host}`));
const REDIRECT_URI = process.env.SOR_GOOGLE_REDIRECT_URI || `${ORIGIN}/api/youtube/callback`;
const TWITCH_REDIRECT_URI = process.env.SOR_TWITCH_REDIRECT_URI || ('http://localhost:' + PORT + '/api/twitch/callback');
const CONFIG_DIR = path.join(os.homedir(), '.config', 'sor-stream-control');
const CLIENT_FILE = path.join(CONFIG_DIR, 'google-oauth-client.json');
const TOKEN_FILE = path.join(CONFIG_DIR, 'youtube-token.json');
const TWITCH_CLIENT_FILE = path.join(CONFIG_DIR, 'twitch-oauth-client.json');
const TWITCH_TOKEN_FILE = path.join(CONFIG_DIR, 'twitch-token.json');
// Lite reads broadcasts, videos, live chat, and recent subscribers; the
// creator composer also inserts text messages into the active live chat.
const SCOPES = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/youtube.force-ssl'
];
const TWITCH_SCOPES = [
  'chat:read',
  'chat:edit',
  'bits:read',
  'channel:read:subscriptions',
  'channel:read:redemptions'
];
const pendingAuthorizations = new Map();
const chatRelayRooms = new Map();
const youtubeEmoteMetadataCache = new Map();
const YOUTUBE_EMOTE_CACHE_TTL_MS = 15 * 60 * 1000;
const YOUTUBE_EMOTE_CACHE_MAX = 32;
const CHAT_RELAY_HISTORY_LIMIT = 100;
const CHAT_RELAY_MAX_PAYLOAD_BYTES = 128 * 1024;
const CHAT_RELAY_MAX_ROOMS = 64;
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.webm': 'video/webm'
};

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function loadClientConfig() {
  const envClientId = (process.env.SOR_GOOGLE_CLIENT_ID || '').trim();
  const envClientSecret = (process.env.SOR_GOOGLE_CLIENT_SECRET || '').trim();
  if (envClientId && envClientSecret) {
    return { clientId: envClientId, clientSecret: envClientSecret };
  }
  if (!fs.existsSync(CLIENT_FILE)) {
    throw new Error(`Google OAuth client file not found: ${CLIENT_FILE}`);
  }
  const parsed = JSON.parse(fs.readFileSync(CLIENT_FILE, 'utf8'));
  if (parsed.installed && !parsed.web) {
    throw new Error('This is a Desktop/Installed OAuth client. Create a Web application OAuth client for the local SoR callback URL.');
  }
  const client = parsed.web || parsed;
  if (!client.client_id || !client.client_secret) {
    throw new Error('The Google OAuth JSON must contain client_id and client_secret. Create a Web application OAuth client.');
  }
  return { clientId: client.client_id, clientSecret: client.client_secret };
}

function loadTwitchClientConfig() {
  if (!fs.existsSync(TWITCH_CLIENT_FILE)) {
    throw new Error(`Twitch OAuth client file not found: ${TWITCH_CLIENT_FILE}`);
  }
  const parsed = JSON.parse(fs.readFileSync(TWITCH_CLIENT_FILE, 'utf8'));
  const clientId = String(parsed.client_id || parsed.clientId || '').trim();
  const clientSecret = String(parsed.client_secret || parsed.clientSecret || '').trim();
  if (!clientId || !clientSecret) {
    throw new Error('The Twitch OAuth client file must contain client_id and client_secret.');
  }
  return { clientId, clientSecret };
}

function readTwitchTokenFile() {
  try {
    return JSON.parse(fs.readFileSync(TWITCH_TOKEN_FILE, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function saveTwitchTokenFile(token) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(CONFIG_DIR, 0o700); } catch (_) {}
  const temporary = `${TWITCH_TOKEN_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(token, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, TWITCH_TOKEN_FILE);
  try { fs.chmodSync(TWITCH_TOKEN_FILE, 0o600); } catch (_) {}
}

function removeTwitchTokenFile() {
  try { fs.unlinkSync(TWITCH_TOKEN_FILE); } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

async function exchangeTwitchForm(body) {
  const response = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.message || result.error_description || result.error || `Twitch token endpoint returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return result;
}

async function getFreshTwitchToken() {
  let saved = readTwitchTokenFile();
  if (!saved) return null;
  if (saved.access_token && Number(saved.expires_at) > Date.now() + 60_000) return saved;
  if (!saved.refresh_token) return null;

  const client = loadTwitchClientConfig();
  const refreshed = await exchangeTwitchForm({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: saved.refresh_token
  });
  const scopes = Array.isArray(refreshed.scope)
    ? refreshed.scope.join(' ')
    : (refreshed.scope || saved.scope || TWITCH_SCOPES.join(' '));
  saved = {
    ...saved,
    access_token: refreshed.access_token,
    refresh_token: refreshed.refresh_token || saved.refresh_token,
    token_type: refreshed.token_type || saved.token_type || 'bearer',
    scope: scopes,
    expires_at: Date.now() + Math.max((Number(refreshed.expires_in) || 3600) - 60, 0) * 1000,
    refreshed_at: new Date().toISOString()
  };
  if (!saved.access_token) throw new Error('Twitch refresh response did not contain an access token.');
  saveTwitchTokenFile(saved);
  return saved;
}

function readTokenFile() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function saveTokenFile(token) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(CONFIG_DIR, 0o700); } catch (_) {}
  const temporary = `${TOKEN_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(token, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, TOKEN_FILE);
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch (_) {}
}

function removeTokenFile() {
  try { fs.unlinkSync(TOKEN_FILE); } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

async function exchangeForm(body) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error_description || result.error || `Google token endpoint returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return result;
}

async function getFreshToken({ forceRefresh = false } = {}) {
  let saved = readTokenFile();
  if (!saved) return null;
  if (!forceRefresh && saved.access_token && Number(saved.expires_at) > Date.now() + 60_000) return saved;
  if (!saved.refresh_token) {
    if (forceRefresh) {
      throw new Error('The saved YouTube authorization has no refresh token. Sign in again through SoR CAPTURE.');
    }
    return saved.access_token && Number(saved.expires_at) > Date.now() ? saved : null;
  }

  const client = loadClientConfig();
  const refreshed = await exchangeForm({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: saved.refresh_token,
    grant_type: 'refresh_token'
  });
  if (!refreshed.access_token) {
    throw new Error('Google refresh response did not contain an access token.');
  }
  saved = {
    ...saved,
    access_token: refreshed.access_token,
    refresh_token: refreshed.refresh_token || saved.refresh_token,
    token_type: refreshed.token_type || saved.token_type || 'Bearer',
    scope: refreshed.scope || saved.scope || SCOPES.join(' '),
    expires_at: Date.now() + Math.max((Number(refreshed.expires_in) || 3600) - 60, 0) * 1000,
    refreshed_at: new Date().toISOString()
  };
  saveTokenFile(saved);
  return saved;
}

async function fetchYouTubeLiveChatEmotes(videoId) {
  const cached = youtubeEmoteMetadataCache.get(videoId);
  if (cached && Date.now() - cached.timestamp < YOUTUBE_EMOTE_CACHE_TTL_MS) {
    return cached.emotes;
  }

  const pageUrl = new URL('https://www.youtube.com/live_chat');
  pageUrl.searchParams.set('is_popout', '1');
  pageUrl.searchParams.set('v', videoId);

  const headers = {
    Accept: 'text/html,application/xhtml+xml',
    'Accept-Language': 'en-US,en;q=0.9',
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  };
  const token = await getFreshToken().catch(() => null);
  if (token?.access_token) {
    // The local server keeps OAuth credentials off the browser and uses them
    // only while requesting YouTube's own live-chat metadata page.
    headers.Authorization = `Bearer ${token.access_token}`;
  }

  const response = await fetch(pageUrl.toString(), {
    method: 'GET',
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(12000)
  });
  const finalUrl = new URL(response.url || pageUrl.toString());
  if (!['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(finalUrl.hostname)) {
    throw new Error('YouTube redirected the live-chat metadata request to an unexpected host.');
  }
  if (!response.ok) {
    throw new Error(`YouTube live-chat metadata returned HTTP ${response.status}.`);
  }

  const html = await response.text();
  if (Buffer.byteLength(html, 'utf8') > 15 * 1024 * 1024) {
    throw new Error('YouTube live-chat metadata page exceeded the 15 MiB safety limit.');
  }
  const emotes = parseYouTubeLiveChatEmotes(html);
  if (!Object.keys(emotes).length) {
    throw new Error('The YouTube live-chat page did not expose its emoji picker metadata.');
  }

  if (youtubeEmoteMetadataCache.size >= YOUTUBE_EMOTE_CACHE_MAX) {
    const oldestKey = youtubeEmoteMetadataCache.keys().next().value;
    if (oldestKey) youtubeEmoteMetadataCache.delete(oldestKey);
  }
  youtubeEmoteMetadataCache.set(videoId, { emotes, timestamp: Date.now() });
  return emotes;
}

function assertLocalHost(req) {
  if (!LOCAL_HOSTS.has(req.headers.host)) {
    const error = new Error(`Use ${ORIGIN} or http://localhost:${PORT} to open SoR STREAM CONTROL.`);
    error.status = 403;
    throw error;
  }
}

function assertLocalRequest(req) {
  assertLocalHost(req);
  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGINS.has(origin)) {
    const error = new Error('Request origin is not allowed by the local SoR server.');
    error.status = 403;
    throw error;
  }
}

function htmlPage(title, message, isError = false) {
  const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><body style="margin:0;padding:2rem;background:#202124;color:#e8edf4;font:16px/1.5 system-ui,sans-serif"><main style="max-width:42rem;margin:5vh auto;padding:2rem;background:#28292c;border-radius:14px"><h1>${escape(title)}</h1><p>${escape(message)}</p>${isError ? '<p>Return to the SoR CAPTURE dock, check the local authentication setup, and try again.</p>' : '<p>You can close this tab and return to OBS.</p>'}<p><a style="color:#8ab4f8" href="/lite/index.html?view=dock">Open SoR STREAM CONTROL</a></p></main></body></html>`;
}


function getChatRelaySession(url) {
  const sessionId = (url.searchParams.get('session') || '').trim();
  if (!sessionId || sessionId.length > 160 || /[\u0000-\u001f]/.test(sessionId)) {
    const error = new Error('A valid chat relay session ID is required.');
    error.status = 400;
    throw error;
  }
  return sessionId;
}

function getChatRelayRoom(sessionId) {
  let room = chatRelayRooms.get(sessionId);
  if (room) return room;
  if (chatRelayRooms.size >= CHAT_RELAY_MAX_ROOMS) {
    const evictable = [...chatRelayRooms.entries()]
      .filter(([, candidate]) => candidate.subscribers.size === 0)
      .sort((a, b) => a[1].lastActivity - b[1].lastActivity)[0];
    if (!evictable) {
      const error = new Error('The local chat relay is at capacity. Close an unused chat dock and retry.');
      error.status = 503;
      throw error;
    }
    chatRelayRooms.delete(evictable[0]);
  }
  room = {
    subscribers: new Set(),
    events: [],
    nextEventId: 1,
    lastActivity: Date.now(),
    lastClearPublishedAt: 0
  };
  chatRelayRooms.set(sessionId, room);
  return room;
}

function writeChatRelayEvent(res, event) {
  if (!res.destroyed && !res.writableEnded) {
    res.write(`id: ${event.id}\ndata: ${JSON.stringify(event.message)}\n\n`);
  }
}

function handleChatRelayEvents(req, res, url) {
  assertLocalRequest(req);
  const sessionId = getChatRelaySession(url);
  const room = getChatRelayRoom(sessionId);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();
  room.subscribers.add(res);
  room.lastActivity = Date.now();

  const rawLastEventId = req.headers['last-event-id'];
  const lastEventId = rawLastEventId && /^\d+$/.test(rawLastEventId) ? Number(rawLastEventId) : null;
  const replayCandidates = lastEventId === null ? room.events : room.events.filter(event => event.id > lastEventId);
  const replay = replayCandidates.filter(event => {
    const message = event.message;
    if (message?.type !== 'sor-control') return true;
    if (message.action === 'clear' || message.action === 'activity-log') return true;
    // A brand-new CHAT page must never re-send an old creator command. Only
    // EventSource reconnections with Last-Event-ID may receive missed commands.
    return lastEventId !== null && ['send-message', 'send-result', 'auth-updated', 'provider-signout'].includes(message.action);
  });
  replay.forEach(event => writeChatRelayEvent(res, event));

  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) res.write(': keep-alive\n\n');
  }, 20000);
  heartbeat.unref?.();
  res.on('close', () => {
    clearInterval(heartbeat);
    room.subscribers.delete(res);
    room.lastActivity = Date.now();
  });
}

async function handleChatRelayPublish(req, res, url) {
  assertLocalRequest(req);
  const sessionId = getChatRelaySession(url);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > CHAT_RELAY_MAX_PAYLOAD_BYTES) {
      sendJson(res, 413, { error: 'Chat relay payload exceeds the 128 KiB limit.' });
      return;
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (_) {
    sendJson(res, 400, { error: 'Chat relay body must be valid JSON.' });
    return;
  }
  const message = body?.message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    sendJson(res, 400, { error: 'Chat relay body must contain a message object.' });
    return;
  }
  if (Buffer.byteLength(JSON.stringify(message), 'utf8') > CHAT_RELAY_MAX_PAYLOAD_BYTES) {
    sendJson(res, 413, { error: 'Chat relay message exceeds the 128 KiB limit.' });
    return;
  }

  const publishedAtValue = Number(body?.publishedAt);
  const publishedAt = Number.isFinite(publishedAtValue) && publishedAtValue > 0
    ? publishedAtValue
    : Date.now();
  const action = message.type === 'sor-control' ? message.action : null;
  const room = getChatRelayRoom(sessionId);

  if (action === 'clear') {
    room.lastClearPublishedAt = Math.max(room.lastClearPublishedAt || 0, publishedAt);
  } else {
    // Drop activity initiated before Clear even when its HTTP request finishes
    // afterwards. Do not compare provider timestamps: YouTube follower snapshots
    // intentionally retain the original subscription date.
    const isActivity = message.type !== 'sor-control' ||
      action === 'activity-log' || action === 'send-result';
    if (isActivity && publishedAt <= (room.lastClearPublishedAt || 0)) {
      room.lastActivity = Date.now();
      sendJson(res, 202, {
        published: true,
        ignored: true,
        reason: 'cleared',
        clearPublishedAt: room.lastClearPublishedAt
      });
      return;
    }
  }

  const event = { id: room.nextEventId++, message };
  room.events.push(event);
  if (room.events.length > CHAT_RELAY_HISTORY_LIMIT) {
    room.events.splice(0, room.events.length - CHAT_RELAY_HISTORY_LIMIT);
  }
  room.lastActivity = Date.now();
  for (const subscriber of room.subscribers) writeChatRelayEvent(subscriber, event);
  sendJson(res, 202, { published: true, id: event.id });
}

async function handleApi(req, res, url) {
  assertLocalRequest(req);

  if (req.method === 'GET' && url.pathname === '/api/twitch/start') {
    let client;
    try { client = loadTwitchClientConfig(); }
    catch (error) { sendJson(res, 503, { configured: false, error: error.message }); return; }

    const state = crypto.randomBytes(32).toString('base64url');
    pendingAuthorizations.set(state, {
      provider: 'twitch',
      returnOrigin: `http://${req.headers.host}`,
      expiresAt: Date.now() + 10 * 60_000
    });
    for (const [key, value] of pendingAuthorizations) {
      if (value.expiresAt <= Date.now()) pendingAuthorizations.delete(key);
    }

    const authorization = new URL('https://id.twitch.tv/oauth2/authorize');
    authorization.search = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: TWITCH_REDIRECT_URI,
      response_type: 'code',
      scope: TWITCH_SCOPES.join(' '),
      state
    }).toString();
    sendJson(res, 200, {
      configured: true,
      authorizationUrl: authorization.toString(),
      client_id: client.clientId,
      redirect_uri: TWITCH_REDIRECT_URI
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/twitch/session') {
    let client;
    try { client = loadTwitchClientConfig(); }
    catch (error) { sendJson(res, 503, { configured: false, authenticated: false, error: error.message }); return; }
    try {
      const token = await getFreshTwitchToken();
      if (!token || !token.access_token) {
        sendJson(res, 200, { configured: true, authenticated: false, client_id: client.clientId });
        return;
      }
      sendJson(res, 200, {
        configured: true,
        authenticated: true,
        client_id: client.clientId,
        access_token: token.access_token,
        token_type: token.token_type || 'bearer',
        scope: token.scope || TWITCH_SCOPES.join(' '),
        expires_at: token.expires_at,
        refresh_supported: Boolean(token.refresh_token)
      });
    } catch (error) {
      sendJson(res, 401, { configured: true, authenticated: false, client_id: client.clientId, error: `Could not refresh the saved Twitch authorization: ${error.message}` });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/twitch/signout') {
    removeTwitchTokenFile();
    sendJson(res, 200, { signedOut: true });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/youtube/start') {
    let client;
    try { client = loadClientConfig(); }
    catch (error) { sendJson(res, 503, { error: error.message, configured: false }); return; }

    const state = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    pendingAuthorizations.set(state, {
      provider: 'youtube',
      verifier,
      returnOrigin: `http://${req.headers.host}`,
      expiresAt: Date.now() + 10 * 60_000
    });
    for (const [key, value] of pendingAuthorizations) {
      if (value.expiresAt <= Date.now()) pendingAuthorizations.delete(key);
    }

    const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authorization.search = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope: SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    }).toString();
    sendJson(res, 200, { authorizationUrl: authorization.toString() });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/youtube/session') {
    let client;
    try { client = loadClientConfig(); }
    catch (error) { sendJson(res, 503, { configured: false, authenticated: false, error: error.message }); return; }
    try {
      const token = await getFreshToken({
        forceRefresh: url.searchParams.get('force_refresh') === '1'
      });
      if (!token || !token.access_token) {
        sendJson(res, 200, { configured: true, authenticated: false, clientIdHint: `${client.clientId.slice(0, 8)}…` });
        return;
      }
      sendJson(res, 200, {
        configured: true,
        authenticated: true,
        access_token: token.access_token,
        token_type: token.token_type || 'Bearer',
        scope: token.scope || SCOPES.join(' '),
        expires_at: token.expires_at,
        refresh_supported: Boolean(token.refresh_token)
      });
    } catch (error) {
      sendJson(res, 401, { configured: true, authenticated: false, error: `Could not refresh the saved YouTube authorization: ${error.message}` });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/youtube/emotes') {
    const videoId = String(url.searchParams.get('videoId') || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      sendJson(res, 400, { error: 'A valid 11-character YouTube video ID is required.' });
      return;
    }
    try {
      const emotes = await fetchYouTubeLiveChatEmotes(videoId);
      sendJson(res, 200, {
        videoId,
        emotes,
        count: Object.keys(emotes).length,
        source: 'youtube-live-chat-page'
      });
    } catch (error) {
      sendJson(res, 502, {
        error: error?.message || 'YouTube live-chat emote metadata is unavailable.'
      });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/youtube/signout') {
    const token = readTokenFile();
    removeTokenFile();
    if (token) {
      const revokeValue = token.refresh_token || token.access_token;
      if (revokeValue) {
        try {
          await fetch('https://oauth2.googleapis.com/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token: revokeValue })
          });
        } catch (_) {}
      }
    }
    sendJson(res, 200, { signedOut: true });
    return;
  }

  sendJson(res, 404, { error: 'Local API route not found.' });
}

function redirectTwitchToDock(res, pending, result, message = '') {
  const returnOrigin = pending?.returnOrigin || ('http://localhost:' + PORT);
  const returnUrl = new URL('/lite/index.html?view=dock', returnOrigin);
  returnUrl.searchParams.set('twitch_local_auth', result);
  if (message) returnUrl.searchParams.set('twitch_local_auth_message', String(message).slice(0, 240));
  res.writeHead(302, {
    Location: returnUrl.toString(),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer'
  });
  res.end();
}

async function handleTwitchCallback(req, res, url) {
  // OAuth returns here as a cross-site top-level navigation. Validate the
  // loopback Host and one-time state, but do not require a same-origin header.
  assertLocalHost(req);
  const state = url.searchParams.get('state') || '';
  const pending = pendingAuthorizations.get(state);
  pendingAuthorizations.delete(state);

  if (!pending || pending.provider !== 'twitch' || pending.expiresAt <= Date.now()) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(htmlPage('Twitch authorization expired', 'The authorization state was missing or expired. Return to SoR CAPTURE and start Twitch sign-in again.', true));
    return;
  }

  const oauthError = url.searchParams.get('error');
  if (oauthError) {
    redirectTwitchToDock(res, pending, 'error', url.searchParams.get('error_description') || oauthError);
    return;
  }

  try {
    const code = url.searchParams.get('code');
    if (!code) throw new Error('Twitch did not return an authorization code.');
    const client = loadTwitchClientConfig();
    const tokenResponse = await exchangeTwitchForm({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: TWITCH_REDIRECT_URI
    });
    if (!tokenResponse.access_token) throw new Error('Twitch token response did not contain an access token.');

    const expiresIn = Number(tokenResponse.expires_in) || 3600;
    const saved = {
      access_token: tokenResponse.access_token,
      refresh_token: tokenResponse.refresh_token || null,
      token_type: tokenResponse.token_type || 'bearer',
      scope: Array.isArray(tokenResponse.scope)
        ? tokenResponse.scope.join(' ')
        : (tokenResponse.scope || TWITCH_SCOPES.join(' ')),
      expires_at: Date.now() + Math.max(expiresIn - 60, 0) * 1000,
      authorized_at: new Date().toISOString()
    };
    saveTwitchTokenFile(saved);
    redirectTwitchToDock(res, pending, 'complete');
  } catch (error) {
    redirectTwitchToDock(res, pending, 'error', error.message || 'Twitch authorization code exchange failed.');
  }
}

async function handleCallback(req, res, url) {
  const googleError = url.searchParams.get('error');
  const state = url.searchParams.get('state') || '';
  const pending = pendingAuthorizations.get(state);
  pendingAuthorizations.delete(state);

  if (googleError) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(htmlPage('YouTube authorization was not completed', `Google returned: ${googleError}`, true));
    return;
  }
  if (!pending || pending.provider !== 'youtube' || pending.expiresAt <= Date.now()) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(htmlPage('YouTube authorization expired', 'The authorization state was missing or expired. Start sign-in again from SoR CAPTURE.', true));
    return;
  }

  try {
    const code = url.searchParams.get('code');
    if (!code) throw new Error('Google did not return an authorization code.');
    const client = loadClientConfig();
    const tokenResponse = await exchangeForm({
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: REDIRECT_URI,
      grant_type: 'authorization_code',
      code_verifier: pending.verifier
    });
    if (!tokenResponse.access_token) throw new Error('Google token response did not contain an access token.');

    const previous = readTokenFile();
    const expiresIn = Number(tokenResponse.expires_in) || 3600;
    const saved = {
      access_token: tokenResponse.access_token,
      refresh_token: tokenResponse.refresh_token || previous?.refresh_token || null,
      token_type: tokenResponse.token_type || 'Bearer',
      scope: tokenResponse.scope || SCOPES.join(' '),
      expires_at: Date.now() + Math.max(expiresIn - 60, 0) * 1000,
      authorized_at: new Date().toISOString()
    };
    saveTokenFile(saved);

    const returnUrl = new URL('/lite/index.html?view=dock&youtube_local_auth=complete', pending.returnOrigin || ORIGIN);
    res.writeHead(302, { Location: returnUrl.toString(), 'Cache-Control': 'no-store' });
    res.end();
  } catch (error) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(htmlPage('YouTube authorization failed', error.message || 'The authorization code could not be exchanged.', true));
  }
}

async function serveStatic(req, res, url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch (_) { res.writeHead(400); res.end('Bad URL'); return; }
  if (pathname === '/') pathname = '/lite/index.html';
  if (pathname.split('/').some(part =>
    part === '.git' ||
    part === 'node_modules' ||
    part.startsWith('.') ||
    part === 'google-oauth-client.json' ||
    part === 'youtube-token.json' ||
    part === 'twitch-oauth-client.json' ||
    part === 'twitch-token.json' ||
    /^client_secret.*\.json$/i.test(part)
  )) {
    res.writeHead(404); res.end('Not found'); return;
  }
  const filePath = path.resolve(ROOT, `.${pathname}`);
  if (!filePath.startsWith(`${ROOT}${path.sep}`)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  let stat;
  try { stat = await fs.promises.stat(filePath); }
  catch (_) { res.writeHead(404, { 'Cache-Control': 'no-store' }); res.end('Not found'); return; }
  if (!stat.isFile()) { res.writeHead(404); res.end('Not found'); return; }
  const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, ORIGIN); }
  catch (_) { res.writeHead(400); res.end('Bad request'); return; }

  try {
    if (url.pathname === '/api/chat-relay/events' && req.method === 'GET') {
      handleChatRelayEvents(req, res, url);
      return;
    }
    if (url.pathname === '/api/chat-relay/publish' && req.method === 'POST') {
      await handleChatRelayPublish(req, res, url);
      return;
    }
    if (url.pathname === '/api/twitch/callback' && req.method === 'GET') {
      await handleTwitchCallback(req, res, url);
      return;
    }
    if (url.pathname === '/api/youtube/callback' && req.method === 'GET') {
      await handleCallback(req, res, url);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { Allow: 'GET, HEAD' }); res.end('Method not allowed'); return;
    }
    await serveStatic(req, res, url);
  } catch (error) {
    sendJson(res, Number(error.status) || 500, { error: error.message || 'Local server error.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`SoR STREAM CONTROL: ${ORIGIN}/lite/index.html?view=dock`);
  console.log(`YouTube OAuth redirect URI: ${REDIRECT_URI}`);
  console.log(`Google OAuth client file: ${CLIENT_FILE}`);
  console.log(`Twitch OAuth redirect URI: ${TWITCH_REDIRECT_URI}`);
  console.log(`Twitch OAuth client file: ${TWITCH_CLIENT_FILE}`);
  console.log('This server listens on loopback only; it is not exposed to your LAN.');
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));

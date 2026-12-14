'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

async function reservePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

function requestWithHost(port, host, origin, requestPath = '/api/youtube/session', method = 'GET') {
  return new Promise((resolve, reject) => {
    const headers = { Host: host };
    if (origin) headers.Origin = origin;
    const request = http.request({
      hostname: '127.0.0.1',
      port,
      path: requestPath,
      method,
      headers
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.once('error', reject);
    request.end();
  });
}


function openChatRelayStream(port, sessionId, lastEventId = null) {
  const headers = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` };
  if (lastEventId !== null) headers['Last-Event-ID'] = String(lastEventId);
  const request = http.request({
    hostname: '127.0.0.1', port,
    path: `/api/chat-relay/events?session=${encodeURIComponent(sessionId)}`,
    method: 'GET', headers
  });
  let buffer = '';
  const messages = [];
  const waiters = [];
  const ready = new Promise((resolve, reject) => {
    request.once('response', response => {
      response.setEncoding('utf8');
      response.on('data', chunk => {
        buffer += chunk;
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = block.split('\n').find(line => line.startsWith('data:'));
          if (!dataLine) continue;
          let message;
          try { message = JSON.parse(dataLine.slice(5).trim()); } catch (_) { continue; }
          const waiter = waiters.shift();
          if (waiter) waiter(message);
          else messages.push(message);
        }
      });
      response.once('error', reject);
      resolve(response);
    });
    request.once('error', reject);
  });
  request.end();
  return {
    ready, messages,
    nextMessage(timeout = 2000) {
      if (messages.length) return Promise.resolve(messages.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.indexOf(onMessage);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('Timed out waiting for a local chat relay event.'));
        }, timeout);
        function onMessage(message) { clearTimeout(timer); resolve(message); }
        waiters.push(onMessage);
      });
    },
    close() { request.destroy(); }
  };
}

async function waitForServer(url, child, getOutput) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Local server exited before becoming ready. Output: ${getOutput()}`);
    }
    try {
      const response = await fetch(url);
      if (response.status === 200) return response;
    } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Local server did not become ready. Output: ${getOutput()}`);
}

(async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const serverPath = path.join(__dirname, 'sor-local-server.cjs');
  const port = await reservePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sor-local-auth-test-'));
  const origin = `http://127.0.0.1:${port}`;
  const mockFetchPath = path.join(home, 'mock-twitch-fetch.cjs');
  const googleCallsPath = path.join(home, 'mock-google-calls.json');
  const youtubeEmoteCallsPath = path.join(home, 'mock-youtube-emote-calls.json');
  fs.writeFileSync(mockFetchPath, `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const originalFetch = globalThis.fetch.bind(globalThis);
const callsPath = path.join(process.env.HOME, 'mock-twitch-calls.json');
const googleCallsPath = path.join(process.env.HOME, 'mock-google-calls.json');
const youtubeEmoteCallsPath = path.join(process.env.HOME, 'mock-youtube-emote-calls.json');

globalThis.fetch = async (input, init = {}) => {
  const requestUrl = typeof input === 'string' ? input : input.url;
  if (requestUrl.startsWith('https://www.youtube.com/live_chat?')) {
    const calls = fs.existsSync(youtubeEmoteCallsPath)
      ? JSON.parse(fs.readFileSync(youtubeEmoteCallsPath, 'utf8'))
      : [];
    calls.push({ requestUrl, authorization: init.headers?.Authorization || init.headers?.authorization || null });
    fs.writeFileSync(youtubeEmoteCallsPath, JSON.stringify(calls, null, 2));
    return new Response('<script>window["ytInitialData"] = {"contents":{"liveChatRenderer":{"emojis":[{"shortcuts":[":server-fixture-emote:"],"image":{"thumbnails":[{"url":"https://yt3.ggpht.com/server-fixture=w48-h48-c-k-nd","width":48,"height":48}]}}]}}};</script>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    });
  }
  if (requestUrl === 'https://oauth2.googleapis.com/token') {
    const params = new URLSearchParams(init.body || '');
    const calls = fs.existsSync(googleCallsPath) ? JSON.parse(fs.readFileSync(googleCallsPath, 'utf8')) : [];
    calls.push({
      grant_type: params.get('grant_type'),
      client_id: params.get('client_id'),
      has_client_secret: Boolean(params.get('client_secret')),
      has_refresh_token: Boolean(params.get('refresh_token'))
    });
    fs.writeFileSync(googleCallsPath, JSON.stringify(calls, null, 2));
    return new Response(JSON.stringify({
      access_token: 'fixture-youtube-refreshed-access-token',
      refresh_token: 'fixture-youtube-rotated-refresh-token',
      expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/youtube.readonly',
      token_type: 'Bearer'
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (requestUrl !== 'https://id.twitch.tv/oauth2/token') {
    return originalFetch(input, init);
  }

  const params = new URLSearchParams(init.body || '');
  const calls = fs.existsSync(callsPath) ? JSON.parse(fs.readFileSync(callsPath, 'utf8')) : [];
  calls.push({
    grant_type: params.get('grant_type'),
    client_id: params.get('client_id'),
    has_client_secret: Boolean(params.get('client_secret')),
    has_code: Boolean(params.get('code')),
    has_redirect_uri: Boolean(params.get('redirect_uri')),
    has_refresh_token: Boolean(params.get('refresh_token'))
  });
  fs.writeFileSync(callsPath, JSON.stringify(calls, null, 2));

  const grantType = params.get('grant_type');
  const body = grantType === 'authorization_code'
    ? {
        access_token: 'fixture-twitch-access-token',
        refresh_token: 'fixture-twitch-refresh-token',
        expires_in: 3600,
        scope: ['chat:read', 'chat:edit', 'bits:read', 'channel:read:subscriptions', 'channel:read:redemptions'],
        token_type: 'bearer'
      }
    : grantType === 'refresh_token'
      ? {
          access_token: 'fixture-twitch-refreshed-access-token',
          refresh_token: 'fixture-twitch-rotated-refresh-token',
          expires_in: 3600,
          scope: ['chat:read', 'chat:edit', 'bits:read', 'channel:read:subscriptions', 'channel:read:redemptions'],
          token_type: 'bearer'
        }
      : { error: 'unsupported_grant_type' };

  return new Response(JSON.stringify(body), {
    status: grantType === 'authorization_code' || grantType === 'refresh_token' ? 200 : 400,
    headers: { 'Content-Type': 'application/json' }
  });
};
`, { mode: 0o600 });

  const existingNodeOptions = process.env.NODE_OPTIONS || '';
  const mockNodeOptions = [existingNodeOptions, `--require=${mockFetchPath}`].filter(Boolean).join(' ');

  let output = '';
  const child = spawn(process.execPath, [serverPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      SOR_HOST: '127.0.0.1',
      SOR_PORT: String(port),
      SOR_GOOGLE_CLIENT_ID: '',
      SOR_GOOGLE_CLIENT_SECRET: '',
      NODE_OPTIONS: mockNodeOptions
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });

  try {
    const page = await waitForServer(`${origin}/lite/index.html`, child, () => output);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /SoR STREAM CONTROL/i);

    const youtubePluginResponse = await fetch(`${origin}/lite/plugins/youtubePlugin.js`);
    assert.equal(youtubePluginResponse.status, 200);
    const youtubePluginSource = await youtubePluginResponse.text();
    assert.match(youtubePluginSource, /applyLocalTokenResponse\(data\)\s*\{/);
    assert.match(youtubePluginSource, /this\.token\?\.authSource === LOCAL_TOKEN_SOURCE/);
    assert.match(youtubePluginSource, /hasYouTubeReadOnlyScope/);

    const twitchPluginResponse = await fetch(`${origin}/lite/plugins/twitchPlugin.js`);
    assert.equal(twitchPluginResponse.status, 200);
    const twitchPluginSource = await twitchPluginResponse.text();
    assert.match(twitchPluginSource, /fetch\('\/api\/twitch\/start'/);
    assert.match(twitchPluginSource, /fetch\('\/api\/twitch\/session'/);
    assert.match(twitchPluginSource, /authSource: LOCAL_TOKEN_SOURCE/);
    assert.doesNotMatch(twitchPluginSource, /response_type:\s*'token'/);


    const relaySession = 'sor-local-relay-regression-session';
    const isolatedRelaySession = 'sor-local-relay-isolated-session';
    const captureStream = openChatRelayStream(port, relaySession);
    const isolatedStream = openChatRelayStream(port, isolatedRelaySession);
    const captureStreamResponse = await captureStream.ready;
    const isolatedStreamResponse = await isolatedStream.ready;
    assert.equal(captureStreamResponse.statusCode, 200);
    assert.match(captureStreamResponse.headers['content-type'], /^text\/event-stream/);
    assert.equal(isolatedStreamResponse.statusCode, 200);

    const relayMessage = {
      id: 'relay-regression-message-1',
      type: 'twitch',
      platform: 'twitch',
      chatname: 'Local Relay Fixture',
      chatmessage: 'Capture to CHAT delivery works',
      timestamp: Date.now()
    };
    const publishResponse = await fetch(
      `${origin}/api/chat-relay/publish?session=${encodeURIComponent(relaySession)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: relayMessage })
      }
    );
    assert.equal(publishResponse.status, 202);
    assert.deepEqual(await captureStream.nextMessage(), relayMessage);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(isolatedStream.messages.length, 0,
      'A different session must not receive the Capture chat payload');

    const replayStream = openChatRelayStream(port, relaySession);
    const replayResponse = await replayStream.ready;
    assert.equal(replayResponse.statusCode, 200);
    assert.deepEqual(await replayStream.nextMessage(), relayMessage,
      'A CHAT dock that subscribes after Capture publishes must receive recent session history');

    const clearPublishedAt = Date.now() + 1000;
    const clearMessage = {
      type: 'sor-control',
      action: 'clear',
      id: 'relay-regression-clear',
      timestamp: Date.now()
    };
    const clearResponse = await fetch(
      `${origin}/api/chat-relay/publish?session=${encodeURIComponent(relaySession)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: clearMessage, publishedAt: clearPublishedAt })
      }
    );
    assert.equal(clearResponse.status, 202);
    await clearResponse.json();
    assert.deepEqual(await captureStream.nextMessage(), clearMessage,
      'Clear must be broadcast to each dock in the relay session');

    const delayedFollower = {
      ...relayMessage,
      id: 'relay-regression-delayed-follower',
      chatname: 'Delayed follower',
      timestamp: Date.now()
    };
    const delayedResponse = await fetch(
      `${origin}/api/chat-relay/publish?session=${encodeURIComponent(relaySession)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: delayedFollower, publishedAt: clearPublishedAt - 10 })
      }
    );
    assert.equal(delayedResponse.status, 202);
    assert.deepEqual(await delayedResponse.json(), {
      published: true,
      ignored: true,
      reason: 'cleared',
      clearPublishedAt
    }, 'An event initiated before Clear must be ignored when its request arrives late');
    await assert.rejects(
      captureStream.nextMessage(100),
      /Timed out waiting for a local chat relay event/,
      'A delayed pre-Clear follower must not repopulate either dock'
    );

    const freshMessage = {
      ...relayMessage,
      id: 'relay-regression-after-clear',
      chatname: 'Fresh after Clear',
      timestamp: Date.now()
    };
    const freshResponse = await fetch(
      `${origin}/api/chat-relay/publish?session=${encodeURIComponent(relaySession)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: freshMessage, publishedAt: clearPublishedAt + 10 })
      }
    );
    assert.equal(freshResponse.status, 202);
    assert.deepEqual(await captureStream.nextMessage(), freshMessage,
      'A fresh post-Clear event must continue to reach both docks');

    const invalidRelaySession = await fetch(`${origin}/api/chat-relay/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: relayMessage })
    });
    assert.equal(invalidRelaySession.status, 400, 'The local relay must require an explicit session ID');

    captureStream.close();
    isolatedStream.close();
    replayStream.close();

    const sessionResponse = await fetch(`${origin}/api/youtube/session`);
    assert.equal(sessionResponse.status, 503);
    const sessionData = await sessionResponse.json();
    assert.equal(sessionData.configured, false);
    assert.equal(sessionData.authenticated, false);

    const invalidYoutubeEmotesResponse = await fetch(`${origin}/api/youtube/emotes?videoId=invalid`);
    assert.equal(invalidYoutubeEmotesResponse.status, 400,
      'The native YouTube emote endpoint must reject invalid video IDs');

    const startResponse = await fetch(`${origin}/api/youtube/start`);
    assert.equal(startResponse.status, 503);
    const startData = await startResponse.json();
    assert.equal(startData.configured, false);
    assert.match(startData.error, /google-oauth-client\.json/i);

    const twitchStartMissing = await fetch(`${origin}/api/twitch/start`);
    assert.equal(twitchStartMissing.status, 503);
    assert.match((await twitchStartMissing.json()).error, /twitch-oauth-client\.json/i);
    const twitchSessionMissing = await fetch(`${origin}/api/twitch/session`);
    assert.equal(twitchSessionMissing.status, 503);

    const configDirectory = path.join(home, '.config', 'sor-stream-control');
    fs.mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(configDirectory, 'google-oauth-client.json'), JSON.stringify({
      web: { client_id: 'sor-fixture.apps.googleusercontent.com', client_secret: 'fixture-secret' }
    }), { mode: 0o600 });

    fs.writeFileSync(path.join(configDirectory, 'google-oauth-client.json'), JSON.stringify({
      installed: { client_id: 'wrong-client.apps.googleusercontent.com', client_secret: 'fixture-secret' }
    }), { mode: 0o600 });
    const wrongClientResponse = await fetch(`${origin}/api/youtube/start`);
    assert.equal(wrongClientResponse.status, 503);
    assert.match((await wrongClientResponse.json()).error, /Web application OAuth client/i);

    fs.writeFileSync(path.join(configDirectory, 'google-oauth-client.json'), JSON.stringify({
      web: { client_id: 'sor-fixture.apps.googleusercontent.com', client_secret: 'fixture-secret' }
    }), { mode: 0o600 });

    const configuredStartResponse = await fetch(`${origin}/api/youtube/start`);
    assert.equal(configuredStartResponse.status, 200);
    const configuredStart = await configuredStartResponse.json();
    const authorizationUrl = new URL(configuredStart.authorizationUrl);
    assert.equal(authorizationUrl.origin, 'https://accounts.google.com');
    assert.deepEqual(
      authorizationUrl.searchParams.get('scope').split(/\s+/).filter(Boolean),
      [
        'https://www.googleapis.com/auth/youtube.readonly',
        'https://www.googleapis.com/auth/youtube.force-ssl'
      ],
      'The local dock must request read access and creator live-chat send permission'
    );
    assert.equal(authorizationUrl.searchParams.get('redirect_uri'), `${origin}/api/youtube/callback`);
    assert.equal(authorizationUrl.searchParams.get('access_type'), 'offline');
    assert.equal(authorizationUrl.searchParams.get('prompt'), 'consent');
    assert.equal(authorizationUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authorizationUrl.searchParams.get('state'));
    assert.ok(authorizationUrl.searchParams.get('code_challenge'));

    const configuredSessionResponse = await fetch(`${origin}/api/youtube/session`);
    assert.equal(configuredSessionResponse.status, 200);
    const configuredSession = await configuredSessionResponse.json();
    assert.equal(configuredSession.configured, true);
    assert.equal(configuredSession.authenticated, false);

    const youtubeTokenPath = path.join(configDirectory, 'youtube-token.json');
    fs.writeFileSync(youtubeTokenPath, JSON.stringify({
      access_token: 'fixture-youtube-current-access-token',
      refresh_token: 'fixture-youtube-refresh-token',
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/youtube.readonly',
      expires_at: Date.now() + 3600_000
    }), { mode: 0o600 });
    const cachedYoutubeResponse = await fetch(`${origin}/api/youtube/session`);
    assert.equal(cachedYoutubeResponse.status, 200);
    assert.equal((await cachedYoutubeResponse.json()).access_token, 'fixture-youtube-current-access-token');
    assert.equal(fs.existsSync(googleCallsPath), false, 'A valid ordinary session lookup must not force a refresh');

    const youtubeEmotesUrl = `${origin}/api/youtube/emotes?videoId=dQw4w9WgXcQ`;
    const youtubeEmotesResponse = await fetch(youtubeEmotesUrl);
    assert.equal(youtubeEmotesResponse.status, 200);
    const youtubeEmotes = await youtubeEmotesResponse.json();
    assert.equal(youtubeEmotes.videoId, 'dQw4w9WgXcQ');
    assert.equal(youtubeEmotes.count, 1);
    assert.equal(youtubeEmotes.emotes[':server-fixture-emote:'],
      'https://yt3.ggpht.com/server-fixture=w48-h48-c-k-nd');

    const cachedYoutubeEmotesResponse = await fetch(youtubeEmotesUrl);
    assert.equal(cachedYoutubeEmotesResponse.status, 200);
    assert.deepEqual(await cachedYoutubeEmotesResponse.json(), youtubeEmotes,
      'Native YouTube emote metadata must be cached per video ID');
    const youtubeEmoteCalls = JSON.parse(fs.readFileSync(youtubeEmoteCallsPath, 'utf8'));
    assert.equal(youtubeEmoteCalls.length, 1,
      'The local server must reuse its cached YouTube emote metadata instead of repeatedly fetching the page');
    assert.equal(new URL(youtubeEmoteCalls[0].requestUrl).searchParams.get('v'), 'dQw4w9WgXcQ');
    assert.equal(youtubeEmoteCalls[0].authorization, 'Bearer fixture-youtube-current-access-token',
      'The local server may use the saved YouTube token only in its server-side metadata request');

    const forcedYoutubeResponse = await fetch(`${origin}/api/youtube/session?force_refresh=1`);
    assert.equal(forcedYoutubeResponse.status, 200);
    const forcedYoutube = await forcedYoutubeResponse.json();
    assert.equal(forcedYoutube.authenticated, true);
    assert.equal(forcedYoutube.access_token, 'fixture-youtube-refreshed-access-token');
    const rotatedYoutubeToken = JSON.parse(fs.readFileSync(youtubeTokenPath, 'utf8'));
    assert.equal(rotatedYoutubeToken.refresh_token, 'fixture-youtube-rotated-refresh-token');
    const googleCalls = JSON.parse(fs.readFileSync(googleCallsPath, 'utf8'));
    assert.equal(googleCalls.length, 1);
    assert.equal(googleCalls[0].grant_type, 'refresh_token');
    assert.equal(googleCalls[0].client_id, 'sor-fixture.apps.googleusercontent.com');
    assert.equal(googleCalls[0].has_client_secret, true);
    assert.equal(googleCalls[0].has_refresh_token, true);

    const twitchClientId = 'sor-twitch-fixture-client-id';
    const twitchClientSecret = 'sor-twitch-fixture-client-secret';
    fs.writeFileSync(path.join(configDirectory, 'twitch-oauth-client.json'), JSON.stringify({
      client_id: twitchClientId,
      client_secret: twitchClientSecret
    }), { mode: 0o600 });

    const twitchStartResponse = await requestWithHost(
      port,
      `localhost:${port}`,
      `http://localhost:${port}`,
      '/api/twitch/start'
    );
    assert.equal(twitchStartResponse.status, 200);
    const twitchStart = JSON.parse(twitchStartResponse.body);
    const twitchAuthorizationUrl = new URL(twitchStart.authorizationUrl);
    assert.equal(twitchAuthorizationUrl.origin, 'https://id.twitch.tv');
    assert.equal(twitchAuthorizationUrl.searchParams.get('response_type'), 'code');
    assert.equal(twitchAuthorizationUrl.searchParams.get('client_id'), twitchClientId);
    assert.equal(twitchAuthorizationUrl.searchParams.get('redirect_uri'), `http://localhost:${port}/api/twitch/callback`);
    assert.deepEqual(
      twitchAuthorizationUrl.searchParams.get('scope').split(/\s+/).filter(Boolean),
      ['chat:read', 'chat:edit', 'bits:read', 'channel:read:subscriptions', 'channel:read:redemptions']
    );
    assert.ok(twitchAuthorizationUrl.searchParams.get('state'));
    assert.equal(twitchAuthorizationUrl.searchParams.has('force_verify'), false);
    assert.equal(JSON.stringify(twitchStart).includes(twitchClientSecret), false, 'The Twitch client secret must never be returned to the browser');

    const twitchSessionResponse = await fetch(`${origin}/api/twitch/session`);
    assert.equal(twitchSessionResponse.status, 200);
    const twitchSession = await twitchSessionResponse.json();
    assert.equal(twitchSession.configured, true);
    assert.equal(twitchSession.authenticated, false);
    assert.equal(twitchSession.client_id, twitchClientId);
    assert.equal(JSON.stringify(twitchSession).includes(twitchClientSecret), false);

    const callbackResponse = await requestWithHost(
      port,
      `localhost:${port}`,
      'https://id.twitch.tv',
      `/api/twitch/callback?code=fixture-twitch-auth-code&state=${encodeURIComponent(twitchAuthorizationUrl.searchParams.get('state'))}`
    );
    assert.equal(callbackResponse.status, 302, 'Twitch callback must complete and redirect into the same local dock');
    const callbackLocation = new URL(callbackResponse.headers.location);
    assert.equal(callbackLocation.origin, `http://localhost:${port}`);
    assert.equal(callbackLocation.pathname, '/lite/index.html');
    assert.equal(callbackLocation.searchParams.get('view'), 'dock');
    assert.equal(callbackLocation.searchParams.get('twitch_local_auth'), 'complete');

    const twitchTokenPath = path.join(configDirectory, 'twitch-token.json');
    let savedTwitchToken = JSON.parse(fs.readFileSync(twitchTokenPath, 'utf8'));
    assert.equal(savedTwitchToken.access_token, 'fixture-twitch-access-token');
    assert.equal(savedTwitchToken.refresh_token, 'fixture-twitch-refresh-token');
    assert.equal((fs.statSync(twitchTokenPath).mode & 0o777), 0o600, 'Twitch token file must be owner-only');

    const authenticatedTwitchResponse = await fetch(`${origin}/api/twitch/session`);
    assert.equal(authenticatedTwitchResponse.status, 200);
    const authenticatedTwitch = await authenticatedTwitchResponse.json();
    assert.equal(authenticatedTwitch.authenticated, true);
    assert.equal(authenticatedTwitch.access_token, 'fixture-twitch-access-token');
    assert.equal(authenticatedTwitch.refresh_supported, true);
    assert.equal(JSON.stringify(authenticatedTwitch).includes(twitchClientSecret), false);

    savedTwitchToken.expires_at = Date.now() - 1;
    fs.writeFileSync(twitchTokenPath, JSON.stringify(savedTwitchToken), { mode: 0o600 });
    const refreshedTwitchResponse = await fetch(`${origin}/api/twitch/session`);
    assert.equal(refreshedTwitchResponse.status, 200);
    const refreshedTwitch = await refreshedTwitchResponse.json();
    assert.equal(refreshedTwitch.authenticated, true);
    assert.equal(refreshedTwitch.access_token, 'fixture-twitch-refreshed-access-token');
    const rotatedTwitchToken = JSON.parse(fs.readFileSync(twitchTokenPath, 'utf8'));
    assert.equal(rotatedTwitchToken.refresh_token, 'fixture-twitch-rotated-refresh-token');

    const mockCalls = JSON.parse(fs.readFileSync(path.join(home, 'mock-twitch-calls.json'), 'utf8'));
    assert.equal(mockCalls.length, 2);
    assert.equal(mockCalls[0].grant_type, 'authorization_code');
    assert.equal(mockCalls[0].client_id, twitchClientId);
    assert.equal(mockCalls[0].has_client_secret, true);
    assert.equal(mockCalls[0].has_code, true);
    assert.equal(mockCalls[0].has_redirect_uri, true);
    assert.equal(mockCalls[1].grant_type, 'refresh_token');
    assert.equal(mockCalls[1].has_client_secret, true);
    assert.equal(mockCalls[1].has_refresh_token, true);

    const twitchSignoutResponse = await fetch(`${origin}/api/twitch/signout`, { method: 'POST' });
    assert.equal(twitchSignoutResponse.status, 200);
    assert.equal((await twitchSignoutResponse.json()).signedOut, true);
    assert.equal(fs.existsSync(twitchTokenPath), false, 'Twitch sign-out must remove the local token file');

    const localhostSessionResponse = await requestWithHost(
      port,
      `localhost:${port}`,
      `http://localhost:${port}`
    );
    assert.equal(
      localhostSessionResponse.status,
      200,
      'The Twitch localhost origin must be allowed to use the local YouTube API'
    );
    assert.equal(JSON.parse(localhostSessionResponse.body).configured, true);

    const rejectedHostResponse = await requestWithHost(
      port,
      `untrusted.example:${port}`,
      'https://untrusted.example'
    );
    assert.equal(rejectedHostResponse.status, 403, 'Non-loopback Host headers must remain rejected');

    const signOutResponse = await fetch(`${origin}/api/youtube/signout`, { method: 'POST' });
    assert.equal(signOutResponse.status, 200);
    assert.equal((await signOutResponse.json()).signedOut, true);

    for (const secretPath of [
      '/.git/config',
      '/google-oauth-client.json',
      '/youtube-token.json',
      '/twitch-oauth-client.json',
      '/twitch-token.json',
      '/client_secret_fixture.json'
    ]) {
      const blocked = await fetch(`${origin}${secretPath}`);
      assert.equal(blocked.status, 404, `Sensitive path must not be served: ${secretPath}`);
    }

    console.log('SoR local server: YouTube PKCE, Twitch authorization code exchange, same-dock callback, private token storage, refresh-token rotation, sign-out, loopback restrictions and private-file blocking pass');
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      setTimeout(resolve, 1500);
    });
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

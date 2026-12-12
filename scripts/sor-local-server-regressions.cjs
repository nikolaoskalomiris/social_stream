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

function requestWithHost(port, host, origin) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/youtube/session',
      method: 'GET',
      headers: { Host: host, Origin: origin }
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.once('error', reject);
    request.end();
  });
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
      SOR_GOOGLE_CLIENT_SECRET: ''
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

    const sessionResponse = await fetch(`${origin}/api/youtube/session`);
    assert.equal(sessionResponse.status, 503);
    const sessionData = await sessionResponse.json();
    assert.equal(sessionData.configured, false);
    assert.equal(sessionData.authenticated, false);

    const startResponse = await fetch(`${origin}/api/youtube/start`);
    assert.equal(startResponse.status, 503);
    const startData = await startResponse.json();
    assert.equal(startData.configured, false);
    assert.match(startData.error, /google-oauth-client\.json/i);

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
      ['https://www.googleapis.com/auth/youtube.readonly'],
      'The local dock should request only the read-only YouTube scope used by its API calls'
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

    for (const secretPath of ['/.git/config', '/google-oauth-client.json', '/youtube-token.json', '/client_secret_fixture.json']) {
      const blocked = await fetch(`${origin}${secretPath}`);
      assert.equal(blocked.status, 404, `Sensitive path must not be served: ${secretPath}`);
    }

    console.log('SoR local server: static hosting, local token adapter, least-privilege YouTube scope, PKCE authorization URL, sign-out, and hidden-file blocking pass');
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

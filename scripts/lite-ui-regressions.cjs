const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { startStaticServer } = require('./playwright-static-server.cjs');

const MOCK_RELAY_HTML = `<!doctype html>
<html><head><meta charset="utf-8"></head><body data-sor-mock-relay="ready">
<script>
  // srcdoc has no query string, so the parent records the relay room on the iframe.
  const push = window.frameElement?.dataset.sorMockRelayPush || '';
  window.addEventListener('message', event => {
    if (event.source !== window.parent) return;
    const data = event.data;
    const outgoing = data?.sendData?.overlayNinja;
    if (outgoing && push) {
      window.parent.postMessage({
        __sorMockRelayOutbound: { room: push, payload: outgoing }
      }, '*');
    }
    const delivered = data?.__sorMockRelayDeliver;
    if (delivered) {
      window.parent.postMessage({
        overlayNinja: delivered,
        __sorMockRelayInbound: true
      }, '*');
    }
  });
</script>
</body></html>`;

(async () => {
  const twitchPluginSource = fs.readFileSync('lite/plugins/twitchPlugin.js', 'utf8');
  const youtubePluginSource = fs.readFileSync('lite/plugins/youtubePlugin.js', 'utf8');
  const twitchChatSource = fs.readFileSync('providers/twitch/chatClient.js', 'utf8');
  const bundledTmiSource = fs.readFileSync('shared/vendor/tmi.js', 'utf8');
  const appSource = fs.readFileSync('lite/app.js', 'utf8');
  const guideSource = fs.readFileSync('lite/guide.html', 'utf8');
  const readmeSource = fs.readFileSync('lite/README.md', 'utf8');
  const styleSource = fs.readFileSync('lite/styles.css', 'utf8');
  const indexSource = fs.readFileSync('lite/index.html', 'utf8');
  assert.doesNotMatch(appSource, /kick/i, 'Lite Capture must not import or register Kick');
  assert.doesNotMatch(styleSource, /kick/i, 'Lite Capture must not include Kick-only message styling');
  assert.doesNotMatch(guideSource, /kick/i, 'The Lite setup guide must not advertise Kick');
  assert.doesNotMatch(readmeSource, /^-\s+Kick chat\b|configure Kick using \*\*Options\*\*|^\s*\|--\s+kickPlugin\.js|Kick depends on public metadata/im, 'The Lite README must not advertise Kick as a supported Capture source');
  assert.equal(fs.existsSync('lite/plugins/kickPlugin.js'), false, 'The Lite Kick plugin must be removed');
  assert.ok(indexSource.includes('data-sor-build="sor-20261214-youtube-offline-recovery-emote-fallback-10"'), 'Capture page build fingerprint must be current');
  assert.ok(indexSource.includes('./app.js?build=sor-20261214-youtube-offline-recovery-emote-fallback-10'), 'Capture page must load the cache-busted app module');

  assert.ok(
    appSource.includes("updateSessionStatus('Twitch authorization completed.', 'success');"),
    'Twitch authorization completion notice should be concise'
  );
  assert.ok(
    appSource.includes("updateSessionStatus('YouTube authorization completed.', 'success');"),
    'YouTube authorization completion notice should be concise'
  );
  assert.ok(
    !appSource.includes('Twitch authorization completed. The Twitch source card shows the chat connection status.'),
    'Twitch completion notice must not include unnecessary connection instructions'
  );
  assert.ok(
    !appSource.includes('YouTube authorization completed. Checking your live broadcast...'),
    'YouTube completion notice must not include unnecessary follow-up text'
  );
  assert.match(indexSource, /fonts\.googleapis\.com\/css2\?family=Inter:wght@400;500;600;700&display=swap/,
    'The shared chat font must load Inter weights 400–700');
  assert.ok(!/Oxanium/i.test(indexSource) && !/Oxanium/i.test(styleSource),
    'Oxanium must not be used by the shared chat UI');
  assert.ok(indexSource.includes('Open SoR CHAT'),
    'The Private Chat launcher should use the SoR CHAT name');
  assert.ok(twitchChatSource.includes('nameColor: resolveTwitchNameColor('),
    'Twitch IRC name colours and deterministic fallbacks must be normalized');
  assert.ok(twitchChatSource.includes('badgeInfo: extractBadgeInfo(tags)'),
    'Twitch badge-info metadata must be retained');
  assert.ok(twitchPluginSource.includes('/helix/chat/badges/global') && twitchPluginSource.includes('/helix/chat/badges?broadcaster_id='),
    'Twitch must resolve official global and channel badge catalogues');
  assert.ok(twitchPluginSource.includes('image_url_2x') && twitchPluginSource.includes('decorateTwitchBadges(payload)'),
    'Twitch badge versions must resolve to official image URLs');
  assert.doesNotMatch(twitchPluginSource, /async\s+decorateTwitchBadges\s*\(/,
    'Twitch badge decoration must not await the Helix catalogue');
  assert.doesNotMatch(twitchPluginSource, /await\s+this\.decorateTwitchBadges\s*\(payload\)/,
    'Twitch message publication must not wait for badge artwork');
  assert.ok(youtubePluginSource.includes('isVerified: !!author.isVerified') && youtubePluginSource.includes("role: 'verified'"),
    'YouTube verified status must be retained and rendered as a semantic role');
  assert.ok(youtubePluginSource.includes('id: item?.id ? `youtube-${item.id}` : undefined'),
    'YouTube API message IDs must remain stable across replays and stream reconnects');
  assert.ok(youtubePluginSource.includes("return 'superchat';") && youtubePluginSource.includes("return 'supersticker';"),
    'YouTube Super Chats and Super Stickers must retain distinct event types');
  assert.ok(twitchChatSource.includes("normalizedType === 'chat' || normalizedType === 'message'"),
    'Ordinary Twitch messages must not render an unnecessary Chat event chip');
  assert.ok(appSource.includes('heading.hidden = true') && appSource.includes('a.entry.timestamp - b.entry.timestamp'),
    'The SoR CHAT view must replace its heading with relay status and sort by source message timestamps');
  assert.doesNotMatch(appSource, /activity-status__detail|JSON\.stringify\(entry\.detail/,
    'Normal Capture activity must not append raw JSON detail blocks');
  assert.ok(indexSource.includes('id="chat-composer"') && indexSource.includes('id="chat-emoji-picker"'),
    'SoR CHAT must include the creator composer and Unicode emoji picker');
  assert.ok(indexSource.includes('placeholder="Type message..."'),
    'The creator composer must show the Type message placeholder');
  assert.ok(appSource.includes("const explicitSessionId = (url.searchParams.get('session') || '').trim();") &&
    appSource.includes("const storedSession = explicitSessionId || storage.get(sessionKey, '');"),
    'An explicit dock session query must override per-dock local storage');
  assert.ok(indexSource.includes('id="obs-chat-url"') && appSource.includes("{ fieldId: 'obs-chat-url', view: 'activity', includeSession: true }"),
    'The OBS setup must expose a dedicated SoR CHAT dock URL with its session');
  assert.ok(bundledTmiSource.includes('this.emits(["chat", "message"]') &&
    bundledTmiSource.includes('this.emits(["action", "message"]'),
    'Regression expectations must match the bundled tmi.js chat/action event pairs');
  assert.ok(twitchPluginSource.includes('meta?.joined !== true') && twitchPluginSource.includes("this.log('Joined Twitch chat.'"),
    'Twitch must not show Connected until the channel join is confirmed');
  assert.ok(
    twitchPluginSource.includes('const chatClient = createTwitchChatClient({') &&
    twitchPluginSource.includes('tokenProvider: async () => {') &&
    twitchPluginSource.includes('const isCurrent = () => this.chatClient === chatClient;') &&
    twitchPluginSource.includes('const tokenReady = await this.ensureLocalAccessToken({ isCurrent });') &&
    twitchPluginSource.includes('if (!tokenReady || !isCurrent()) return null;') &&
    twitchPluginSource.includes('this.chatClient = chatClient;'),
    'Twitch automatic reconnects must refresh credentials for the active chat-client lifetime and cancel destroyed clients'
  );
  assert.ok(appSource.includes("badge.type === 'role'") && appSource.includes('headline.appendChild(badgeContainer)'),
    'Platform role badges must render before usernames');
  assert.ok(styleSource.includes('body.activity-popout .activity-item__message img') && styleSource.includes('font-size: 14px;'),
    'The SoR CHAT view must use compact message typography and inline emote sizing');
  assert.ok(styleSource.includes('body.activity-popout .activity-item__name::after') &&
    styleSource.includes('body.activity-popout .activity-item[data-event-type="action"] .activity-item__message'),
    'Twitch chat names must use native colon punctuation and /me messages must be italic');
  assert.doesNotMatch(
    twitchPluginSource,
    /force_verify\s*:/,
    'Twitch sign-in must not force repeated consent when the existing grant is still valid'
  );

  const server = await startStaticServer({ root: process.cwd(), port: 4249 });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    await context.route('**/*', route => {
      const requestUrl = route.request().url();
      if (requestUrl.startsWith('http://127.0.0.1:4249/')) return route.continue();
      return route.abort();
    });
    const mockRelayTrace = [];
    const mockRelayMessages = [];
    await context.exposeBinding('__sorMockRelayObserve', async (source, detail) => {
      mockRelayMessages.push({
        frameUrl: source.frame.url(),
        pageUrl: source.page.url(),
        ...detail
      });
    });
    await context.exposeBinding('__sorMockRelayPublish', async (source, packet) => {
      if (!packet || typeof packet.room !== 'string' || !packet.room || !packet.payload) return;
      const recipients = context.pages().filter(targetPage => {
        if (targetPage === source.page || targetPage.isClosed()) return false;
        try {
          const targetUrl = new URL(targetPage.url());
          return targetUrl.origin === 'http://127.0.0.1:4249' &&
            targetUrl.searchParams.get('session') === packet.room;
        } catch (_) {
          return false;
        }
      });
      mockRelayTrace.push({
        room: packet.room,
        source: source.page.url(),
        recipients: recipients.map(targetPage => targetPage.url()),
        payloadId: packet.payload.id || null
      });
      await Promise.all(recipients.map(targetPage => targetPage.evaluate(payload => {
        const frame = document.getElementById('dock-relay');
        if (!frame?.contentWindow) return false;
        frame.contentWindow.postMessage({ __sorMockRelayDeliver: payload }, '*');
        return true;
      }, packet.payload)));
    });
    await context.addInitScript((mockRelayHtml) => {
      if (window.top !== window) return;
      const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
      if (!descriptor?.get || !descriptor?.set) {
        throw new Error('Cannot intercept the dock relay iframe src property in this browser.');
      }
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
        configurable: descriptor.configurable,
        enumerable: descriptor.enumerable,
        get() {
          return descriptor.get.call(this);
        },
        set(value) {
          if (this.id === 'dock-relay') {
            try {
              const target = new URL(String(value), window.location.href);
              if (target.hostname === 'vdo.socialstream.ninja') {
                // Use srcdoc instead of a network URL: Chromium's isolated test profile
                // has been turning even intercepted relay navigations into chrome-error.
                this.dataset.sorMockRelayPush = target.searchParams.get('push') || '';
                this.dataset.sorMockRelayRoom = target.searchParams.get('room') || '';
                this.removeAttribute('src');
                this.srcdoc = mockRelayHtml;
                return;
              }
            } catch (_) {}
          }
          return descriptor.set.call(this, value);
        }
      });

      // The mock frame posts the outbound relay envelope to its parent. Forward it
      // through the test relay binding, then deliver to matching session frames.
      window.addEventListener('message', event => {
        const frame = document.getElementById('dock-relay');
        if (!frame?.contentWindow || event.source !== frame.contentWindow) return;
        const packet = event.data?.__sorMockRelayOutbound;
        if (!packet) return;
        window.__sorMockRelayObserve({
          sourceIsRelayFrame: true,
          origin: event.origin,
          dataType: typeof event.data,
          keys: event.data && typeof event.data === 'object' ? Object.keys(event.data) : [],
          hasOverlayPayload: Boolean(packet.payload),
          room: packet.room
        }).catch(error => console.error('[SoR mock relay observer]', error));
        if (typeof window.__sorMockRelayPublish !== 'function') {
          console.error('[SoR mock relay] publish binding is unavailable in the parent page');
          return;
        }
        window.__sorMockRelayPublish(packet).catch(error => {
          console.error('[SoR mock relay] publish failed', error);
        });
      });
    }, MOCK_RELAY_HTML);

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:4249/lite/index.html');
    await page.locator('.source-card').nth(2).waitFor({ state: 'attached' });
    assert.equal(await page.locator('.source-card').count(), 3);
    assert.ok(!(await page.locator('body').evaluate(el => getComputedStyle(el).fontFamily)).includes('Inter'),
      'The Capture page must retain its existing system-font appearance');
    assert.equal(await page.locator('#quick-start').getAttribute('open'), '');
    assert.equal(await page.locator('.source-options:visible').count(), 2);
    assert.equal(await page.locator('[data-plugin-id="tiktok"]').isVisible(), false);
    await page.getByRole('button', { name: 'YouTube options', exact: true }).click();
    assert.equal(await page.getByLabel('Live Chat ID or Video ID (optional)', { exact: true }).isVisible(), true);
    const discoveryInterval = page.getByLabel('Automatic live-broadcast detection', { exact: true });
    assert.equal(await discoveryInterval.inputValue(), '5000');
    await discoveryInterval.selectOption('2000');
    assert.equal(await discoveryInterval.inputValue(), '2000');
    await discoveryInterval.selectOption('0');
    assert.equal(await discoveryInterval.inputValue(), '0');
    await page.getByRole('button', { name: 'YouTube options', exact: true }).click();
    await page.getByRole('button', { name: 'Twitch options', exact: true }).click();
    const twitchClientId = page.getByLabel('Twitch Client ID', { exact: true });
    assert.equal(await twitchClientId.isVisible(), true);
    assert.equal(await twitchClientId.isEditable(), false, 'The local OAuth helper is authoritative for the Twitch Client ID');
    assert.ok((await page.locator('[data-plugin-id="twitch"] .field__help').textContent()).includes('localhost:8080/api/twitch/callback'));
    assert.equal(await page.getByLabel('Channel (optional)', { exact: true }).isVisible(), true);
    await page.getByRole('button', { name: 'Twitch options', exact: true }).click();
    const initial = new URL(await page.locator('#session-url').inputValue());
    assert.ok(initial.searchParams.get('session'));
    assert.equal(initial.searchParams.get('chroma'), '202124');
    assert.equal(initial.searchParams.get('googlefont'), 'Inter');
    assert.equal(initial.searchParams.get('fontcolor'), 'E8EDF4');
    assert.equal(initial.searchParams.get('namecolor'), 'C7D5E5');
    assert.ok(initial.searchParams.has('nooutline'));
    assert.equal(await page.locator('#session-opt-sor-theme').isChecked(), true);
    assert.equal(await page.locator('#session-open').getAttribute('href'), initial.href);
    const captureDockInitial = new URL(await page.locator('#obs-dock-url').inputValue());
    const chatDockInitial = new URL(await page.locator('#obs-chat-url').inputValue());
    assert.equal(captureDockInitial.searchParams.get('view'), 'dock');
    assert.equal(chatDockInitial.searchParams.get('view'), 'activity');
    assert.equal(captureDockInitial.searchParams.get('session'), initial.searchParams.get('session'));
    assert.equal(chatDockInitial.searchParams.get('session'), initial.searchParams.get('session'));
    await page.locator('#session-options-toggle').click();
    await page.locator('#session-id').fill('fixture-session');
    await page.locator('#session-id').blur();
    assert.equal(await page.locator('#session-url').inputValue(), initial.href, 'Blur must not switch an active session');
    await page.locator('#session-apply').click();
    assert.equal(new URL(await page.locator('#session-url').inputValue()).searchParams.get('session'), 'fixture-session');
    assert.equal(new URL(await page.locator('#obs-dock-url').inputValue()).searchParams.get('session'), 'fixture-session');
    assert.equal(new URL(await page.locator('#obs-chat-url').inputValue()).searchParams.get('session'), 'fixture-session');
    await page.locator('#session-opt-transparent').check();
    const updated = new URL(await page.locator('#session-url').inputValue());
    assert.ok(updated.searchParams.has('transparent'));
    assert.ok(updated.searchParams.has('compact'));
    assert.equal(updated.searchParams.has('chroma'), false, 'transparent mode must override the SoR solid background');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Denied'); } } }));
    await page.locator('#session-copy').click();
    await page.waitForFunction(() => document.activeElement.id === 'session-url');
    assert.equal(await page.locator('#session-url').evaluate(el => el.selectionEnd - el.selectionStart), updated.href.length);
    await page.evaluate(() => {
      window.__sorOriginalMathRandom = Math.random;
      Math.random = () => 0;
    });
    await page.locator('#session-test').click();
    await page.evaluate(() => {
      Math.random = window.__sorOriginalMathRandom;
      delete window.__sorOriginalMathRandom;
    });
    assert.ok(
      (await page.locator('#activity-log').textContent()).includes('Thanks for keeping the stream fun tonight!'),
      'Send test message must use the remaining YouTube/Twitch presets, not Kick'
    );
    assert.match(await page.locator('#session-status').textContent(), /Check|check/);
    await page.locator('#quick-start summary').click();
    await page.waitForFunction(() => localStorage.getItem('ssn-lite::guide.quickStartOpen') === 'false');
    await page.reload();
    await page.locator('.source-card').nth(2).waitFor({ state: 'attached' });
    assert.equal(await page.locator('#quick-start').getAttribute('open'), null);
    assert.equal(new URL(await page.locator('#session-url').inputValue()).searchParams.get('session'), 'fixture-session');
    await page.getByRole('button', { name: 'YouTube options', exact: true }).click();
    assert.equal(await page.getByLabel('Automatic live-broadcast detection', { exact: true }).inputValue(), '0');
    await page.getByRole('button', { name: 'YouTube options', exact: true }).click();

    await page.locator('#activity-filter-donations').check();
    assert.match(await page.locator('.activity-empty').textContent(), /Turn off Donations only/);
    await page.locator('#activity-filter-donations').uncheck();
    await page.locator('#quick-start summary').click();
    // Exercise actual mounted provider controls without authorizing or contacting a provider.
    const reconnect = await page.evaluate(async () => {
      const { YoutubePlugin } = await import('/lite/plugins/youtubePlugin.js');
      const { TwitchPlugin } = await import('/lite/plugins/twitchPlugin.js');
      const results = [];
      for (const Plugin of [YoutubePlugin, TwitchPlugin]) {
        const host = document.createElement('div');
        document.body.append(host);
        const plugin = new Plugin({ messenger: { getSessionId: () => 'fixture' } });
        plugin.mount(host);
        const signedOutHidden = plugin.connectBtn.hidden;
        plugin.token = { accessToken: 'fixture', expiresAt: Date.now() + 60000 };
        plugin.setState('connected');
        plugin.handleDisconnect();
        const reconnectVisible = !plugin.connectBtn.hidden && !plugin.connectBtn.disabled;
        let attempts = 0;
        plugin.enable = () => { attempts++; plugin.setState('connected'); };
        plugin.connectBtn.click();
        results.push({ signedOutHidden, reconnectVisible, attempts, connected: plugin.state === 'connected' });
        plugin.handleDisconnect();
        host.remove();
      }
      return results;
    });
    for (const result of reconnect) assert.deepEqual(result, { signedOutHidden: true, reconnectVisible: true, attempts: 1, connected: true });

    const twitchJoinFlow = await page.evaluate(async () => {
      const { TwitchPlugin } = await import('/lite/plugins/twitchPlugin.js');
      const plugin = new TwitchPlugin({ messenger: { getSessionId: () => 'fixture' } });
      plugin.setState('connecting');
      plugin.handleChatStatus({ status: 'connected', meta: { joined: false, channel: '#stateofreason' } });
      const afterSocketConnect = plugin.state;
      plugin.handleChatStatus({ status: 'connected', meta: { joined: true, channel: '#stateofreason' } });
      return { afterSocketConnect, afterChannelJoin: plugin.state };
    });
    assert.deepEqual(twitchJoinFlow, { afterSocketConnect: 'connecting', afterChannelJoin: 'connected' },
      'Twitch must show Connected only after the configured channel join succeeds');

    const badgeDelivery = await page.evaluate(async () => {
      const { TwitchPlugin } = await import('/lite/plugins/twitchPlugin.js');
      let published = false;
      let releaseCatalog;
      const plugin = new TwitchPlugin({
        messenger: {
          getSessionId: () => 'fixture',
          send: () => { published = true; }
        },
        onActivity: () => {}
      });
      // Simulate the state after the Twitch channel join has been confirmed.
      plugin.setState('connected');
      plugin.channelUserId = '123456';
      plugin.badgeCatalog = null;
      plugin.badgeCatalogChannelId = null;
      plugin.badgeCatalogExpiresAt = 0;
      plugin.ensureTwitchBadgeCatalog = () => new Promise(resolve => { releaseCatalog = resolve; });

      const payload = {
        id: 'badge-delay-fixture',
        type: 'twitch',
        platform: 'twitch',
        event: 'message',
        chatname: 'Badge Delay Viewer',
        chatmessage: 'This message must not wait for badge artwork.',
        rawMessage: 'This message must not wait for badge artwork.',
        nameColor: '#9146FF',
        badges: { moderator: '1' },
        isModerator: true,
        raw: { channel: '#stateofreason', tags: { badges: { moderator: '1' } } }
      };
      const publication = plugin.publishWithDecorations(payload, {
        channel: 'stateofreason',
        rawMessage: payload.rawMessage,
        silent: true
      });
      const outcome = await Promise.race([
        publication.then(() => 'published'),
        new Promise(resolve => window.setTimeout(() => resolve('timed-out'), 120))
      ]);
      const result = {
        outcome,
        published,
        semanticModeratorFlagPreserved: payload.isModerator === true,
        noImageBadgeWhileCataloguePending: Array.isArray(payload.chatbadges) && payload.chatbadges.length === 0
      };
      releaseCatalog?.(new Map());
      await publication;
      return result;
    });
    assert.deepEqual(badgeDelivery, {
      outcome: 'published',
      published: true,
      semanticModeratorFlagPreserved: true,
      noImageBadgeWhileCataloguePending: true
    }, 'Twitch messages must publish while the optional badge catalogue is still pending');

    const cachedBadgeDecoration = await page.evaluate(async () => {
      const { TwitchPlugin } = await import('/lite/plugins/twitchPlugin.js');
      const plugin = new TwitchPlugin({
        messenger: { getSessionId: () => 'fixture', send: () => {} },
        onActivity: () => {}
      });
      plugin.channelUserId = '123456';
      plugin.badgeCatalogChannelId = '123456';
      plugin.badgeCatalogExpiresAt = Date.now() + 60000;
      plugin.badgeCatalog = new Map([['subscriber/12', {
        setId: 'subscriber', version: '12', url: 'https://static-cdn.jtvnw.net/badges/v1/cached/2x', title: 'Subscriber'
      }]]);
      plugin.ensureTwitchBadgeCatalog = () => { throw new Error('A fresh channel catalogue should not be fetched'); };
      const payload = {
        type: 'twitch', platform: 'twitch',
        badges: { subscriber: '12' },
        badgeInfo: { subscriber: '8' },
        raw: { tags: {} }
      };
      const result = plugin.decorateTwitchBadges(payload);
      return {
        returnedPromise: Boolean(result && typeof result.then === 'function'),
        badges: payload.chatbadges
      };
    });
    assert.equal(cachedBadgeDecoration.returnedPromise, false, 'Cached badge decoration must be synchronous');
    assert.deepEqual(cachedBadgeDecoration.badges, [{
      type: 'image', setId: 'subscriber', version: '12',
      url: 'https://static-cdn.jtvnw.net/badges/v1/cached/2x',
      alt: 'Subscriber · 8 months', title: 'Subscriber · 8 months'
    }], 'Cached official badge artwork and subscriber tenure should remain intact');

    // Automatic YouTube discovery must not pulse the manual Connect button or
    // rewrite the existing "Waiting for broadcast" state on each interval.
    const discoveryUi = await page.evaluate(async () => {
      const { YoutubePlugin } = await import('/lite/plugins/youtubePlugin.js');
      const { TwitchPlugin } = await import('/lite/plugins/twitchPlugin.js');
      const messenger = { getSessionId: () => 'fixture' };
      const youtubeStates = [];
      const youtubeHost = document.createElement('div');
      document.body.append(youtubeHost);
      const youtube = new YoutubePlugin({
        messenger,
        onStatus: ({ state }) => youtubeStates.push(state)
      });
      youtube.mount(youtubeHost);
      youtube.token = { accessToken: 'fixture', expiresAt: Date.now() + 60000 };
      youtube.refreshStatus();
      youtube.broadcastDiscoveryIntervalMs = 15;
      let discoveryAttempts = 0;
      youtube.resolveLiveChatId = async () => {
        discoveryAttempts += 1;
        return null;
      };
      youtube.setState('waiting', { message: 'Waiting for an active YouTube broadcast.' });

      const connectDisabledMutations = [];
      const statusMutations = [];
      const streamLabelMutations = [];
      const connectObserver = new MutationObserver(records => {
        connectDisabledMutations.push(...records.map(record => record.attributeName));
      });
      const statusObserver = new MutationObserver(records => {
        statusMutations.push(...records.map(record => record.type));
      });
      const streamLabelObserver = new MutationObserver(records => {
        streamLabelMutations.push(...records.map(record => record.type));
      });
      connectObserver.observe(youtube.connectBtn, { attributes: true, attributeFilter: ['disabled'] });
      statusObserver.observe(youtube.statusNode, { childList: true, characterData: true, subtree: true });
      streamLabelObserver.observe(youtube.streamLabel, {
        attributes: true,
        attributeFilter: ['hidden'],
        childList: true,
        characterData: true,
        subtree: true
      });

      const twitchHost = document.createElement('div');
      document.body.append(twitchHost);
      const twitch = new TwitchPlugin({ messenger });
      twitch.mount(twitchHost);
      twitch.token = { accessToken: 'fixture', expiresAt: Date.now() + 60000 };
      twitch.refreshStatus();
      const twitchBefore = {
        state: twitch.state,
        status: twitch.statusNode.textContent,
        connectDisabled: twitch.connectBtn.disabled,
        connectHidden: twitch.connectBtn.hidden
      };

      try {
        youtube.scheduleBroadcastDiscovery();
        await new Promise(resolve => window.setTimeout(resolve, 110));
        await Promise.resolve();
      } finally {
        youtube.stopBroadcastDiscovery();
        connectObserver.disconnect();
        statusObserver.disconnect();
        streamLabelObserver.disconnect();
      }

      const twitchAfter = {
        state: twitch.state,
        status: twitch.statusNode.textContent,
        connectDisabled: twitch.connectBtn.disabled,
        connectHidden: twitch.connectBtn.hidden
      };
      const result = {
        discoveryAttempts,
        youtubeStates,
        youtubeState: youtube.state,
        youtubeStatus: youtube.statusNode.textContent,
        youtubeConnectDisabled: youtube.connectBtn.disabled,
        youtubeConnectHidden: youtube.connectBtn.hidden,
        connectDisabledMutations,
        statusMutations,
        streamLabelMutations,
        twitchBefore,
        twitchAfter
      };
      youtubeHost.remove();
      twitchHost.remove();
      return result;
    });
    assert.ok(discoveryUi.discoveryAttempts >= 2, 'Automatic discovery must retry at the configured interval');
    assert.deepEqual(discoveryUi.youtubeStates, ['waiting'], 'Background checks must not enter connecting or repeatedly reset waiting');
    assert.equal(discoveryUi.youtubeState, 'waiting');
    assert.equal(discoveryUi.youtubeStatus, 'Waiting for broadcast');
    assert.equal(discoveryUi.youtubeConnectDisabled, false, 'Manual Connect must remain enabled during discovery');
    assert.equal(discoveryUi.youtubeConnectHidden, false);
    assert.deepEqual(discoveryUi.connectDisabledMutations, [], 'Background discovery must not toggle the manual Connect button');
    assert.deepEqual(discoveryUi.statusMutations, [], 'The Waiting for broadcast status must not be rewritten on each check');
    assert.deepEqual(discoveryUi.streamLabelMutations, [], 'The secondary YouTube broadcast label must not be rewritten or toggled on each check');
    assert.deepEqual(discoveryUi.twitchAfter, discoveryUi.twitchBefore, 'YouTube discovery must not alter Twitch controls or status');

    const staleYouTubeSetup = await page.evaluate(async () => {
      const { YoutubePlugin } = await import('/lite/plugins/youtubePlugin.js');
      const plugin = new YoutubePlugin({ messenger: { getSessionId: () => 'fixture' } });
      let releaseLookup;
      let listeningStarts = 0;
      plugin.resolveLiveChatId = () => new Promise(resolve => { releaseLookup = resolve; });
      plugin.prepareEmotesForChannel = async () => {};
      plugin.startListening = () => { listeningStarts += 1; };
      plugin.startSubscriberWatcher = () => {};
      plugin.setState('connecting');
      const setup = plugin.setupLiveChat();
      await Promise.resolve();
      plugin.disable();
      plugin.setState('idle');
      releaseLookup({ id: 'stale-live-chat-id', source: 'auto' });
      await setup;
      return {
        state: plugin.state,
        listeningStarts,
        discoveryInFlight: plugin.broadcastDiscoveryInFlight
      };
    });
    assert.deepEqual(staleYouTubeSetup, {
      state: 'idle',
      listeningStarts: 0,
      discoveryInFlight: false
    }, 'A late broadcast lookup must not reconnect YouTube after disconnect');

    fs.mkdirSync('artifacts/lite-review', { recursive: true });
    await page.screenshot({ path: 'artifacts/lite-review/desktop.png', fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile layout must not overflow');
    await page.screenshot({ path: 'artifacts/lite-review/mobile.png', fullPage: true });
    await page.goto('http://127.0.0.1:4249/lite/guide.html');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Guide must fit mobile');
    assert.equal(await page.locator('h1').textContent(), 'SoR STREAM CONTROL · OBS setup');
    await page.screenshot({ path: 'artifacts/lite-review/guide-mobile.png', fullPage: true });
    await page.evaluate(() => localStorage.setItem('ssn-lite::session.currentId', JSON.stringify('stale-local-session')));
    await page.goto('http://127.0.0.1:4249/lite/index.html?view=activity&session=private-chat-fixture-session');
    // The view class is applied before async auth restoration and startSession().
    await page.waitForFunction(() => document.body.classList.contains('activity-popout') &&
      localStorage.getItem('ssn-lite::session.currentId') === JSON.stringify('private-chat-fixture-session'));
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('ssn-lite::session.currentId'))), 'private-chat-fixture-session',
      'The explicit SoR CHAT URL session must override stale dock-local storage');
    assert.equal(await page.locator('#activity-heading').isVisible(), false);
    assert.equal(await page.locator('#chat-relay-status').isVisible(), true);
    assert.equal(await page.locator('#chat-composer').isVisible(), true);
    assert.equal(await page.locator('#chat-composer-input').getAttribute('placeholder'), 'Type message...');
    assert.equal(await page.locator('#chat-send-youtube').isChecked(), true);
    assert.equal(await page.locator('#chat-send-twitch').isChecked(), true);
    assert.equal(await page.locator('.activity-empty').count(), 0,
      'SoR CHAT must not show the centered waiting placeholder');
    assert.equal(await page.locator('.activity-status__message').filter({ hasText: 'Session set to' }).count(), 0,
      'Opening SoR CHAT must not create a session-ID system bubble');
    await page.locator('#chat-emoji-toggle').click();
    await page.locator('#chat-emoji-picker [data-emoji="🔥"]').click();
    assert.equal(await page.locator('#chat-composer-input').inputValue(), '🔥',
      'The bundled emoji picker must insert Unicode emoji into the composer');
    await page.locator('#chat-composer-input').fill('first line\nsecond line\nthird line');
    assert.ok(await page.locator('#chat-composer-input').evaluate(node => node.getBoundingClientRect().height > 38),
      'The composer textarea must expand for multiline text');
    await page.locator('#chat-composer-input').fill('');
    assert.equal(await page.title(), 'SoR CHAT — State Of Reason');
    assert.ok((await page.locator('#activity-log').evaluate(el => getComputedStyle(el).fontFamily)).includes('Inter'));
    assert.equal(await page.locator('#session').isVisible(), false);
    assert.equal(await page.locator('.source-card').count(), 0);
    const obs = await context.newPage();
    await obs.addInitScript(() => { window.obsstudio = {}; });
    await obs.goto('http://127.0.0.1:4249/lite/index.html');
    await obs.locator('.source-card').nth(2).waitFor({ state: 'attached' });
    assert.equal(await obs.locator('#quick-start').isVisible(), false);
    assert.equal(await obs.locator('#session-test').isVisible(), true);

    const relaySession = 'sor-two-dock-relay-regression';
    const relayCapture = await context.newPage();
    const relayChat = await context.newPage();
    const relayOtherSession = await context.newPage();
    const relayPageErrors = [];
    for (const relayPage of [relayCapture, relayChat, relayOtherSession]) {
      relayPage.on('pageerror', error => relayPageErrors.push(error.message));
    }
    await Promise.all([
      relayCapture.goto(`http://127.0.0.1:4249/lite/index.html?view=dock&session=${relaySession}`),
      relayChat.goto(`http://127.0.0.1:4249/lite/index.html?view=activity&session=${relaySession}`),
      relayOtherSession.goto('http://127.0.0.1:4249/lite/index.html?view=activity&session=sor-isolated-relay-regression')
    ]);
    const waitForRelayReady = relayPage => relayPage.waitForFunction(() =>
      document.getElementById('session-indicator')?.title === 'Relay page loaded; check your overlay to confirm delivery'
    );
    await Promise.all([waitForRelayReady(relayCapture), waitForRelayReady(relayChat), waitForRelayReady(relayOtherSession)]);
    assert.equal(await relayCapture.locator('#session-test').isVisible(), true);
    assert.equal(await relayChat.locator('#activity-heading').isVisible(), false);
    assert.equal(await relayChat.locator('#chat-relay-status').isVisible(), true);
    assert.equal(await relayChat.locator('#chat-composer').isVisible(), true);
    assert.equal(await relayChat.locator('.activity-empty').count(), 0);
    assert.equal(await relayChat.locator('#activity-log .activity-item').count(), 0);
    assert.equal(await relayOtherSession.locator('#activity-log .activity-item').count(), 0);

    const getMockRelayFrame = async (dockPage, dockName, expectedRoom) => {
      const frameElement = await dockPage.locator('#dock-relay').elementHandle();
      assert.ok(frameElement, `${dockName} dock must contain its relay iframe element`);
      const frame = await frameElement.contentFrame();
      assert.ok(
        frame,
        `${dockName} dock iframe must expose a browsing context (src: ${await dockPage.locator('#dock-relay').getAttribute('src')})`
      );
      await frame.waitForLoadState('load');
      const documentState = await frame.evaluate(() => ({
        ready: document.readyState === 'complete',
        marker: document.body?.dataset.sorMockRelay || null,
        push: window.frameElement?.dataset.sorMockRelayPush || null
      }));
      assert.deepEqual(
        documentState,
        { ready: true, marker: 'ready', push: expectedRoom },
        `${dockName} dock must load the inline relay fixture for its own session`
      );
      return frame;
    };
    const captureRelayFrame = await getMockRelayFrame(relayCapture, 'Capture', relaySession);
    await getMockRelayFrame(relayChat, 'SoR CHAT', relaySession);
    await getMockRelayFrame(relayOtherSession, 'Isolated CHAT', 'sor-isolated-relay-regression');
    assert.equal(
      await captureRelayFrame.evaluate(() => typeof window.__sorMockRelayPublish),
      'function',
      'The test relay binding must be available inside the loaded inline fixture'
    );

    await relayCapture.locator('#session-test').click();
    try {
      await relayChat.waitForFunction(() => document.querySelectorAll('#activity-log .activity-item').length === 1);
    } catch (error) {
      const dockState = await Promise.all([relayCapture, relayChat, relayOtherSession].map(async dockPage => ({
        url: dockPage.url(),
        relayFrameSrc: await dockPage.locator('#dock-relay').getAttribute('src').catch(() => null),
        relayStatus: await dockPage.locator('#session-indicator').getAttribute('title').catch(() => null),
        activityCount: await dockPage.locator('#activity-log .activity-item').count().catch(() => -1)
      })));
      const iframeState = await captureRelayFrame.evaluate(() => ({
        href: location.href,
        title: document.title,
        bodyText: document.body?.innerText || '',
        hasRelayObserver: typeof window.__sorMockRelayObserve,
        hasRelayPublisher: typeof window.__sorMockRelayPublish
      })).catch(e => ({ inspectError: e.message }));
      throw new Error(`${error.message}\nMock relay messages: ${JSON.stringify(mockRelayMessages)}\nMock relay trace: ${JSON.stringify(mockRelayTrace)}\nIframe state: ${JSON.stringify(iframeState)}\nDock state: ${JSON.stringify(dockState)}`);
    }
    assert.equal(await relayChat.locator('#activity-log .activity-item').count(), 1,
      'A Capture test message must arrive once in the separate SoR CHAT dock');
    await relayChat.waitForTimeout(120);
    assert.equal(await relayChat.locator('#activity-log .activity-item').count(), 1,
      'The Capture-to-CHAT relay must not duplicate a single test message');
    assert.equal(await relayOtherSession.locator('#activity-log .activity-item').count(), 0,
      'A dock listening on a different session must not receive the message');

    const twitchActionFixture = {
      id: 'relay-twitch-action-fixture',
      type: 'twitch',
      platform: 'twitch',
      event: 'action',
      chatname: 'Twitch Action Viewer',
      chatmessage: 'waves hello',
      nameColor: '#9146FF',
      isModerator: true,
      badges: { moderator: '1' },
      chatbadges: [{
        type: 'image', setId: 'moderator', version: '1',
        url: 'https://static-cdn.jtvnw.net/badges/v1/test/2',
        alt: 'Moderator', title: 'Moderator'
      }],
      timestamp: Date.now(),
      raw: { tags: { badges: { moderator: '1' } } }
    };
    const sendRelayFixture = async payload => {
      await relayCapture.evaluate(message => {
        const relay = document.getElementById('dock-relay');
        if (!relay?.contentWindow) {
          throw new Error('Capture relay iframe is not available for a fixture message.');
        }
        // Match DockMessenger.post(): keep the production sendData envelope.
        relay.contentWindow.postMessage({
          sendData: { overlayNinja: message },
          type: 'pcs'
        }, '*');
      }, payload);
    };
    await sendRelayFixture(twitchActionFixture);
    const twitchAction = relayChat.locator('.activity-item[data-platform="twitch"][data-event-type="action"]');
    await twitchAction.waitFor({ state: 'attached' });
    assert.equal(await twitchAction.locator('.activity-item__name').textContent(), 'Twitch Action Viewer');
    assert.equal(await twitchAction.locator('.activity-item__name').evaluate(el => getComputedStyle(el).color), 'rgb(145, 70, 255)');
    assert.equal(await twitchAction.locator('.activity-item__badge').count(), 1,
      'Official Twitch badge artwork should render as an image badge');
    assert.equal(await twitchAction.locator('.activity-item__message').textContent(), 'waves hello');
    assert.equal(await twitchAction.locator('.activity-item__message').evaluate(el => getComputedStyle(el).fontStyle), 'italic',
      'Twitch /me action messages should render in italics');

    const youtubeFixture = {
      id: 'youtube-relay-youtube-superchat-fixture',
      type: 'youtube',
      platform: 'youtube',
      event: 'superchat',
      chatname: 'Verified YouTube Member',
      chatmessage: 'Thanks for the stream!',
      isVerified: true,
      isMember: true,
      timestamp: Date.now() + 1
    };
    await sendRelayFixture(youtubeFixture);
    const youtubeSuperchat = relayChat.locator('.activity-item[data-platform="youtube"][data-event-type="superchat"]');
    await youtubeSuperchat.waitFor({ state: 'attached' });
    assert.equal(await youtubeSuperchat.locator('.activity-item__name').textContent(), 'Verified YouTube Member');
    assert.equal(await youtubeSuperchat.locator('.activity-item__badge-role--verified').count(), 1);
    assert.equal(await youtubeSuperchat.locator('.activity-item__badge-role--member').count(), 1);
    assert.ok((await youtubeSuperchat.locator('.activity-item__chips').textContent()).includes('Super Chat'));
    await sendRelayFixture(youtubeFixture);
    assert.equal(
      await relayChat.locator('.activity-item[data-platform="youtube"][data-event-type="superchat"]').count(),
      1,
      'A replayed YouTube API message with the same stable ID must not duplicate in SoR CHAT'
    );
    const twitchBitsFixture = {
      id: 'relay-twitch-bits-fixture',
      type: 'twitch',
      platform: 'twitch',
      event: 'bits',
      chatname: 'Bits Viewer',
      chatmessage: 'Cheer!',
      hasDonation: '100 bits',
      bits: 100,
      timestamp: Date.now() + 2
    };
    await sendRelayFixture(twitchBitsFixture);
    const twitchBits = relayChat
      .locator('.activity-item[data-platform="twitch"][data-event-type="bits"]')
      .filter({ hasText: 'Bits Viewer' });
    await twitchBits.waitFor({ state: 'attached' });
    assert.equal(await twitchBits.count(), 1, 'The bits assertion must target only its own relay fixture');
    assert.equal(await twitchBits.locator('.activity-chip--bits').textContent(), '100 bits');
    assert.equal(await twitchBits.locator('.activity-chip--donation').count(), 0,
      'Twitch Bits should use the Bits chip, not the donation chip');
    assert.deepEqual(relayPageErrors, [], 'Both OBS dock views must process relay messages without page errors');
    assert.deepEqual(errors, []);
    console.log('Lite UI: onboarding, sessions, URL options, reconnect, mobile, guide, SoR CHAT, two-dock relay, badge delivery and platform rendering pass');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

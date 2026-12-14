const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startStaticServer } = require('./playwright-static-server.cjs');

(async () => {
  const server = await startStaticServer({ root: process.cwd(), port: 4248 });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.route('**/*', route => route.request().url().startsWith('http://127.0.0.1:4248/') ? route.continue() : route.abort());
    await page.goto('http://127.0.0.1:4248/lite/index.html');
    const results = await page.evaluate(async () => {
      const { EmoteManager } = await import('/lite/utils/emoteManager.js');
      const { TwitchPlugin } = await import('/lite/plugins/twitchPlugin.js');
      const manager = new EmoteManager();
      manager.fetchChannelEmotes = async () => ({ Wave: '/wave.png', Overlay: { url: '/overlay.png', zw: true } });
      const input = '<i><small>Wave</small></i> <img src="/native.png" alt="hello Wave there"> Wave';
      const rendered = await manager.render(input, { platform: 'twitch', userId: 'fixture' });
      const container = document.createElement('div');
      container.innerHTML = rendered;
      const plain = await manager.render('hello &amp; &lt;world&gt; Wave Overlay', { platform: 'twitch', userId: 'fixture' });
      const plainContainer = document.createElement('div');
      plainContainer.innerHTML = plain;

      const youtubeManager = new EmoteManager();
      youtubeManager.fetchChannelEmotes = async () => ({});
      const dynamicYoutubeFetches = [];
      youtubeManager.fetchYouTubeNativeEmotes = async videoId => {
        dynamicYoutubeFetches.push(videoId);
        return {
          ':new-emote-added-later:': 'https://yt3.ggpht.com/fixture-dynamic-emote=w48-h48-c-k-nd',
          ':face-blue-smiling:': 'https://yt3.ggpht.com/fixture-updated-smiling=w48-h48-c-k-nd',
          ':elbowbump:': 'https://yt3.ggpht.com/stale-wrong-elbowbump=w48-h48-c-k-nd',
          ':gstatic-emote:': 'https://www.gstatic.com/youtube/img/emojis/fixture.png'
        };
      };
      const youtubeShortcodes = [
        ':person-turqouise-waving:',
        ':face-red-droopy-eyes:',
        ':face-blue-smiling:',
        ':glasses-purple-yellow-diamond:',
        ':face-pink-tears:',
        ':new-emote-added-later:',
        ':gstatic-emote:',
        ':elbowbump:'
      ].join('');
      const youtubeVideoId = 'dQw4w9WgXcQ';
      const youtubeRendered = await youtubeManager.render(
        `message ${youtubeShortcodes} unknown :not-a-youtube-emote:`,
        { platform: 'youtube', channelId: 'fixture-youtube-channel', videoId: youtubeVideoId }
      );
      const youtubeRenderedFromCache = await youtubeManager.render(
        ':new-emote-added-later:',
        { platform: 'youtube', channelId: 'fixture-youtube-channel', videoId: youtubeVideoId }
      );
      const youtubeContainer = document.createElement('div');
      youtubeContainer.innerHTML = youtubeRendered;
      const youtubeCachedContainer = document.createElement('div');
      youtubeCachedContainer.innerHTML = youtubeRenderedFromCache;
      const fallbackYoutubeManager = new EmoteManager();
      fallbackYoutubeManager.fetchChannelEmotes = async () => ({});
      const fallbackYoutubeRendered = await fallbackYoutubeManager.render(
        ':person-turqouise-waving:', { platform: 'youtube' }
      );
      const fallbackYoutubeContainer = document.createElement('div');
      fallbackYoutubeContainer.innerHTML = fallbackYoutubeRendered;

      const failedYoutubeManager = new EmoteManager();
      failedYoutubeManager.fetchChannelEmotes = async () => ({});
      let failedYoutubeFetches = 0;
      failedYoutubeManager.fetchYouTubeNativeEmotes = async () => {
        failedYoutubeFetches += 1;
        throw new Error('fixture metadata unavailable');
      };
      const originalConsoleWarn = console.warn;
      console.warn = () => {};
      try {
        await failedYoutubeManager.render(':future-emote-unavailable:', {
          platform: 'youtube', videoId: 'dQw4w9WgXcQ'
        });
        await failedYoutubeManager.render(':future-emote-unavailable:', {
          platform: 'youtube', videoId: 'dQw4w9WgXcQ'
        });
      } finally {
        console.warn = originalConsoleWarn;
      }

      const twitchPlugin = new TwitchPlugin({
        messenger: { getSessionId: () => 'twitch-emote-fixture', send: () => {} },
        emotes: { render: async value => value }
      });
      twitchPlugin.state = 'connected';
      twitchPlugin.decorateTwitchBadges = () => {};
      twitchPlugin.buildEmoteContext = () => ({ platform: 'twitch' });
      const twitchPublished = [];
      twitchPlugin.publish = payload => { twitchPublished.push(payload); };
      await twitchPlugin.publishWithDecorations({
        id: 'fixture-twitch-gif',
        type: 'twitch',
        platform: 'twitch',
        chatname: 'GIF Viewer',
        chatmessage: '',
        contentimg: 'https://example.test/fixture.gif',
        rawMessage: 'celebration gif',
        meta: { gifLabel: 'celebration gif' }
      }, { channel: 'fixture', rawMessage: 'celebration gif' });
      await twitchPlugin.publishWithDecorations({
        id: 'fixture-twitch-text',
        type: 'twitch',
        platform: 'twitch',
        chatname: 'Text Viewer',
        chatmessage: ''
      }, { channel: 'fixture', rawMessage: 'ordinary fallback text' });

      return {
        rendered,
        nativeAlt: container.querySelector('img[src="/native.png"]')?.getAttribute('alt'),
        waveCount: container.querySelectorAll('img[src="/wave.png"]').length,
        replyWave: !!container.querySelector('i small img[src="/wave.png"]'),
        plainText: plainContainer.textContent,
        zeroWidth: !!plainContainer.querySelector('.zero-width-span img.zero-width-emote'),
        unchanged: await manager.render('<b>ordinary text</b>', { platform: 'twitch', userId: 'fixture' }),
        youtubeEmoteCount: youtubeContainer.querySelectorAll('img.youtube-native-emote').length,
        youtubeEmoteAlts: Array.from(youtubeContainer.querySelectorAll('img.youtube-native-emote')).map(image => image.alt),
        youtubeLegacyFallbacks: [':face-red-droopy-eyes:', ':elbowbump:'].map(shortcode => ({
          shortcode,
          src: youtubeContainer.querySelector(`img.youtube-native-emote[alt="${shortcode}"]`)?.getAttribute('src') || ''
        })),
        youtubeFallbackEmoteCount: fallbackYoutubeContainer.querySelectorAll('img.youtube-native-emote').length,
        youtubeDynamicEmoteSrc: youtubeContainer.querySelector('img[alt=":new-emote-added-later:"]')?.getAttribute('src'),
        youtubeDynamicOverrideSrc: youtubeContainer.querySelector('img[alt=":face-blue-smiling:"]')?.getAttribute('src'),
        youtubeGstaticEmoteSrc: youtubeContainer.querySelector('img[alt=":gstatic-emote:"]')?.getAttribute('src'),
        youtubeCachedEmoteCount: youtubeCachedContainer.querySelectorAll('img.youtube-native-emote').length,
        youtubeDynamicFetches: dynamicYoutubeFetches,
        failedYoutubeFetches,
        youtubeUnknownTextPreserved: youtubeContainer.textContent.includes(':not-a-youtube-emote:'),
        twitchGifChatmessage: twitchPublished[0]?.chatmessage,
        twitchOrdinaryFallback: twitchPublished[1]?.chatmessage,
        unsupportedKickEmotes: await manager.fetchSevenChannel({ platform: 'kick', userId: 'legacy-kick-channel' })
      };
    });
    assert.equal(results.nativeAlt, 'hello Wave there', 'Emote names inside existing attributes must remain text');
    assert.equal(results.waveCount, 2, results.rendered);
    assert.equal(results.replyWave, true, 'Emotes at the edge of reply markup must render');
    assert.equal(results.plainText, 'hello & <world>  ');
    assert.equal(results.zeroWidth, true);
    assert.equal(results.unchanged, '<b>ordinary text</b>');
    assert.equal(results.youtubeEmoteCount, 5,
      'Dynamic picker shortcuts and the two supported picker-omitted native shortcuts must render');
    assert.deepEqual(results.youtubeEmoteAlts, [
      ':face-red-droopy-eyes:',
      ':face-blue-smiling:',
      ':new-emote-added-later:',
      ':gstatic-emote:',
      ':elbowbump:'
    ]);
    assert.deepEqual(results.youtubeLegacyFallbacks.map(entry => entry.shortcode), [
      ':face-red-droopy-eyes:',
      ':elbowbump:'
    ]);
    const expectedNativeImageIds = {
      ':face-red-droopy-eyes:': 'oih9s26MOYPWC_uL6tgaeOlXSGBv8MMoDrWzBt-80nEiVSL9nClgnuzUAKqkU9_TWygF6CI',
      ':elbowbump:': '2ou58X5XuhTrxjtIM2wew1f-HKRhN_T5SILQgHE-WD9dySzzJdGwL4R1gpKiJXcbtq6sjQ'
    };
    for (const entry of results.youtubeLegacyFallbacks) {
      assert.equal(
        entry.src,
        `https://yt3.ggpht.com/${expectedNativeImageIds[entry.shortcode]}=w24-h24-c-k-nd`,
        `Expected the verified YouTube-native image ID for ${entry.shortcode}`
      );
    }
    assert.equal(results.youtubeFallbackEmoteCount, 1,
      'The bundled lookup must remain available when no active video ID can be resolved');
    assert.match(results.youtubeDynamicEmoteSrc || '', /fixture-dynamic-emote/);
    assert.match(results.youtubeDynamicOverrideSrc || '', /fixture-updated-smiling/,
      'Fresh YouTube metadata must override a stale bundled image URL');
    assert.match(results.youtubeGstaticEmoteSrc || '', /gstatic/);
    assert.equal(results.youtubeCachedEmoteCount, 1);
    assert.deepEqual(results.youtubeDynamicFetches, ['dQw4w9WgXcQ'],
      'Native YouTube emote metadata must be cached per active video');
    assert.equal(results.failedYoutubeFetches, 1,
      'A failed metadata lookup must be cooled down instead of retrying for every chat message');
    assert.equal(results.youtubeUnknownTextPreserved, true,
      'Unknown YouTube colon tokens must remain readable text');
    assert.equal(results.twitchGifChatmessage, '',
      'Twitch GIF labels must not be copied into the visible chat-message text');
    assert.equal(results.twitchOrdinaryFallback, 'ordinary fallback text',
      'Ordinary Twitch messages must retain their raw-text fallback');
    assert.equal(results.unsupportedKickEmotes, null, 'The Lite emote manager must not query Kick-specific emote endpoints');
    console.log('Lite emote rendering: Twitch native/third-party emotes, YouTube shortcodes and GIF-only media rendering pass');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

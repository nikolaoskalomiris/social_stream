'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const { chromium } = require('playwright');
const { startStaticServer } = require('./playwright-static-server.cjs');

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

(async () => {
  const root = path.resolve(__dirname, '..');
  const port = await reservePort();
  const server = await startStaticServer({ root, port });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/lite/guide.html`);

    const result = await page.evaluate(async () => {
      const { YoutubePlugin } = await import('./plugins/youtubePlugin.js');
      const activity = [];
      const makePlugin = () => {
        const plugin = new YoutubePlugin({
          messenger: { getSessionId: () => 'youtube-retry-fixture-session' },
          onActivity: entry => activity.push(entry),
          onStatus: () => {},
          autoConnect: false
        });
        plugin.token = {
          accessToken: 'fixture-access-token',
          authSource: 'sor-local-server',
          expiresAt: Date.now() + 3600000
        };
        plugin.isTokenValid = () => true;
        plugin.ensureLocalAccessToken = async () => true;
        plugin.refreshStatus = () => {};
        return plugin;
      };

      const discovery = makePlugin();
      discovery.broadcastDiscoveryIntervalMs = 5000;
      discovery.state = 'connecting';
      const discoveryDelays = [];
      const discoveryErrors = [
        discovery.createApiError({
          error: {
            message: 'The service is currently unavailable.',
            errors: [{ reason: 'backendError' }]
          }
        }, 503, 'liveBroadcasts'),
        discovery.createApiError({
          error: {
            message: 'The service is currently unavailable.',
            errors: [{ reason: 'backendError' }]
          }
        }, 503, 'liveBroadcasts'),
        null
      ];
      discovery.resolveLiveChatId = async () => {
        const next = discoveryErrors.shift();
        if (next instanceof Error) throw next;
        return next;
      };
      discovery.scheduleBroadcastDiscovery = delay => discoveryDelays.push(delay);
      await discovery.setupLiveChat();
      const discoveryStateAfterFirstFailure = discovery.state;
      await discovery.setupLiveChat();
      const discoveryStateAfterSecondFailure = discovery.state;
      await discovery.setupLiveChat();

      const poll = makePlugin();
      poll.state = 'connected';
      poll.liveChatId = 'fixture-live-chat';
      poll.pollInterval = 5000;
      const originalFetch = window.fetch;
      const originalSetTimeout = window.setTimeout;
      const originalClearTimeout = window.clearTimeout;
      const scheduled = [];
      const reports = [];
      poll.reportError = error => reports.push(error?.message || String(error));
      const responses = [
        new Response(JSON.stringify({
          error: {
            code: 503,
            message: 'The service is currently unavailable.',
            errors: [{ reason: 'backendError' }]
          }
        }), {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '8' }
        }),
        new Response(JSON.stringify({
          items: [],
          nextPageToken: 'fixture-next-token',
          pollingIntervalMillis: 8000
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      ];
      window.fetch = async () => responses.shift();
      window.setTimeout = (callback, delay) => {
        scheduled.push({ callback, delay });
        return scheduled.length;
      };
      window.clearTimeout = () => {};

      let pollSnapshot;
      try {
        await poll.pollChat();
        pollSnapshot = {
          stateAfterFailure: poll.state,
          retryAttemptAfterFailure: poll.pollRetryAttempt,
          retryDelay: scheduled[0]?.delay || 0,
          retryLogCount: activity.filter(entry => /chat polling temporarily unavailable/i.test(entry.message || '')).length,
          retryMessage: activity.find(entry => /chat polling temporarily unavailable/i.test(entry.message || ''))?.message || ''
        };
        if (scheduled[0]) await scheduled[0].callback();
        pollSnapshot.stateAfterSuccess = poll.state;
        pollSnapshot.retryAttemptAfterSuccess = poll.pollRetryAttempt;
        pollSnapshot.normalPollDelay = scheduled[1]?.delay || 0;
        pollSnapshot.reportedErrors = reports.length;
      } finally {
        window.fetch = originalFetch;
        window.setTimeout = originalSetTimeout;
        window.clearTimeout = originalClearTimeout;
      }

      const offlineAt = '2026-12-14T20:00:00.000Z';
      const offlinePoll = makePlugin();
      offlinePoll.state = 'connected';
      offlinePoll.liveChatId = 'fixture-offline-chat';
      let offlineRecovery = null;
      offlinePoll.beginLiveChatRecovery = ({ reason } = {}) => {
        offlineRecovery = {
          reason: reason?.reason || '',
          offlineAt: reason?.offlineAt || ''
        };
        return true;
      };
      window.fetch = async () => new Response(JSON.stringify({
        items: [],
        nextPageToken: 'offline-page-token',
        pollingIntervalMillis: 5000,
        offlineAt
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
      await offlinePoll.pollChat();
      const offlineRecoverySnapshot = offlineRecovery;

      const offlineProbe = makePlugin();
      let offlineProbeMaxResults = '';
      window.fetch = async input => {
        const requestUrl = typeof input === 'string' ? input : input.url;
        offlineProbeMaxResults = new URL(requestUrl).searchParams.get('maxResults') || '';
        return new Response(JSON.stringify({
          offlineAt
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      };
      const offlineChatIsActive = await offlineProbe.isLiveChatIdActive('fixture-offline-chat');
      window.fetch = originalFetch;

      const waitingOnOldChat = makePlugin();
      waitingOnOldChat.state = 'connecting';
      waitingOnOldChat.unavailableLiveChatId = 'fixture-old-chat';
      waitingOnOldChat.resolveLiveChatId = async () => ({ id: 'fixture-old-chat', source: 'auto' });
      waitingOnOldChat.isLiveChatIdActive = async () => false;
      let oldChatWaitCount = 0;
      let oldChatListenerStarts = 0;
      waitingOnOldChat.waitForBroadcast = () => {
        oldChatWaitCount += 1;
        waitingOnOldChat.state = 'waiting';
      };
      waitingOnOldChat.startListening = () => { oldChatListenerStarts += 1; };
      waitingOnOldChat.startSubscriberWatcher = () => {};
      waitingOnOldChat.prepareEmotesForChannel = async () => {};
      await waitingOnOldChat.setupLiveChat();
      const oldChatStillOfflineWaits = {
        state: waitingOnOldChat.state,
        waitCount: oldChatWaitCount,
        listenerStarts: oldChatListenerStarts,
        blockedChatIdRetained: waitingOnOldChat.unavailableLiveChatId
      };

      const resumedSameChat = makePlugin();
      resumedSameChat.state = 'connecting';
      resumedSameChat.unavailableLiveChatId = 'fixture-old-chat';
      resumedSameChat.resolveLiveChatId = async () => ({ id: 'fixture-old-chat', source: 'auto' });
      resumedSameChat.isLiveChatIdActive = async () => true;
      let sameChatListenerStarts = 0;
      resumedSameChat.startListening = () => { sameChatListenerStarts += 1; };
      resumedSameChat.startSubscriberWatcher = () => {};
      resumedSameChat.prepareEmotesForChannel = async () => {};
      await resumedSameChat.setupLiveChat();
      const sameChatResumeStarts = {
        state: resumedSameChat.state,
        listenerStarts: sameChatListenerStarts,
        blockedChatIdCleared: resumedSameChat.unavailableLiveChatId === ''
      };

      const newBroadcastChat = makePlugin();
      newBroadcastChat.state = 'connecting';
      newBroadcastChat.unavailableLiveChatId = 'fixture-old-chat';
      newBroadcastChat.resolveLiveChatId = async () => ({ id: 'fixture-new-chat', source: 'auto' });
      newBroadcastChat.isLiveChatIdActive = async () => {
        throw new Error('A different broadcast chat ID must not be checked as the unavailable old ID.');
      };
      let newBroadcastListenerStarts = 0;
      newBroadcastChat.startListening = () => { newBroadcastListenerStarts += 1; };
      newBroadcastChat.startSubscriberWatcher = () => {};
      newBroadcastChat.prepareEmotesForChannel = async () => {};
      await newBroadcastChat.setupLiveChat();
      const newBroadcastStarts = {
        state: newBroadcastChat.state,
        liveChatId: newBroadcastChat.liveChatId,
        listenerStarts: newBroadcastListenerStarts,
        blockedChatIdCleared: newBroadcastChat.unavailableLiveChatId === ''
      };

      const storedChatPlugin = makePlugin();
      storedChatPlugin.state = 'connected';
      storedChatPlugin.liveChatId = 'fixture-stored-live-chat-id';
      storedChatPlugin.chatIdSource = 'auto';
      storedChatPlugin.isLiveChatIdActive = async () => true;
      const fetchBeforeStoredChat = window.fetch;
      window.fetch = async input => {
        const requestUrl = typeof input === 'string' ? input : input.url;
        if (!requestUrl.startsWith('https://www.googleapis.com/youtube/v3/liveBroadcasts?')) {
          throw new Error(`Unexpected fixture request: ${requestUrl}`);
        }
        return new Response(JSON.stringify({ items: [{
          id: 'dQw4w9WgXcQ',
          snippet: {
            title: 'Stored Chat Fixture',
            liveChatId: 'fixture-stored-live-chat-id',
            channelId: 'UC-stored-chat-fixture',
            channelTitle: 'Stored Chat Channel',
            thumbnails: { default: { url: 'https://example.test/channel.png' } }
          },
          status: { lifeCycleStatus: 'live' }
        }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      };
      const storedChatResolution = await storedChatPlugin.resolveLiveChatId();
      const storedChatEmoteContext = storedChatPlugin.buildEmoteContext();
      window.fetch = fetchBeforeStoredChat;

      // The settings control mirrors the auto-discovered ID. It must not turn
      // that value into a user-pinned ID and bypass stale-chat validation.
      const mirroredAutoChat = makePlugin();
      mirroredAutoChat.state = 'connecting';
      mirroredAutoChat.liveChatId = 'fixture-stale-auto-chat';
      mirroredAutoChat.chatIdSource = 'auto';
      mirroredAutoChat.chatIdInput = { value: 'fixture-stale-auto-chat' };
      let mirroredAutoValidationCalls = 0;
      let mirroredAutoListenerStarts = 0;
      let mirroredAutoWaitCount = 0;
      mirroredAutoChat.isLiveChatIdActive = async chatId => {
        if (chatId !== 'fixture-stale-auto-chat') {
          throw new Error(`Unexpected stale auto chat ID: ${chatId}`);
        }
        mirroredAutoValidationCalls += 1;
        return false;
      };
      mirroredAutoChat.waitForBroadcast = () => {
        mirroredAutoWaitCount += 1;
        mirroredAutoChat.state = 'waiting';
      };
      mirroredAutoChat.startListening = () => { mirroredAutoListenerStarts += 1; };
      mirroredAutoChat.startSubscriberWatcher = () => {};
      mirroredAutoChat.prepareEmotesForChannel = async () => {};
      const fetchBeforeMirroredAuto = window.fetch;
      window.fetch = async input => {
        const requestUrl = typeof input === 'string' ? input : input.url;
        if (!requestUrl.startsWith('https://www.googleapis.com/youtube/v3/liveBroadcasts?')) {
          throw new Error(`Unexpected mirrored-auto fixture request: ${requestUrl}`);
        }
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      };
      await mirroredAutoChat.setupLiveChat();
      const mirroredAutoStaleResult = {
        state: mirroredAutoChat.state,
        validationCalls: mirroredAutoValidationCalls,
        waitCount: mirroredAutoWaitCount,
        listenerStarts: mirroredAutoListenerStarts,
        clearedLiveChatId: mirroredAutoChat.liveChatId === '',
        clearedInputValue: mirroredAutoChat.chatIdInput.value === ''
      };
      window.fetch = fetchBeforeMirroredAuto;

      const rateLimitIsTransient = poll.isTransientApiError(
        poll.createApiError({
          error: { message: 'Too many requests.', errors: [{ reason: 'rateLimitExceeded' }] }
        }, 403, 'liveChat.messages')
      );
      const quotaIsNotTransient = poll.isTransientApiError(
        poll.createApiError({
          error: { message: 'Quota exceeded.', errors: [{ reason: 'quotaExceeded' }] }
        }, 403, 'liveChat.messages')
      );
      const streamingEndedReasonRecognized = poll.isLiveChatInactiveError({
        status: 403,
        code: 'liveChatEnded',
        detail: { error: { errors: [{ reason: 'liveChatEnded' }] } }
      });
      const streamingDisabledReasonRecognized = poll.isLiveChatInactiveError({
        status: 403,
        code: 'forbidden',
        detail: { error: { errors: [{ reason: 'liveChatDisabled' }] } }
      });
      const genericForbiddenNotAssumedEnded = poll.isLiveChatInactiveError({
        status: 403,
        code: 'forbidden',
        detail: { error: { errors: [{ reason: 'forbidden' }] } }
      });

      localStorage.removeItem('ssn-lite::youtube.subscriberCache');
      const subscribers = makePlugin();
      subscribers.state = 'connected';
      const publishedSubscribers = [];
      subscribers.publish = message => publishedSubscribers.push(message);
      const existingSubscribers = [
        {
          id: 'subscription-existing-1',
          snippet: { publishedAt: '2026-12-10T10:00:00.000Z', title: 'Existing One' },
          subscriberSnippet: { channelId: 'UC-existing-1', title: 'Existing One' }
        },
        {
          id: 'subscription-existing-2',
          snippet: { publishedAt: '2026-12-11T11:00:00.000Z', title: 'Existing Two' },
          subscriberSnippet: { channelId: 'UC-existing-2', title: 'Existing Two' }
        }
      ];
      window.fetch = async () => new Response(JSON.stringify({ items: existingSubscribers }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
      await subscribers.pollRecentSubscribers();
      const subscriberBaseline = {
        initialized: subscribers.subscriberBaselineInitialized,
        cachedCount: subscribers.seenSubscriberKeys.size,
        publishedCount: publishedSubscribers.length
      };

      const newSubscriber = {
        id: 'subscription-new-3',
        snippet: { publishedAt: '2026-12-14T16:00:00.000Z', title: 'New One' },
        subscriberSnippet: { channelId: 'UC-new-3', title: 'New One' }
      };
      window.fetch = async () => new Response(JSON.stringify({ items: [...existingSubscribers, newSubscriber] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
      await subscribers.pollRecentSubscribers();
      const subscriberIncrement = {
        publishedNames: publishedSubscribers.map(message => message.chatname),
        baselineInitialized: subscribers.subscriberBaselineInitialized
      };

      let resolveStaleSubscriberFetch;
      window.fetch = () => new Promise(resolve => { resolveStaleSubscriberFetch = resolve; });
      const stalePollGeneration = subscribers.subscriberPollGeneration;
      const stalePoll = subscribers.pollRecentSubscribers(stalePollGeneration);
      await Promise.resolve();
      if (typeof resolveStaleSubscriberFetch !== 'function') {
        await new Promise(resolve => window.setTimeout(resolve, 0));
      }
      const staleSubscriberFetchReached = typeof resolveStaleSubscriberFetch === 'function';
      subscribers.stopSubscriberWatcher();
      if (staleSubscriberFetchReached) {
        resolveStaleSubscriberFetch(new Response(JSON.stringify({ items: [{
          id: 'subscription-too-late',
          snippet: { publishedAt: '2026-12-14T16:01:00.000Z', title: 'Too Late' },
          subscriberSnippet: { channelId: 'UC-too-late', title: 'Too Late' }
        }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        }));
      }
      await stalePoll;
      const staleSubscriberResult = {
        fetchReached: staleSubscriberFetchReached,
        publishedNames: publishedSubscribers.map(message => message.chatname),
        generationInvalidated: stalePollGeneration !== subscribers.subscriberPollGeneration
      };
      window.fetch = originalFetch;

      return {
        discoveryStateAfterFirstFailure,
        discoveryStateAfterSecondFailure,
        discoveryFirstRetryDelay: discoveryDelays[0],
        discoverySecondRetryDelay: discoveryDelays[1],
        discoveryStateAfterRecovery: discovery.state,
        discoveryRetryAttemptAfterRecovery: discovery.broadcastDiscoveryRetryAttempt,
        pollSnapshot,
        offlineRecoverySnapshot,
        offlineChatIsActive,
        offlineProbeMaxResults,
        oldChatStillOfflineWaits,
        sameChatResumeStarts,
        newBroadcastStarts,
        rateLimitIsTransient,
        quotaIsNotTransient,
        streamingEndedReasonRecognized,
        streamingDisabledReasonRecognized,
        genericForbiddenNotAssumedEnded,
        storedChatResolution,
        storedChatEmoteContext,
        mirroredAutoStaleResult,
        subscriberBaseline,
        subscriberIncrement,
        staleSubscriberResult
      };
    });

    assert.equal(result.discoveryStateAfterFirstFailure, 'waiting',
      'A transient broadcast-discovery failure must return YouTube to its waiting state');
    assert.equal(result.discoveryStateAfterSecondFailure, 'waiting');
    assert.ok(result.discoveryFirstRetryDelay >= 5000 && result.discoveryFirstRetryDelay < 5500,
      'The first discovery retry must respect the 5-second floor with bounded jitter');
    assert.ok(result.discoverySecondRetryDelay >= 10000 && result.discoverySecondRetryDelay < 11000,
      'Repeated discovery failures must back off exponentially');
    assert.equal(result.discoveryStateAfterRecovery, 'waiting',
      'A successful discovery response with no live chat must remain in the normal waiting state');
    assert.equal(result.discoveryRetryAttemptAfterRecovery, 0,
      'A successful discovery response must reset the retry count');

    assert.equal(result.pollSnapshot.stateAfterFailure, 'connected',
      'A transient live-chat poll failure must not disconnect the YouTube plugin');
    assert.equal(result.pollSnapshot.retryAttemptAfterFailure, 1);
    assert.ok(result.pollSnapshot.retryDelay >= 8000 && result.pollSnapshot.retryDelay < 8500,
      'A transient poll failure must retry with bounded delay and respect the larger Retry-After value');
    assert.equal(result.pollSnapshot.retryLogCount, 1,
      'A transient poll failure must create one concise diagnostic, not an Error state');
    assert.match(result.pollSnapshot.retryMessage, /HTTP 503/,
      'The Capture warning must expose the actual HTTP status');
    assert.match(result.pollSnapshot.retryMessage, /backendError/,
      'The Capture warning must expose the Google API error reason');
    assert.equal(result.pollSnapshot.stateAfterSuccess, 'connected');
    assert.equal(result.pollSnapshot.retryAttemptAfterSuccess, 0);
    assert.equal(result.pollSnapshot.normalPollDelay, 8000,
      'Successful polling must continue to honor YouTube pollingIntervalMillis unchanged');
    assert.equal(result.pollSnapshot.reportedErrors, 0);
    assert.deepEqual(result.offlineRecoverySnapshot, {
      reason: 'liveStreamOffline',
      offlineAt: '2026-12-14T20:00:00.000Z'
    }, 'A successful messages.list response with offlineAt must start live-chat recovery');
    assert.equal(result.offlineChatIsActive, false,
      'A successful messages.list response is not active while offlineAt is present');
    assert.equal(result.offlineProbeMaxResults, '200',
      'The live-chat status probe must use the documented maxResults minimum');
    assert.deepEqual(result.oldChatStillOfflineWaits, {
      state: 'waiting',
      waitCount: 1,
      listenerStarts: 0,
      blockedChatIdRetained: 'fixture-old-chat'
    }, 'Recovery must not immediately reconnect to the same still-offline chat ID');
    assert.deepEqual(result.sameChatResumeStarts, {
      state: 'connected',
      listenerStarts: 1,
      blockedChatIdCleared: true
    }, 'The original chat ID must reconnect once the same broadcast resumes');
    assert.deepEqual(result.newBroadcastStarts, {
      state: 'connected',
      liveChatId: 'fixture-new-chat',
      listenerStarts: 1,
      blockedChatIdCleared: true
    }, 'A different chat ID from a restarted broadcast must be accepted immediately');

    assert.equal(result.rateLimitIsTransient, true,
      'YouTube rateLimitExceeded errors must be retried');
    assert.equal(result.quotaIsNotTransient, false,
      'Daily quota exhaustion must not enter the transient retry loop');
    assert.equal(result.streamingEndedReasonRecognized, true,
      'The Streaming API liveChatEnded reason must be recognized from error.code/detail');
    assert.equal(result.streamingDisabledReasonRecognized, true,
      'The Streaming API liveChatDisabled reason must enter broadcast recovery');
    assert.equal(result.genericForbiddenNotAssumedEnded, false,
      'A generic Streaming API forbidden reason must be probed before classifying the chat as ended');
    assert.deepEqual(result.storedChatResolution, {
      id: 'fixture-stored-live-chat-id',
      source: 'auto'
    }, 'A persisted live-chat ID must continue connecting directly');
    assert.equal(result.storedChatEmoteContext.videoId, 'dQw4w9WgXcQ',
      'A reconnect from a persisted live-chat ID must recover the broadcast video ID for dynamic emote discovery');
    assert.equal(result.storedChatEmoteContext.channelId, 'UC-stored-chat-fixture');
    assert.deepEqual(result.mirroredAutoStaleResult, {
      state: 'waiting',
      validationCalls: 1,
      waitCount: 1,
      listenerStarts: 0,
      clearedLiveChatId: true,
      clearedInputValue: true
    }, 'A settings field mirroring an automatic stale chat ID must be validated, cleared, and return to broadcast waiting');
    assert.deepEqual(result.subscriberBaseline, {
      initialized: true,
      cachedCount: 2,
      publishedCount: 0
    }, 'The first recent-subscriber response must seed a baseline without replaying existing followers');
    assert.deepEqual(result.subscriberIncrement, {
      publishedNames: ['New One'],
      baselineInitialized: true
    }, 'Only subscribers absent from the baseline may produce follower events');
    assert.deepEqual(result.staleSubscriberResult, {
      fetchReached: true,
      publishedNames: ['New One'],
      generationInvalidated: true
    }, 'A subscriber response completed after disconnect must not publish a follower event');
    assert.deepEqual(pageErrors, [], 'YouTube retry fixture must not raise browser runtime errors');

    console.log('Lite YouTube: transient retries, subscriber baseline, stale poll cancellation and normal poll cadence pass');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

import { YoutubePlugin } from './youtubePlugin.js';
import {
  createYouTubeLiveChat,
  YOUTUBE_LIVE_CHAT_EVENTS,
  YOUTUBE_LIVE_CHAT_STATUS
} from '../../providers/youtube/liveChat.js';

function createLogger(plugin) {
  if (!plugin?.debug) {
    return null;
  }
  return {
    debug: (...args) => plugin.debugLog('[stream-core]', ...args),
    log: (...args) => plugin.debugLog('[stream-core]', ...args)
  };
}

export class YoutubeStreamingPlugin extends YoutubePlugin {
  constructor(options) {
    super({
      ...options,
      description: 'Connect directly to YouTube live chat using the Streaming API for lower latency updates.'
    });

    this.streamClient = null;
    this.streamClientDisposers = [];
    this.streamDeliveryGeneration = 0;
  }

  stopListening() {
    this.streamDeliveryGeneration = (this.streamDeliveryGeneration || 0) + 1;
    super.stopListening();
    if (this.streamClient) {
      this.streamClient.stop({ suppressStatus: true });
    }
  }

  startListening() {
    if (this.state !== 'connected') {
      return;
    }

    if (!this.isTokenValid()) {
      this.log('YouTube token expired; streaming cannot start.');
      return;
    }

    if (!this.liveChatId) {
      this.log('Live chat ID missing; streaming cannot start.');
      return;
    }

    this.streamDeliveryGeneration = (this.streamDeliveryGeneration || 0) + 1;
    const client = this.ensureStreamClient();
    client.stop({ suppressStatus: true });
    client
      .start({
        chatId: this.liveChatId
      })
      .catch((error) => {
        if (this.state !== 'connected') {
          return;
        }
        this.reportError(error);
      });
  }

  ensureStreamClient() {
    if (this.streamClient) {
      return this.streamClient;
    }

    const client = createYouTubeLiveChat({
      mode: 'stream',
      logger: createLogger(this),
      tokenProvider: async ({
        forceRefresh = false,
        refreshCredentials = false,
        isCurrent: isCoreCurrent = null
      } = {}) => {
        const streamGeneration = this.streamDeliveryGeneration;
        const isCurrent = () =>
          streamGeneration === this.streamDeliveryGeneration &&
          this.state === 'connected' &&
          this.streamClient === client &&
          (typeof isCoreCurrent !== 'function' || isCoreCurrent());
        const tokenReady = await this.ensureLocalAccessToken({
          isCurrent,
          forceRefresh,
          refreshFromServer: refreshCredentials
        });
        if (!tokenReady || !isCurrent()) return null;
        return this.token;
      },
      chatIdResolver: async () => this.liveChatId,
      fetchImplementation: (...args) => fetch(...args),
      abortControllerFactory: () => new AbortController()
    });

    const disposers = [];

    disposers.push(
      client.on(YOUTUBE_LIVE_CHAT_EVENTS.STATUS, ({ status, meta }) => {
        if (
          status === YOUTUBE_LIVE_CHAT_STATUS.RUNNING ||
          status === YOUTUBE_LIVE_CHAT_STATUS.ERROR ||
          status === YOUTUBE_LIVE_CHAT_STATUS.IDLE
        ) {
          // A new stream attempt invalidates any message still being decorated
          // from the previous request. Stop/retry transitions do the same.
          this.streamDeliveryGeneration = (this.streamDeliveryGeneration || 0) + 1;
        }
        if (status === YOUTUBE_LIVE_CHAT_STATUS.RUNNING) {
          this.debugLog('YouTube streaming connected.', meta);
        }
        if (status === YOUTUBE_LIVE_CHAT_STATUS.ERROR && meta?.error) {
          this.debugLog('YouTube streaming reported an error state.', {
            message: meta.error?.message,
            code: meta.error?.code
          });
        }
        if (status === YOUTUBE_LIVE_CHAT_STATUS.IDLE) {
          this.debugLog('YouTube streaming idle.', meta);
        }
      })
    );

    disposers.push(
      client.on(YOUTUBE_LIVE_CHAT_EVENTS.ERROR, (error) => {
        if (this.state !== 'connected') {
          return;
        }
        const reason = error.detail?.error?.errors?.[0]?.reason;
        const terminalAuthFailure = error.code === 'TOKEN_REFRESH_FAILED' ||
          error.code === 'TOKEN_PROVIDER_ERROR' || error.code === 'LOCAL_AUTH_ERROR';
        if (!terminalAuthFailure && (
            error.code === 'TOKEN_EXPIRED' || !error.status || error.status === 408 ||
            error.status === 429 || error.status >= 500 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded')) {
          this.debugLog('YouTube streaming interrupted; retrying through the local token provider.', {
            status: error.status,
            code: error.code
          });
          return;
        }
        this.stopListening();
        this.stopSubscriberWatcher();
        this.reportError(error);
      })
    );

    disposers.push(
      client.on(YOUTUBE_LIVE_CHAT_EVENTS.CHAT, async (chat) => {
        if (this.state !== 'connected' || !chat?.raw) {
          return;
        }
        const deliveryGeneration = this.streamDeliveryGeneration;
        const isCurrent = () =>
          deliveryGeneration === this.streamDeliveryGeneration &&
          this.state === 'connected' &&
          this.streamClient === client;
        try {
          await this.transformAndPublish(chat.raw, {
            transport: 'youtube_streaming_api',
            isCurrent
          });
          if (!isCurrent()) return;
          const streamState = client.getState();
          this.nextPageToken = streamState?.pageToken || null;
        } catch (error) {
          this.debugLog('Failed to process YouTube streaming chat item', {
            error: error?.message || error,
            itemId: chat?.raw?.id
          });
        }
      })
    );

    this.streamClient = client;
    this.streamClientDisposers = disposers;
    return this.streamClient;
  }

  clearStreamClient() {
    if (!this.streamClient) {
      return;
    }
    try {
      this.streamClient.stop({ suppressStatus: true });
    } catch (error) {
      this.debugLog('Failed to stop stream client during cleanup', error);
    }
    for (const dispose of this.streamClientDisposers) {
      try {
        dispose();
      } catch (error) {
        this.debugLog('Failed to dispose stream client listener', error);
      }
    }
    this.streamClientDisposers = [];
    this.streamClient = null;
  }
}

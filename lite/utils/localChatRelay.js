const MAX_RELAY_BYTES = 128 * 1024;

function isLocalRelayOrigin() {
  if (typeof window === 'undefined' || window.location.protocol !== 'http:') return false;
  return window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
}

export class LocalChatRelay {
  constructor({ onMessage = null, onStatus = null } = {}) {
    this.onMessage = typeof onMessage === 'function' ? onMessage : () => {};
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this.sessionId = '';
    this.mode = 'off';
    this.source = null;
    this.enabled = isLocalRelayOrigin();
    this.closed = false;
    this.publishQueue = Promise.resolve();
    this.lastPublishedAt = 0;
  }

  setSessionId(sessionId, { mode = 'off' } = {}) {
    const nextSession = String(sessionId || '').trim();
    const nextMode = mode === 'receive' || mode === 'publish' || mode === 'duplex' ? mode : 'off';
    if (nextSession === this.sessionId && nextMode === this.mode && (!['receive', 'duplex'].includes(nextMode) || this.source)) return;

    this.closeSource();
    this.sessionId = nextSession;
    this.mode = nextMode;
    this.closed = false;
    if (!this.enabled || !nextSession || !['receive', 'duplex'].includes(nextMode)) return;
    if (typeof EventSource !== 'function') {
      this.onStatus({ state: 'unavailable', label: 'Local relay unavailable' });
      return;
    }

    const endpoint = new URL('/api/chat-relay/events', window.location.href);
    endpoint.searchParams.set('session', nextSession);
    const source = new EventSource(endpoint.toString());
    this.source = source;
    source.onopen = () => {
      if (this.source === source) this.onStatus({ state: 'connected', label: 'Local relay connected' });
    };
    source.onmessage = event => {
      if (this.source !== source) return;
      try {
        const message = JSON.parse(event.data);
        if (message && typeof message === 'object' && !Array.isArray(message)) this.onMessage(message);
      } catch (error) {
        console.warn('[SoR CHAT] Ignoring malformed local relay message.', error);
      }
    };
    source.onerror = () => {
      if (this.source !== source) return;
      this.onStatus({
        state: source.readyState === EventSource.CLOSED ? 'disconnected' : 'reconnecting',
        label: source.readyState === EventSource.CLOSED ? 'Local relay disconnected' : 'Reconnecting to local relay'
      });
    };
  }

  publish(message) {
    if (!this.enabled || !['publish', 'duplex'].includes(this.mode) || !this.sessionId || !message ||
        typeof message !== 'object' || Array.isArray(message) || this.closed) return Promise.resolve(false);

    const publishedAt = Math.max(Date.now(), this.lastPublishedAt + 1);
    this.lastPublishedAt = publishedAt;
    let body;
    try {
      body = JSON.stringify({ message, publishedAt });
    } catch (error) {
      console.warn('[SoR Capture] Could not serialize a chat relay message.', error);
      return Promise.resolve(false);
    }
    if (new Blob([body]).size > MAX_RELAY_BYTES) {
      console.warn('[SoR Capture] Chat relay message exceeded the local size limit.');
      return Promise.resolve(false);
    }

    const endpoint = new URL('/api/chat-relay/publish', window.location.href);
    endpoint.searchParams.set('session', this.sessionId);
    const publishTask = this.publishQueue.then(async () => {
      try {
        const response = await fetch(endpoint.toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body
        });
        if (!response.ok) throw new Error(`Local chat relay returned HTTP ${response.status}.`);
        return true;
      } catch (error) {
        console.warn('[SoR Capture] Local chat relay publish failed.', error);
        return false;
      }
    });
    this.publishQueue = publishTask.then(() => undefined, () => undefined);
    return publishTask;
  }

  closeSource() {
    if (this.source) {
      this.source.close();
      this.source = null;
    }
  }

  close() {
    this.closed = true;
    this.closeSource();
    this.mode = 'off';
  }
}

const PROVIDER_IDS = new Set(['youtube', 'twitch']);
const PROVIDER_STATES = new Set([
  'idle',
  'connecting',
  'waiting',
  'connected',
  'error',
  'disabled'
]);

export function createProviderRuntimeStatusPayload({
  senderId,
  platform,
  state,
  meta = null,
  timestamp = Date.now()
} = {}) {
  if (
    typeof senderId !== 'string' || !senderId ||
    !PROVIDER_IDS.has(platform) ||
    !PROVIDER_STATES.has(state)
  ) {
    return null;
  }

  const payload = {
    type: 'sor-control',
    action: 'provider-state',
    senderId,
    platform,
    state,
    timestamp: Number.isFinite(Number(timestamp)) ? Number(timestamp) : Date.now()
  };

  if (typeof meta?.message === 'string' && meta.message.trim()) {
    payload.meta = { message: meta.message.slice(0, 1000) };
  }

  return payload;
}

export function applyProviderRuntimeStatus(
  plugin,
  payload,
  {
    expectedSenderId = '',
    isOwner = false,
    isActivityPopoutView = false
  } = {}
) {
  if (
    isOwner ||
    isActivityPopoutView ||
    !plugin ||
    typeof plugin.setState !== 'function' ||
    !payload ||
    payload.type !== 'sor-control' ||
    payload.action !== 'provider-state' ||
    payload.senderId !== expectedSenderId ||
    !PROVIDER_IDS.has(payload.platform) ||
    !PROVIDER_STATES.has(payload.state)
  ) {
    return false;
  }

  const meta = typeof payload.meta?.message === 'string'
    ? { message: payload.meta.message.slice(0, 1000) }
    : null;
  const currentMessage = typeof plugin.stateMeta?.message === 'string'
    ? plugin.stateMeta.message
    : null;
  const nextMessage = meta?.message || null;

  // Snapshots may be requested repeatedly while a second dock reconnects.
  // Avoid duplicate status callbacks/activity rows for an unchanged state.
  if (plugin.state !== payload.state || currentMessage !== nextMessage) {
    plugin.setState(payload.state, meta);
  }
  return true;
}

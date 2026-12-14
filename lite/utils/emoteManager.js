import { YOUTUBE_LIVE_CHAT_EMOTES } from './youtubeLiveChatEmotes.js';

const CHANNEL_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const GLOBAL_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const YOUTUBE_NATIVE_CACHE_TTL_MS = 15 * 60 * 1000; // refreshed per active broadcast
const YOUTUBE_NATIVE_FAILURE_RETRY_MS = 90 * 1000;
const TOKEN_REGEX = /(?<=^|\s)(\S+?)(?=$|\s)/g;

function escapeAttribute(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function mergeWithPriority(target, source, options = {}) {
  const { override = false } = options;
  const base = target || {};
  if (!source) {
    return base;
  }
  Object.keys(source).forEach((key) => {
    if (override || !Object.prototype.hasOwnProperty.call(base, key)) {
      base[key] = source[key];
    }
  });
  return base;
}

function combineProviderMaps(globalMap, channelMap) {
  if (!globalMap && !channelMap) {
    return null;
  }
  return Object.assign({}, globalMap || {}, channelMap || {});
}

function pickFfzUrl(emote) {
  if (!emote || !emote.urls) {
    return null;
  }
  const entries = Object.entries(emote.urls);
  if (!entries.length) {
    return null;
  }
  const preferred = entries
    .map(([scale, url]) => ({ scale: Number(scale) || 0, url }))
    .sort((a, b) => b.scale - a.scale)[0];
  if (!preferred || !preferred.url) {
    return null;
  }
  return preferred.url.startsWith('http') ? preferred.url : `https:${preferred.url}`;
}

function flattenBttv(data) {
  if (!data || typeof data !== 'object') {
    return null;
  }
  const map = {};
  const apply = (list) => {
    if (!Array.isArray(list)) {
      return;
    }
    list.forEach((emote) => {
      if (!emote || !emote.id || !emote.code) {
        return;
      }
      map[emote.code] = `https://cdn.betterttv.net/emote/${emote.id}/2x`;
    });
  };
  apply(data.sharedEmotes);
  apply(data.channelEmotes);
  return Object.keys(map).length ? map : null;
}

function flattenSeven(data) {
  const set = data && data.emote_set && Array.isArray(data.emote_set.emotes) ? data.emote_set.emotes : null;
  if (!set) {
    return null;
  }
  const map = {};
  set.forEach((emote) => {
    if (!emote || !emote.id || !emote.name) {
      return;
    }
    const url = `https://cdn.7tv.app/emote/${emote.id}/2x.webp`;
    const flags = (emote.data && emote.data.flags) || emote.flags || 0;
    if (flags) {
      map[emote.name] = { url, zw: true };
    } else {
      map[emote.name] = url;
    }
  });
  return Object.keys(map).length ? map : null;
}

function flattenFfz(data) {
  const sets = data && data.sets ? Object.values(data.sets) : null;
  if (!sets || !sets.length) {
    return null;
  }
  const map = {};
  sets.forEach((set) => {
    if (!set || !Array.isArray(set.emoticons)) {
      return;
    }
    set.emoticons.forEach((emote) => {
      if (!emote || !emote.name) {
        return;
      }
      const url = pickFfzUrl(emote);
      if (url) {
        map[emote.name] = url;
      }
    });
  });
  return Object.keys(map).length ? map : null;
}

function replaceEmotesWithImages(message, emoteMap) {
  if (!emoteMap || typeof message !== 'string') {
    return message;
  }
  // Callers pass rendered chat HTML, including native emotes and reply markup.
  // Work on text nodes so replacements cannot corrupt tags or attributes.
  const template = document.createElement('template');
  template.innerHTML = message;
  const walker = document.createTreeWalker(template.content, 4); // SHOW_TEXT
  const nodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement || !node.parentElement.closest('script, style, textarea')) {
      nodes.push(node);
    }
  }
  let changed = false;
  nodes.forEach((node) => {
    let replaced = false;
    const rendered = node.textContent.replace(TOKEN_REGEX, (match, token) => {
      const entry = emoteMap[token];
      if (!entry) {
        return escapeAttribute(match);
      }
      const alt = escapeAttribute(match);
      if (typeof entry === 'string') {
        replaced = true;
        return `<img src="${escapeAttribute(entry)}" alt="${alt}" class="third-party-emote zero-width-friendly" loading="lazy" decoding="async">`;
      }
      if (entry && entry.url) {
        replaced = true;
        if (entry.zw) {
          return `<span class="zero-width-span"><img src="${escapeAttribute(entry.url)}" alt="${alt}" class="zero-width-emote" loading="lazy" decoding="async"></span>`;
        }
        return `<img src="${escapeAttribute(entry.url)}" alt="${alt}" class="third-party-emote zero-width-friendly" loading="lazy" decoding="async">`;
      }
      return escapeAttribute(match);
    });
    if (replaced) {
      const replacement = document.createElement('template');
      replacement.innerHTML = rendered;
      node.parentNode.replaceChild(replacement.content, node);
      changed = true;
    }
  });
  return changed ? template.innerHTML : message;
}

function replaceYouTubeShortcodesWithImages(message, emoteMap = YOUTUBE_LIVE_CHAT_EMOTES) {
  if (typeof message !== 'string' || !message) return message;

  const template = document.createElement('template');
  template.innerHTML = message;
  const walker = document.createTreeWalker(template.content, 4); // SHOW_TEXT
  const nodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement || !node.parentElement.closest('script, style, textarea')) {
      nodes.push(node);
    }
  }

  let changed = false;
  nodes.forEach(node => {
    const text = node.nodeValue || '';
    const pattern = /:[^:\s]+:/gu;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    let nodeChanged = false;
    let match;

    while ((match = pattern.exec(text))) {
      const imageUrl = emoteMap?.[match[0].toLowerCase()];
      if (!imageUrl) continue;

      if (match.index > cursor) {
        fragment.appendChild(document.createTextNode(text.slice(cursor, match.index)));
      }
      const image = document.createElement('img');
      image.className = 'youtube-native-emote';
      image.src = imageUrl;
      image.alt = match[0];
      image.title = match[0];
      image.loading = 'lazy';
      image.decoding = 'async';
      fragment.appendChild(image);
      cursor = pattern.lastIndex;
      changed = true;
      nodeChanged = true;
    }

    if (nodeChanged && cursor > 0) {
      if (cursor < text.length) fragment.appendChild(document.createTextNode(text.slice(cursor)));
      node.replaceWith(fragment);
    }
  });

  return changed ? template.innerHTML : message;
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export class EmoteManager {
  constructor() {
    this.channelCache = new Map();
    this.channelPromises = new Map();
    this.globalCache = new Map();
    this.globalPromises = new Map();
    this.youtubeNativeCache = new Map();
    this.youtubeNativePromises = new Map();
    this.youtubeNativeFailures = new Map();
  }

  buildChannelKey(context = {}) {
    const platform = (context.platform || 'unknown').toLowerCase();
    const userId = context.userId ? String(context.userId).toLowerCase() : '';
    const channelId = context.channelId ? String(context.channelId).toLowerCase() : '';
    const channelName = context.channelName ? String(context.channelName).toLowerCase() : '';
    const identifier = userId || channelId || channelName || 'global';
    return `${platform}:${identifier}`;
  }

  async prepareChannel(context = {}) {
    const tasks = [
      this.ensureChannelMap(context).catch(err => {
        console.warn('Emote warmup failed', err);
        return null;
      })
    ];
    if (String(context.platform || '').toLowerCase() === 'youtube' && context.videoId) {
      tasks.push(this.ensureYouTubeNativeEmotes(context.videoId).catch(err => {
        console.warn('YouTube native emote metadata is unavailable; using the bundled fallback map.', err);
        return null;
      }));
    }
    await Promise.all(tasks);
  }

  async render(text, context = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      return text;
    }

    const platform = String(context.platform || 'unknown').toLowerCase();
    let rendered = text;
    try {
      const entry = await this.ensureChannelMap(context);
      const map = entry && entry.map;
      if (map && Object.keys(map).length) {
        rendered = replaceEmotesWithImages(rendered, map);
      }
    } catch (err) {
      console.warn('Emote render failed', err);
    }

    if (platform === 'youtube') {
      let dynamicEmotes = null;
      if (context.videoId) {
        try {
          dynamicEmotes = await this.ensureYouTubeNativeEmotes(context.videoId);
        } catch (err) {
          console.warn('YouTube native emote refresh failed; using the bundled fallback map.', err);
        }
      }
      // A successful live-chat picker response is authoritative for this
      // broadcast, so removed shortcuts are no longer treated as current.
      // Keep the bundled lookup only when native metadata is unavailable.
      const youtubeEmotes = dynamicEmotes
        ? {
            ...dynamicEmotes,
            // These built-in chat shortcuts are not consistently listed in
            // YouTube's current picker metadata. Keep their verified native
            // image IDs authoritative even if picker metadata contains stale URLs.
            ':face-red-droopy-eyes:': YOUTUBE_LIVE_CHAT_EMOTES[':face-red-droopy-eyes:'],
            ':elbowbump:': YOUTUBE_LIVE_CHAT_EMOTES[':elbowbump:']
          }
        : YOUTUBE_LIVE_CHAT_EMOTES;
      rendered = replaceYouTubeShortcodesWithImages(rendered, youtubeEmotes);
    }
    return rendered;
  }

  async ensureYouTubeNativeEmotes(videoId) {
    const key = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(key)) return null;

    const now = Date.now();
    const cached = this.youtubeNativeCache.get(key);
    if (cached && now - cached.timestamp < YOUTUBE_NATIVE_CACHE_TTL_MS) {
      return cached.map;
    }
    const failed = this.youtubeNativeFailures.get(key);
    if (failed && now - failed.timestamp < YOUTUBE_NATIVE_FAILURE_RETRY_MS) {
      return null;
    }
    if (failed) this.youtubeNativeFailures.delete(key);
    if (this.youtubeNativePromises.has(key)) {
      return this.youtubeNativePromises.get(key);
    }

    const promise = this.fetchYouTubeNativeEmotes(key)
      .then(map => {
        if (!map || typeof map !== 'object' || Array.isArray(map)) {
          throw new Error('YouTube emote metadata response was not a map.');
        }
        const validated = {};
        for (const [shortcut, imageUrl] of Object.entries(map)) {
          if (!/^:[^:\s]+:$/u.test(shortcut) || typeof imageUrl !== 'string') continue;
          try {
            const url = new URL(imageUrl);
            if (url.protocol !== 'https:' ||
                !(url.hostname === 'www.gstatic.com' || url.hostname.endsWith('.ggpht.com') || url.hostname.endsWith('.googleusercontent.com'))) {
              continue;
            }
            validated[shortcut.toLowerCase()] = url.toString();
          } catch (_) {}
        }
        if (!Object.keys(validated).length) {
          throw new Error('YouTube did not return any usable native emote shortcuts.');
        }
        this.youtubeNativeCache.set(key, { map: validated, timestamp: Date.now() });
        this.youtubeNativeFailures.delete(key);
        return validated;
      })
      .catch(error => {
        this.youtubeNativeFailures.set(key, {
          timestamp: Date.now(),
          message: error?.message || String(error)
        });
        throw error;
      })
      .finally(() => {
        this.youtubeNativePromises.delete(key);
      });

    this.youtubeNativePromises.set(key, promise);
    return promise;
  }

  async fetchYouTubeNativeEmotes(videoId) {
    const endpoint = new URL('/api/youtube/emotes', window.location.href);
    endpoint.searchParams.set('videoId', videoId);
    const response = await fetch(endpoint.toString(), {
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data?.error || `YouTube emote metadata returned HTTP ${response.status}.`);
    }
    return data?.emotes || {};
  }

  async ensureChannelMap(context = {}) {
    const key = this.buildChannelKey(context);
    const cached = this.channelCache.get(key);
    const now = Date.now();
    if (cached && now - cached.timestamp < CHANNEL_CACHE_TTL_MS) {
      return cached;
    }
    if (this.channelPromises.has(key)) {
      return this.channelPromises.get(key);
    }
    const fetchPromise = this.fetchChannelEmotes(context)
      .then((map) => {
        const entry = { map, timestamp: Date.now() };
        this.channelCache.set(key, entry);
        this.channelPromises.delete(key);
        return entry;
      })
      .catch((err) => {
        this.channelPromises.delete(key);
        throw err;
      });
    this.channelPromises.set(key, fetchPromise);
    return fetchPromise;
  }

  async fetchChannelEmotes(context = {}) {
    const platform = (context.platform || 'unknown').toLowerCase();
    const normalized = {
      platform,
      channelName: context.channelName ? String(context.channelName).toLowerCase() : '',
      channelId: context.channelId ? String(context.channelId) : '',
      userId: context.userId ? String(context.userId) : ''
    };

    const [globalBttv, globalSeven, globalFfz] = await Promise.all([
      this.getGlobalProvider('bttv'),
      this.getGlobalProvider('seventv'),
      this.getGlobalProvider('ffz')
    ]);

    const [bttvChannel, sevenChannel, ffzChannel] = await Promise.all([
      this.fetchBttvChannel(normalized).catch(() => null),
      this.fetchSevenChannel(normalized).catch(() => null),
      this.fetchFfzChannel(normalized).catch(() => null)
    ]);

    const combinedMaps = [];

    const combinedBttv = combineProviderMaps(globalBttv, bttvChannel);
    if (combinedBttv) {
      combinedMaps.push({ map: combinedBttv, override: true });
    }

    const combinedSeven = combineProviderMaps(globalSeven, sevenChannel);
    if (combinedSeven) {
      combinedMaps.push({ map: combinedSeven, override: false });
    }

    const combinedFfz = combineProviderMaps(globalFfz, ffzChannel);
    if (combinedFfz) {
      combinedMaps.push({ map: combinedFfz, override: false });
    }

    let aggregated = {};
    combinedMaps.forEach((entry, index) => {
      const shouldOverride = index === 0 ? true : entry.override;
      aggregated = mergeWithPriority(aggregated, entry.map, { override: shouldOverride });
    });

    return aggregated;
  }

  async getGlobalProvider(provider) {
    const cached = this.globalCache.get(provider);
    const now = Date.now();
    if (cached && now - cached.timestamp < GLOBAL_CACHE_TTL_MS) {
      return cached.map;
    }
    if (this.globalPromises.has(provider)) {
      return this.globalPromises.get(provider);
    }

    const promise = this.fetchGlobalProvider(provider)
      .then((map) => {
        this.globalCache.set(provider, { map, timestamp: Date.now() });
        this.globalPromises.delete(provider);
        return map;
      })
      .catch((err) => {
        this.globalPromises.delete(provider);
        console.warn(`Failed to fetch global ${provider} emotes`, err);
        return {};
      });

    this.globalPromises.set(provider, promise);
    return promise;
  }

  async fetchGlobalProvider(provider) {
    try {
      if (provider === 'bttv') {
        const data = await fetchJson('https://api.betterttv.net/3/cached/emotes/global');
        if (!Array.isArray(data)) {
          return {};
        }
        const map = {};
        data.forEach((emote) => {
          if (emote && emote.id && emote.code) {
            map[emote.code] = `https://cdn.betterttv.net/emote/${emote.id}/2x`;
          }
        });
        return map;
      }
      if (provider === 'seventv') {
        const data = await fetchJson('https://7tv.io/v3/emote-sets/global');
        if (!data || !Array.isArray(data.emotes)) {
          return {};
        }
        const map = {};
        data.emotes.forEach((emote) => {
          if (!emote || !emote.id || !emote.name) {
            return;
          }
          const url = `https://cdn.7tv.app/emote/${emote.id}/2x.webp`;
          if (emote.flags) {
            map[emote.name] = { url, zw: true };
          } else {
            map[emote.name] = url;
          }
        });
        return map;
      }
      if (provider === 'ffz') {
        const data = await fetchJson('https://api.frankerfacez.com/v1/set/global');
        return flattenFfz(data) || {};
      }
    } catch (err) {
      console.warn(`Global emote fetch failed for ${provider}`, err);
    }
    return {};
  }

  async fetchBttvChannel(context) {
    const { platform, userId, channelId } = context;
    let url = null;
    if (platform === 'twitch' && userId) {
      url = `https://api.betterttv.net/3/cached/users/twitch/${encodeURIComponent(userId)}`;
    } else if (platform === 'youtube' && channelId) {
      url = `https://api.betterttv.net/3/cached/users/youtube/${encodeURIComponent(channelId)}`;
    } else {
      return null;
    }
    try {
      const data = await fetchJson(url);
      return flattenBttv(data);
    } catch (err) {
      console.warn('BTTV channel fetch failed', err);
      return null;
    }
  }

  async fetchSevenChannel(context) {
    const { platform, userId, channelId } = context;
    let url = null;
    if (platform === 'twitch' && userId) {
      url = `https://7tv.io/v3/users/twitch/${encodeURIComponent(userId)}`;
    } else if (platform === 'youtube' && channelId) {
      url = `https://7tv.io/v3/users/youtube/${encodeURIComponent(channelId)}`;
    } else {
      return null;
    }
    try {
      const data = await fetchJson(url);
      return flattenSeven(data);
    } catch (err) {
      console.warn('7TV channel fetch failed', err);
      return null;
    }
  }

  async fetchFfzChannel(context) {
    const { platform, channelName, channelId } = context;
    let url = null;
    if (platform === 'twitch' && channelName) {
      url = `https://api.frankerfacez.com/v1/room/${encodeURIComponent(channelName)}`;
    } else if (platform === 'youtube' && channelId) {
      url = `https://api.frankerfacez.com/v1/room/yt/${encodeURIComponent(channelId)}`;
    } else {
      return null;
    }
    try {
      const data = await fetchJson(url);
      return flattenFfz(data);
    } catch (err) {
      console.warn('FFZ channel fetch failed', err);
      return null;
    }
  }
}

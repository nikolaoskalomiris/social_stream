'use strict';

function extractJsonObject(source, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === '{' || character === '[') {
      depth += 1;
    } else if (character === '}' || character === ']') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, index + 1));
        } catch (_) {
          return null;
        }
      }
    }
  }

  return null;
}

function extractYouTubeInitialData(html) {
  if (typeof html !== 'string' || !html) return null;

  let cursor = 0;
  while (cursor < html.length) {
    const marker = html.indexOf('ytInitialData', cursor);
    if (marker < 0) return null;
    cursor = marker + 'ytInitialData'.length;

    const assignment = html.indexOf('=', cursor);
    if (assignment < 0 || assignment - cursor > 160) continue;
    const objectStart = html.indexOf('{', assignment + 1);
    if (objectStart < 0 || objectStart - assignment > 80) continue;

    const parsed = extractJsonObject(html, objectStart);
    if (parsed && typeof parsed === 'object') return parsed;
  }

  return null;
}

function findLiveChatEmojis(value, visited = new WeakSet()) {
  if (!value || typeof value !== 'object' || visited.has(value)) return null;
  visited.add(value);

  if (value.liveChatRenderer && Array.isArray(value.liveChatRenderer.emojis)) {
    return value.liveChatRenderer.emojis;
  }
  if (Array.isArray(value.emojis) && value.emojis.some(item =>
    item && Array.isArray(item.shortcuts) && item.image?.thumbnails?.length
  )) {
    return value.emojis;
  }

  for (const child of Object.values(value)) {
    const found = findLiveChatEmojis(child, visited);
    if (found) return found;
  }
  return null;
}

function isYouTubeImageUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value);
    return url.protocol === 'https:' &&
      (url.hostname === 'www.gstatic.com' || url.hostname.endsWith('.ggpht.com') || url.hostname.endsWith('.googleusercontent.com'));
  } catch (_) {
    return false;
  }
}

function chooseThumbnail(thumbnails) {
  if (!Array.isArray(thumbnails)) return null;
  const valid = thumbnails.filter(item => isYouTubeImageUrl(item?.url));
  if (!valid.length) return null;
  valid.sort((left, right) => {
    const leftSize = (Number(left.width) || 0) * (Number(left.height) || 0);
    const rightSize = (Number(right.width) || 0) * (Number(right.height) || 0);
    return rightSize - leftSize;
  });
  return valid[0].url.startsWith('//') ? `https:${valid[0].url}` : valid[0].url;
}

function parseYouTubeLiveChatEmotes(html) {
  const initialData = extractYouTubeInitialData(html);
  if (!initialData) return {};

  const emojis = findLiveChatEmojis(initialData);
  if (!emojis) return {};

  const emotes = {};
  for (const emoji of emojis) {
    const imageUrl = chooseThumbnail(emoji?.image?.thumbnails);
    if (!imageUrl || !Array.isArray(emoji?.shortcuts)) continue;

    for (const rawShortcut of emoji.shortcuts) {
      const shortcut = typeof rawShortcut === 'string' ? rawShortcut.trim() : '';
      if (!/^:[^:\s]+:$/u.test(shortcut)) continue;
      emotes[shortcut.toLowerCase()] = imageUrl;
    }
  }
  return emotes;
}

module.exports = {
  extractYouTubeInitialData,
  parseYouTubeLiveChatEmotes
};

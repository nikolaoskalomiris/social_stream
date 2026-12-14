'use strict';

const assert = require('node:assert/strict');
const {
  extractYouTubeInitialData,
  parseYouTubeLiveChatEmotes
} = require('./youtube-live-chat-emotes.cjs');

const fixtureData = {
  contents: {
    twoColumnWatchNextResults: {
      conversationBar: {
        liveChatRenderer: {
          emojis: [
            {
              shortcuts: [':future-emote:', ':future-alias:'],
              image: {
                thumbnails: [
                  { url: 'https://yt3.ggpht.com/future-small=w24-h24-c-k-nd', width: 24, height: 24 },
                  { url: 'https://yt3.ggpht.com/future-large=w48-h48-c-k-nd', width: 48, height: 48 }
                ]
              }
            },
            {
              shortcuts: [':unicode-✨:'],
              image: {
                thumbnails: [
                  { url: '//yt3.ggpht.com/unicode=w32-h32-c-k-nd', width: 32, height: 32 }
                ]
              }
            },
            {
              shortcuts: [':gstatic-emote:'],
              image: {
                thumbnails: [
                  { url: 'https://www.gstatic.com/youtube/img/emojis/fixture.png', width: 32, height: 32 }
                ]
              }
            },
            {
              shortcuts: [':unsafe-host:'],
              image: {
                thumbnails: [
                  { url: 'https://example.com/not-youtube.png', width: 64, height: 64 }
                ]
              }
            },
            {
              shortcuts: ['not-a-shortcode', ':contains whitespace:'],
              image: {
                thumbnails: [
                  { url: 'https://yt3.ggpht.com/invalid=w32-h32-c-k-nd', width: 32, height: 32 }
                ]
              }
            }
          ]
        }
      }
    }
  }
};

const html = [
  '<!doctype html>',
  '<script>var unrelatedConfig = { enabled: true };</script>',
  '<script>window["ytInitialData"] = ',
  JSON.stringify(fixtureData),
  ';</script>'
].join('');

const initialData = extractYouTubeInitialData(html);
assert.deepEqual(initialData, fixtureData,
  'The parser must extract the complete balanced ytInitialData object');

const emotes = parseYouTubeLiveChatEmotes(html);
assert.equal(emotes[':future-emote:'], 'https://yt3.ggpht.com/future-large=w48-h48-c-k-nd');
assert.equal(emotes[':future-alias:'], 'https://yt3.ggpht.com/future-large=w48-h48-c-k-nd');
assert.equal(emotes[':unicode-✨:'], 'https://yt3.ggpht.com/unicode=w32-h32-c-k-nd');
assert.equal(emotes[':gstatic-emote:'], 'https://www.gstatic.com/youtube/img/emojis/fixture.png');
assert.equal(Object.hasOwn(emotes, ':unsafe-host:'), false,
  'Only YouTube-owned thumbnail hosts may be returned');
assert.equal(Object.hasOwn(emotes, ':contains whitespace:'), false,
  'Malformed shortcut entries must be ignored');
assert.equal(Object.hasOwn(emotes, ':future-emote:'), true,
  'New emote shortcuts must be discovered from YouTube metadata without a hardcoded name list');

assert.deepEqual(parseYouTubeLiveChatEmotes('<html>no initial data</html>'), {});
assert.deepEqual(parseYouTubeLiveChatEmotes('<script>var ytInitialData = {"contents":{}};</script>'), {});

console.log('YouTube live-chat emotes: ytInitialData extraction, dynamic shortcuts, aliases, Unicode and image-host validation pass');

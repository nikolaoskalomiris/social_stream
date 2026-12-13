# SoR STREAM CONTROL

SoR STREAM CONTROL is State Of Reason's OBS-focused customization of Social Stream Ninja Lite. It retains the upstream lightweight browser-based capture architecture while adding automatic YouTube broadcast discovery, a private OBS chat-dock workflow, and SoR visual defaults.

Powered by [Social Stream Ninja](https://github.com/steveseguin/social_stream). This repository retains the upstream GPL-3.0 licence and attribution.

The Lite engine connects to chat sources and relays events to `dock.html` through the existing iframe message bus.

## Features

- One-page experience for managing chat relays.
- Session generator with clipboard-ready dock link.
- YouTube live chat supports polling and the optional Streaming API (beta). Fresh Lite setups enable streaming by default; existing sessions/tokens default to polling unless a saved preference already exists.
- Direct Twitch chat integration via `tmi.js`.
- A proxy-based TikTok integration exists, but its card is currently hidden by the Lite stylesheet.
- Activity log for connection and transport events.
- Dedicated SoR CHAT dock with compact Twitch and YouTube message rendering, fed by a session-scoped loopback relay from SoR Capture.
- Explicit OBS dock mode (`?view=dock`) with source and session settings available.
- Configurable YouTube broadcast discovery (2/3/5/10/30/60 seconds, or Never) that automatically reconnects when the live-chat ID becomes available.
- SoR default chat theme: neutral charcoal background, Inter typography, and readable message colors.
- Private OBS workflow: keep capture in one Custom Browser Dock and display chat in a second Custom Browser Dock.
- Experimental standalone Browser Source (`?view=overlay`) with local capture/display, transparent output, and Escape-to-configure controls. It does not relay to other session overlays.

## Getting Started

For the user-facing walkthrough, open [Setup guide and troubleshooting](./guide.html). The recommended SoR workflow keeps capture running in one OBS Custom Browser Dock and displays the private unified chat feed in a second OBS Custom Browser Dock. Standalone overlay mode runs its own capture instead.

1. For local use, start the Node server from the repository root with `node scripts/sor-local-server.cjs`, then open `http://localhost:8080/lite/index.html?view=dock`. See **Local YouTube OAuth setup** below before signing in to YouTube.
2. Generate or enter a session ID, then click **Save session ID** if you want to override the auto-generated value. Keep the session handy for the matching `dock.html` overlay URL.
3. Sign in to YouTube or Twitch, then connect. You can disconnect and reconnect without signing out.
4. In **Run entirely inside OBS**, add the generated **SoR Capture dock URL** (`view=dock`) as the first OBS Custom Browser Dock. Sign in and connect YouTube/Twitch in this dock.
5. Add the generated **SoR CHAT dock URL** (`view=activity`) as a second Custom Browser Dock. Both URLs include the same explicit session ID; keep both docks loaded. The `dock.html?session=YOUR_ID` Chat Overlay Link is for an audience-facing scene Browser Source, not private monitoring.

The overlay URL is visible and selectable if clipboard access is blocked. Overlay tweaks change that URL; copy it again into OBS after changing them. Session edits apply on **Save session ID** or Enter, not when leaving the input.

Avoid capturing the same channel twice in one session through Lite, the extension, or the desktop app. The generated link uses the default password; custom password/server setups should use the full app's connection controls.

### OAuth and self-hosting

The local SoR deployment uses its own YouTube OAuth code-exchange helper. It does not send the client secret or refresh token to the browser or store them in this repository.

1. Install Node.js 18 or later. No npm packages are required by the local server.
2. In Google Cloud Console, create a project and enable **YouTube Data API v3**.
3. Configure the Google Auth Platform audience. For this single-user local setup, choose **Personal mode** when the project is being created for the Google account that owns the YouTube channel. Personal mode is a one-time choice and only that creator account can authorize. If you already have an **External** project or need multiple Google accounts, keep External and add your YouTube-owning account as a test user.
4. Open **Google Auth Platform → Data Access → Add or remove scopes** and add only `https://www.googleapis.com/auth/youtube.readonly`. If it is not listed, enter the full scope URL manually. Do not add `youtube.channel-memberships.creator`; the current SoR integration does not use it.
5. Create an OAuth client ID of type **Web application**. Add this exact authorized redirect URI:

   `http://127.0.0.1:8080/api/youtube/callback`

6. Download the OAuth client JSON. Place it outside the repository at:

   `~/.config/sor-stream-control/google-oauth-client.json`

   Restrict the directory and file to your Linux user (`chmod 700 ~/.config/sor-stream-control` and `chmod 600 ~/.config/sor-stream-control/google-oauth-client.json`).
7. Stop any other server using port 8080, then run `node scripts/sor-local-server.cjs` from the repository root. Open `http://localhost:8080/lite/index.html?view=dock`.

The helper binds to loopback only, serves the Lite files, handles the Google callback, exchanges authorization codes, and refreshes access tokens. The refresh token and client secret remain in `~/.config/sor-stream-control/`; only short-lived access tokens are exposed to the local page. The OAuth redirect URI in Google Cloud must match exactly.

The local YouTube integration requests only `youtube.readonly`. This is sufficient for the read-only broadcast discovery, video details, live-chat, and recent-subscriber endpoints used by SoR; it does not call `members.list`, so it does not request the separate `youtube.channel-memberships.creator` scope. YouTube Data API usage is quota-based, not billed per request; the documented default is 10,000 quota units per day for most endpoints. An OAuth consent screen left in External **Testing** mode issues refresh tokens that expire after seven days for these YouTube scopes, so testing mode requires periodic reauthorization. Production publishing may trigger Google's verification requirements for sensitive scopes.

Twitch OAuth is separate from YouTube and uses Twitch's Authorization Code Grant through the local SoR helper. Authorization remains inside the existing OBS SoR Capture dock: the dock navigates to Twitch, Twitch returns the authorization code to the local callback, and the same dock is redirected back to SoR. No external desktop browser is launched.

1. In the Twitch Developer Console, open your existing regular Twitch application (not a Twitch Extension). Configure it as a **Confidential** client and create a Client Secret.
2. Add this exact OAuth Redirect URL to the application:

   `http://localhost:8080/api/twitch/callback`

3. Create `~/.config/sor-stream-control/twitch-oauth-client.json` outside the repository with your own Client ID and Client Secret:

   ```json
   {
     "client_id": "YOUR_TWITCH_CLIENT_ID",
     "client_secret": "YOUR_TWITCH_CLIENT_SECRET"
   }
   ```

4. Restrict the directory and file to your Linux user:

   ```bash
   chmod 700 ~/.config/sor-stream-control
   chmod 600 ~/.config/sor-stream-control/twitch-oauth-client.json
   ```

The local helper exchanges authorization codes and refreshes access tokens. The Client Secret and refresh token remain on the Streaming PC in the private configuration directory; the browser receives only the short-lived access token needed by the Twitch chat client. The Twitch Client ID shown in **Twitch → Options** is read from this local configuration. Never commit the configuration file or token file to Git.

## SoR broadcast discovery and quota notes

The YouTube broadcast-detection interval is separate from live-chat message polling. Discovery uses the authenticated `liveBroadcasts.list` endpoint and stops when a live-chat ID becomes available. Message retrieval continues using the polling interval returned by YouTube.

The default discovery interval is 5 seconds. Available options are 2, 3, 5, 10, 30 and 60 seconds, plus **Never** (manual Connect). Each discovery check makes a YouTube Data API request. Faster checks are appropriate for the short pre-stream window, not unattended all-day monitoring. A 2-second interval would make up to 43,200 checks in 24 hours; a 5-second interval up to 17,280. Actual usage stops once the live chat is found, but choose a slower interval or Never when the capture dock may remain idle for long periods.

## Current Limitations / Next Steps

- The iframe bridge supplies overlay transport. A local Capture Activity entry is not an acknowledgement from SoR CHAT; verify that a Capture test message appears in the second dock.
- SoR Capture and SoR CHAT dock URLs each carry the same `session` query parameter, so the two docks do not rely on sharing browser local storage.
- The Twitch integration defaults to the authenticated channel unless a custom channel name is provided.
- YouTube and Twitch refresh tokens are handled by the local SoR auth helper and remain stored server-side in `~/.config/sor-stream-control/`.

### TikTok LIVE via proxy

The standard Lite UI currently hides this card. The following describes the integration in the code, not an available control in the standard panel. Proxy availability has not been verified.

The TikTok plugin relies on a small Socket.IO proxy that speaks the TikTok Chat Reader wire format. To use it:

1. Run a TikTok Chat Reader–compatible proxy yourself (any Node.js 18 environment works: local machine, VPS, Docker, etc.), or use the hosted default at `https://tiktok.socialstream.ninja:8089`.
2. In the TikTok card inside Web-only mode, paste the proxy URL into **Proxy server URL** and click **Connect**.

Harden CORS or authentication as needed if exposing your own proxy publicly.

## Directory Overview

```
lite/
|-- index.html           # Lite control panel entry point
|-- styles.css           # Minimal styling for the one-page UI
|-- app.js               # Core controller (sessions, plugins, activity)
|-- utils/
|   |-- dockMessenger.js # Dock iframe bridge helper
|   |-- emoteManager.js  # Emote loading/parsing helpers
|   |-- helpers.js       # Common helpers (IDs, formatting)
|   `-- storage.js       # Namespaced localStorage helpers
|-- vendor/              # Bundled client libraries (tmi.js, Socket.IO, TikTok connector)
`-- plugins/
    |-- basePlugin.js             # Shared card + lifecycle logic
    |-- youtubePlugin.js          # YouTube Data API integration
    |-- youtubeStreamingPlugin.js # YouTube streaming API integration
    |-- twitchPlugin.js           # Twitch chat (tmi.js) integration
    `-- tiktokPlugin.js           # TikTok proxy-backed integration

shared/
|-- utils/
|   |-- html.js          # Shared HTML sanitizers used by Lite + websocket sources
|   |-- scriptLoader.js  # Shared script loader helper
|   `-- twitchEmotes.js  # Shared Twitch emote helpers
`-- vendor/
    `-- tmi.js           # Bundled Twitch client fallback
```

## Regression packages

From the repository root, run the SoR integration regression packages with:

    node scripts/sor-regression-suite.cjs

This runs the SoR Lite/local server/OAuth/relay/OBS/Twitch/YouTube checks, the preserved upstream Kick compatibility checks, and cross-cutting critical regressions. To run one package only, use `--package=lite`, `--package=upstream-kick`, or `--package=critical`. Use `--list` to print the exact command manifest.

## Development Notes

- The page is built as ES modules without a bundler; load it via HTTP(S) so OAuth redirects succeed.
- `tmi.js` lives under `shared/vendor/` so the Lite site, extension, and Electron app all load the same copy; the npm package no longer ships `dist/` bundles on CDNs.
- Ship the entire `shared/` directory alongside `lite/` when deploying so shared helpers (script loader, vendor libs, etc.) continue to load in dock + extension surfaces that the Lite UI embeds; the profanity list now lives directly in `libs/objects.js`, so there is no extra `shared/data/badwords.json` asset to host.
- Messages relayed to the dock follow the existing `overlayNinja` payload conventions (e.g., `type`, `chatname`, `chatmessage`).
- Append `?debug=1` to the Lite URL (persisted in local storage) to surface verbose relay logs in the browser console and activity feed; use `?debug=0` to turn it back off.
- Activity logging stays lightweight unless debug mode is enabled; adjust in `app.js` if you need deeper instrumentation.

## Local validation

Run the complete SoR Lite regression set from the repository root. The browser fixtures use the locally installed Playwright modules shown below; no project dependencies are installed into this repository.

```bash
export NODE_PATH="$HOME/.local/share/sor-playwright/node_modules"

node scripts/sor-local-server-regressions.cjs
node scripts/lite-local-chat-relay-regressions.cjs
node scripts/twitch-chat-metadata.test.cjs
node tests/twitch-chatClient-subgift.test.js
node scripts/lite-ui-regressions.cjs
node scripts/lite-obs-modes-regressions.cjs
node scripts/lite-emote-rendering-regressions.cjs
node tests/lite-chat-previews.test.cjs
node --test scripts/youtube-streaming-lifecycle.test.cjs tests/review-critical-regressions.test.cjs
```

These fixtures cover local OAuth hosting and refresh, the loopback Capture-to-CHAT event relay, Twitch metadata/reconnect behavior, the Capture/CHAT dock UI, OBS view modes, emote rendering, chat previews, YouTube Streaming API retry/token handling and shared lifecycle regressions. Browser fixtures block external network requests; none of these tests certifies live Google/Twitch authorization, provider availability, or rendering inside the installed OBS CEF runtime.

## Facebook (pending approval)

Facebook is implemented but disabled by `FACEBOOK_ENABLED = false` in `features.js`. It is not mounted or connected in any Lite view; there is no URL or saved-setting override. Leave the flag off until Meta approves `pages_show_list`, `pages_read_engagement`, and `pages_read_user_content`, and a live end-to-end check passes.

When enabled, Link Facebook opens the existing same-origin `../sources/websocket/facebook.html?autoconnect=0` sign-in page. Click **Sign in with Facebook** there, then return to Lite. Lite reads its existing `facebookApiAuth` Page credentials locally; it does not embed that capture page or depend on the extension. Page selection discovers the current live video; a video URL/ID skips discovery. Advanced Options accept a manual Page token (tab memory only) and optional Page ID. IDs do not bypass Meta permissions. Saved linked Pages and video configuration allow automatic connection on reload.

Comments go directly from Graph API to the normal Lite activity/dock/standalone-overlay relay. The initial snapshot and comments predating connection are suppressed. Disconnect cancels polling; it does not revoke Facebook authorization or erase the shared source's saved login. Tokens and raw API errors are excluded from relay/activity output. No viewer-count or Stars events are synthesized.

Before release: enable the flag locally, verify linking and Page selection on the same deployed origin as the source page, capture a fresh comment into normal dock and standalone overlay modes, verify reload/disconnect behavior, then update the public source list. No OAuth callback-service change is required by this implementation. Fixture coverage: `node --test tests/facebook-lite.test.cjs` and `node scripts/lite-facebook-regressions.cjs` (temporarily enables Facebook only in isolated browser responses).

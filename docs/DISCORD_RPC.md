# Discord Rich Presence

YouTube Unchanged can show the video you are watching on Discord — title, channel, thumbnail, elapsed/remaining time and a **Watch on YouTube** button — using the same presence mechanism as YouTube Morphe's Discord Rich Presence.

Each **YouTube profile** (YouTube channel/account) can be linked to its **own Discord account**. When the active YouTube profile has no linked Discord account, or Discord Rich Presence is turned off, nothing is sent to Discord.

## How it works

There are two transports, chosen automatically:

- **Samsung Tizen (TizenBrew module or standalone app):** the page sends small playback updates to the local YouTube Unchanged service (`http://localhost:8085` for TizenBrew, `http://localhost:8100` for standalone). The service handles Discord OAuth2, stores tokens on the TV (`/home/owner/share/youtube-unchanged-discord.json`, mode 0600), keeps the Discord Gateway connection alive and uploads thumbnails/animations.
- **Android TV / Mi Box S (single patched TizenTube Cobalt APK with embedded service):** YouTube TV's CSP blocks direct connections to Discord and navigation away from YouTube, and the built-in browsers on Mi Box S fail to load Discord. The app runs the local service on `127.0.0.1:8100` (localhost is allowed by the CSP), stores tokens in its private app storage, runs the Gateway WebSocket (over IPv4) and uploads thumbnails. Login uses a QR code on the TV: the phone opens the helper page `https://batch-data.github.io/ytu/oauth.html`, signs in to Discord, and the one-time authorization code is relayed through a random ntfy.adminforge.de topic to the embedded service, which exchanges it using the PKCE verifier kept on the TV.
- Discord OAuth2 uses Authorization Code + PKCE with a Public Client (no client secret on the TV) and the `openid sdk.social_layer_presence` scopes.

## One-time Discord application setup

You need your own Discord application ID because each application must register its own redirect URI. This is free and takes a couple of minutes.

1. Open <https://discord.com/developers/applications> and click **New Application**. Name it e.g. `YouTube Unchanged` and create it.
2. On **General Information**, copy the **Application ID** (a long number).
3. Go to **OAuth2**:
   - Enable **Public Client**.
   - Under **Redirects**, add the redirect URI(s) for where you use YouTube Unchanged:
     - TizenBrew module: `http://localhost:8085/discord/oauth/callback`
     - Tizen standalone app: `http://localhost:8100/discord/oauth/callback`
     - Android TV / Mi Box S (phone QR login + embedded service): `https://batch-data.github.io/ytu/oauth.html`
     - Add the ones you need. They must match exactly (including `http://` / `https://` and the port).
   - Save changes.
4. Go to **Games → Social SDK** and complete the short "Tell us a bit about your game" form. This unlocks the `sdk.social_layer_presence` scopes needed to update presence with an OAuth login. (This is the same scope YouTube Morphe uses.)
5. On the TV, open **YouTube Unchanged Settings → Discord Rich Presence → Discord Application ID**. This build is preconfigured with Application ID `1586714155044306966`, so normally you can leave it as is. If you create a different application, enter its ID with the on-screen keypad and press **Save Application ID**.

## Linking a Discord account to a YouTube profile

1. On the TV, open **YouTube** and make sure the YouTube profile you want to use is the active/signed-in profile. (If you use more than one YouTube profile/brand account, switch to the one you want first.)
2. Open the YouTube Unchanged settings (gear icon or the TizenTube YouTube settings entry) → **Discord Rich Presence** → **Discord Account**.
3. Check that the modal shows the right **YouTube profile** name.
4. Choose **Connect Discord Account** → **Open Discord Login**. The TV browser opens Discord's login/authorization page.
5. Sign in to the Discord account you want linked to this YouTube profile and approve the request. (A USB/Bluetooth keyboard or the TV's on-screen keyboard can be used on the Discord page.)
6. Discord redirects to the TV's localhost callback; the page shows "Discord connected" and returns to YouTube automatically. The settings modal will now show **Connected as <name>**.
7. Start playing a video. After a moment the presence appears on that Discord account.

### Multiple YouTube profiles

- Every YouTube profile has its own link. Switch to another YouTube profile, open **Discord Account**, and connect the Discord account you want for that profile.
- If a profile is not linked, no presence is shown while that profile is active.
- To change accounts, open **Discord Account** and press **Log Out Discord Account** (this also revokes the authorization), then connect the other Discord account.

## Display options

In **Settings → Discord Rich Presence**:

- **Enable Discord Rich Presence** — master switch (presence is only sent when the active profile is linked).
- **Show Timestamps** — elapsed/remaining time bar.
- **Show Watch Button** — "Watch on YouTube" button linking to the video.
- **Hide When Paused** — remove the activity while paused.
- **Show Animated Preview** — uploads the video's short animated preview and shows it instead of the thumbnail (needs a linked Discord account; may take a few seconds after playback starts).
- **Activity Name** — what appears as `Watching ...`: `YouTube Unchanged on TV` (default), `YouTube`, the channel name, the video title, or a custom name typed on the TV keyboard (supports `{video.name}` and `{channel.name}` placeholders).
- **Only Show When Online Elsewhere** (on by default) — the TV gateway stays connected as `invisible` and mirrors your status only while you have another visible Discord session (phone, desktop, web, etc.). Friends see you offline when you are not on Discord, and see the TV activity as soon as you come online on another device; it disappears again when you leave.
- **Platform mirroring** — while mirrored online, the TV reconnects its gateway session with the matching client properties (`Discord Client` for desktop, `Discord Android`/`Discord iOS` for mobile, `Discord VR` for VR, `Chrome` for web, `Discord Embedded` for consoles), so the TV session reports the same platform as the device you are actually using. Platform-indicator plugins such as Vencord's PlatformIndicators show only your real platform instead of an extra “Web” icon from the TV. Switching devices (for example desktop → phone) automatically re-identifies the TV session with the new platform.

Other config keys (`discordDetailsTemplate`, `discordStateTemplate`, `discordButtonLabel`, `discordCustomActivityName`) are stored in the `ytaf-configuration` localStorage object and default to the same values as YouTube Morphe (`{video.name}` details, `{channel.name}` state, `Watch on YouTube` button).

## Making it visible on Discord

In Discord → **User Settings → Activity Privacy**, turn on **Share your detected activities with others**. Without this, only you see your activity.

## Troubleshooting

- **"The Discord Rich Presence service is not running"** — launch YouTube Unchanged from TizenBrew (the module service must run) or as the standalone app. The service listens on 127.0.0.1 port 8085 (TizenBrew) or 8100 (standalone).
- **`invalid_client_id` / login fails immediately** — check the Application ID entered on the TV matches your Discord app, and that Public Client is enabled.
- **Discord says invalid redirect URI** — the redirect URI in the app's OAuth2 → Redirects page must exactly match the URI shown in the "How to Set Up Discord" modal for your mode (see list above).
- **"Discord login expired"** — login took longer than 15 minutes or the page was reopened; press Connect again.
- **Presence not showing** — make sure a video is playing (paused presence is hidden by default), check the linked account belongs to the active YouTube profile, enable Activity Privacy → "Share your detected activities with others", and confirm the Discord app has the Social SDK scope enabled.
- **Presence only appears while I am online on another device** — this is intended with **Only Show When Online Elsewhere** enabled. Turn that setting off if you want the TV activity to keep you shown as online even when your phone/desktop Discord is closed.
- **Live streams** show elapsed time only (there is no end time).
- **Animated preview not showing** — it is optional and requires a linked Discord account; Discord must accept attachment uploads for your app (some apps need Activities enabled). The regular thumbnail is used as fallback.

## Privacy

- On Samsung Tizen, Discord access/refresh tokens are stored only in `/home/owner/share/youtube-unchanged-discord.json` on the TV, not in YouTube's localStorage and not sent back to the browser.
- On Android TV / Mi Box S, tokens are stored in the YouTube Unchanged app's private storage on the device. Logging out removes them and revokes the authorization.
- Logging out removes the local entry and revokes the refresh token with Discord.
- YouTube profile IDs and names are used only locally to choose which Discord account to post for.

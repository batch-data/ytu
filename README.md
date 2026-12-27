<p align="center">
    <img width="860px" src=".github/assets/YouTube Unchanged Banner.png" alt="YouTube Unchanged">
    <br>
    <sub>Personal build of <a href="https://github.com/reisxd/TizenTube">TizenTube</a> by Reis Can, rebranded and extended with Discord Rich Presence.</sub>
</p>

**YouTube Unchanged** is a personal fork of TizenTube that keeps the ad-free, SponsorBlock-enabled YouTube TV experience on Samsung Tizen TVs and adds **Discord Rich Presence** with per-YouTube-profile Discord accounts.

> **Why "YouTube Unchanged"?** It is the same YouTube you know on Tizen, just with ads and sponsor segments skipped, plus optional Discord presence. Nothing about the core YouTube viewing flow is changed.

## ✨ Features

- 🛑 **Ad Blocker** and ❗ **SponsorBlock** support
- 🔺 **DeArrow** support
- ⏭️ **Video speed controls**, chapters, PiP/mini player, video queue
- 💬 **Discord Rich Presence**
    - Shows the video you are watching (title, channel, thumbnail, elapsed/remaining time, Watch button) on your Discord profile, like YouTube Morphe.
    - Links a **different Discord account to each YouTube profile**. If the active YouTube profile has no linked Discord account, nothing is sent to Discord.
    - Connect or log out from **Settings → Discord Rich Presence → Discord Account**.
    - Optional animated preview, activity names (default `Watching YouTube Unchanged on TV`, or YouTube / channel / video title / fully custom text), timestamps, buttons, hide-when-paused.
    - Only show presence when online elsewhere: the TV keeps your Discord status offline unless you are also online on your phone, desktop, or another device; the activity appears when you come online and hides again when you leave. It also mirrors the platform of that other session (Desktop / Mobile / Web / VR) so platform-indicator plugins (e.g. Vencord PlatformIndicators) don't show a confusing extra Web icon from the TV.
    - See [Discord Rich Presence setup](docs/DISCORD_RPC.md).
- 🎨 Rebranded as **YouTube Unchanged** with a refreshed logo, header and app icon.

## 📺 Android TV / Mi Box S APK

Download from the [v2.0.3-ytu release](https://github.com/batch-data/ytu/releases/tag/v2.0.3-ytu):

- **Mi Box S (1st gen / 32-bit ARM Android TV):** [`YouTube-Unchanged-MiBoxS.apk`](https://github.com/batch-data/ytu/releases/latest/download/YouTube-Unchanged-MiBoxS.apk)
- **64-bit ARM Android TV:** [`YouTube-Unchanged-MiBoxS-arm64.apk`](https://github.com/batch-data/ytu/releases/latest/download/YouTube-Unchanged-MiBoxS-arm64.apk)

This is patched TizenTube Cobalt with YouTube Unchanged branding, loading this fork's `dist/userScript.js` via jsDelivr. Everything is built into this single APK: the local Discord Rich Presence service (port `127.0.0.1:8100`), the phone QR login relay and the automatic gateway — no separate companion app needed.

1. Uninstall the official TizenTube Cobalt (different signing key; its app data is not kept).
2. In your Discord application → OAuth2 → Redirects, add **`https://batch-data.github.io/ytu/oauth.html`** (for the phone QR login).
3. Install `YouTube-Unchanged-MiBoxS.apk` on the Mi Box (no extra app required).
4. Open YouTube Unchanged → Settings → YouTube Unchanged Settings → Discord Rich Presence → Discord Account → Connect Discord Account. A Telegram-style QR code (with the YouTube Unchanged logo) appears on the TV; scan it with your phone, approve the Discord login on your phone, and the TV connects automatically.


## 📥 Installation / Updating

See the [Installation Guide](docs/README.md).

**Updating without losing data:** replace the TizenBrew module (remove `npm/@foxreis/tizentube`, add `gh/<your-github-user>/<repo>`). TizenTube/YouTube Unchanged settings and YouTube sign-in live in the TV browser's storage, not in the module folder, so your settings, linked Discord accounts and YouTube login are kept. See [docs/README.md](docs/README.md#updating-without-losing-data) for details and the standalone-app caveat.

## 🎮 Discord Rich Presence

1. Create a Discord application and register the localhost redirect URI(s). Full steps are in [docs/DISCORD_RPC.md](docs/DISCORD_RPC.md).
2. Open **Settings → Discord Rich Presence → Discord Application ID** and enter the Application ID.
3. Open **Discord Account → Connect Discord Account**, sign in to Discord on the TV browser and approve access. You will be returned to YouTube automatically.
4. Repeat for each YouTube profile you want to show on Discord, using the matching Discord account.

## 🙏 Credits

- **DeepSeek V4.1 Flash** — AI development assistant: Discord Rich Presence, Android TV / Mi Box S port, embedded service, rebranding, optimizations and fixes.
- **batch-data (Fath)** — project owner & commissioner: idea, Discord application setup, logo/header/banner artwork, Tizen & Mi Box S testing and direction.
- [TizenTube](https://github.com/reisxd/TizenTube) by [Reis Can (reisxd)](https://github.com/reisxd) and contributors — the base project this personal fork is built on.
- Discord Rich Presence behaviour is modelled after the [YouTube Morphe](https://github.com/MorpheApp/morphe-patches) implementation.
- Original TizenTube logo/banner concept by [@Zyborg777](https://github.com/Zyborg777); this fork uses a new logo and header supplied by the device owner.

In the app, open **YouTube Unchanged Settings → Credits** to see the animated credits (the assistant's name flashes rainbow once every 5 seconds; batch-data's name flashes in the app logo palette).

## 📄 License

GPL-3.0-only, same as TizenTube. See [LICENSE](LICENSE).

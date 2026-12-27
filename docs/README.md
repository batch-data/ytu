# YouTube Unchanged Installation Guide

YouTube Unchanged is a personal fork of TizenTube. The TV must run Tizen 3 (2017) or later.

There are two ways to run it:

1. **As a TizenBrew module (recommended, no data loss when replacing TizenTube)**
2. **As a standalone `.wgt` app** (requires your own Tizen certificate; see caveats below)

## Updating without losing data

### TizenBrew module (safe, recommended)

TizenBrew modules are fetched from a CDN when launched. Your YouTube Unchanged settings (`ytaf-configuration` in the YouTube TV browser storage), YouTube sign-in cookies, and the Discord account links stored on the TV are **not** inside the module folder.

To replace the original TizenTube module with YouTube Unchanged:

1. Put this repository on your own GitHub account (a fork or a new repository, with the built `dist/` files committed — they are included in the repository).
2. Open TizenBrew → **Module Manager** and delete `npm/@foxreis/tizentube`.
3. Add module: type `gh/<your-github-user>/<repo>` (GitHub module) and confirm.
4. Launch it. Your YouTube Unchanged settings and YouTube profile stay signed in, and you can reconnect Discord once in **Settings → Discord Rich Presence** if you also want presence there.

Removing and re-adding the module only changes the module list in TizenBrew's config; it does not clear the browser storage where TizenTube/YouTube Unchanged settings live. jsDelivr may cache GitHub files for a short while after you push an update; wait a few minutes or change the tag/version if needed.

### Standalone app caveat

The standalone app (`standalone/`, package id `xvvl3S1TT1`, app id `xvvl3S1TT1.TizenTubeStandalone`) can only be updated in place on Tizen if the new `.wgt` has:

- the same package/app id, and
- a version greater than the installed one, and
- **the same signing certificate** as the installed app.

The upstream TizenTube builds are signed with the upstream author's certificate, which is not available here. Therefore a locally signed standalone `.wgt` cannot replace the official TizenTube standalone app in place — Tizen would require uninstalling the old app first, which removes its app data. If you use the standalone app, treat this as a fresh install, or use the TizenBrew module route above to keep your data. The standalone source files (icons, splash, service with Discord support) are updated in this repository in case you build and sign it yourself.

## Installing the TizenBrew module

1. Install [TizenBrew](https://github.com/reisxd/TizenBrew) on your TV if it is not already installed.
2. Fork/upload this repository to GitHub (the built `dist/userScript.js`, `dist/service.js` and `standalone/` files are tracked in git).
3. In TizenBrew, open **Module Manager → Add GitHub Module** and enter `gh/<your-github-user>/<repo>`.
4. Launch **YouTube Unchanged** from TizenBrew.
5. Optional: set up Discord Rich Presence following [DISCORD_RPC.md](DISCORD_RPC.md).

## Standalone source build (optional)

The standalone sources in `standalone/` are updated with the YouTube Unchanged branding and Discord Rich Presence service:

- `standalone/icon.png` and `standalone/icon_16b9.png` contain the new icon/splash.
- `standalone/config.xml` shows **YouTube Unchanged** and version `2.2.0`.
- `standalone/service/index.js` mounts the Discord Rich Presence backend on `http://localhost:8100`.
- Build with your own Samsung/Tizen certificate and install as a new app. Use `http://localhost:8100/discord/oauth/callback` as the Discord redirect URI for standalone mode.

## Android TV / Mi Box S

TizenTube/YouTube Unchanged Tizen builds cannot be installed on Android TV. On a Mi Box S, use the patched **YouTube Unchanged for Android TV** APK (based on TizenTube Cobalt) built from this repository's `dist/userScript.js`. It includes the YouTube Unchanged branding, uses the in-page Discord Rich Presence transport (no localhost service needed) and loads the script from this fork's GitHub/jsDelivr URL.

- Uninstall the official TizenTube Cobalt app first (different signing key, so Android will not allow an in-place update; its app data is not kept).
- The Discord service is embedded in the single **YouTube-Unchanged-MiBoxS.apk** (no separate companion app needed). It starts automatically with the app and listens on `127.0.0.1:8100` (kept because YouTube TV's CSP blocks direct Discord connections and navigation).
- In your Discord application's OAuth2 → Redirects, add `https://batch-data.github.io/ytu/oauth.html` for the phone QR login.
- Connect Discord in Settings → Discord Rich Presence → Discord Account. A Telegram-style QR code with the YouTube Unchanged logo is shown on the TV. Scan it with your phone's camera, sign in to Discord on the phone, and approve. The phone helper page relays the one-time authorization code to the embedded service (via a streaming ntfy.adminforge.de subscription); the service exchanges it with PKCE and stores the link for that YouTube profile. The TV updates automatically.
- If you also use the standalone Tizen app, its redirect URI `http://localhost:8100/discord/oauth/callback` stays useful there; Android TV mode uses the helper page URI above.

## Discord Rich Presence

See [DISCORD_RPC.md](DISCORD_RPC.md) for creating the Discord application, entering the Application ID, connecting accounts per YouTube profile and troubleshooting.

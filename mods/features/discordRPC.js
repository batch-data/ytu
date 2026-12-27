/*
 * Discord Rich Presence client for YouTube Unchanged.
 *
 * All secret handling (OAuth tokens, Discord Gateway connection) happens in the local
 * TizenTube service. This file only:
 *  - detects the active YouTube profile (channel) from YouTube's Innertube identity
 *  - watches the video element for playback changes
 *  - posts small state updates to the local Discord RPC service
 *  - talks to the service for linking / unlinking Discord accounts
 */

import { configRead, configChangeEmitter, defaultDiscordApplicationId } from '../config.js';
import {
    startAuthorization as startInlineAuthorization,
    handleAuthCallback,
    getInlineStatus,
    logoutInline,
    setInlineState,
    pageHideInline,
    getInlineRedirectUri,
    beginQrAuthorization as beginInlineQr,
    pollQrAuthorization as pollInlineQr
} from './discordRpcInline.js';

const DISCORD_CONFIG_KEYS = [
    'enableDiscordRPC',
    'discordApplicationId',
    'discordShowTimestamps',
    'discordShowButtons',
    'discordHideWhenPaused',
    'discordAnimatedArtwork',
    'discordOnlyWhenOnlineElsewhere',
    'discordActivityName',
    'discordCustomActivityName',
    'discordDetailsTemplate',
    'discordStateTemplate',
    'discordButtonLabel'
];

let cachedProfile = null;
let profileFetchedAt = 0;
let profilePromise = null;
let lastNameLookupAt = 0;
let profileResolvedOnce = false;
let profilePollTimer = null;
let monitorTimer = null;
let quickTimer = null;
let lastSent = null;
let forceDirty = false;
let started = false;
let lastKnownPlaying = false;
let rpcMode = null; // 'service' (Tizen Node service) or 'inline' (Android TV Cobalt page)
let rpcModePromise = null;

export function isStandaloneApp() {
    const port = window.location.port;
    return !!(window.h5vcc && window.h5vcc.tizentube) || port === '8100' ||
        /^http:\/\/(localhost|127\.0\.0\.1):8100$/.test(window.location.origin);
}

export function getServiceBase() {
    // 127.0.0.1 is used instead of localhost because Chromium treats it as a
    // potentially trustworthy origin for mixed-content checks from HTTPS pages.
    return isStandaloneApp() ? 'http://127.0.0.1:8100' : 'http://127.0.0.1:8085';
}

export function resolveRpcMode() {
    // On Android TV / Mi Box S the patched Cobalt app cannot reach discord.com
    // directly because of the YouTube TV CSP. The YouTube Unchanged Companion app
    // provides the local service on 127.0.0.1:8100 (allowed by the CSP), so both
    // Tizen and Android TV use the same local-service transport.
    rpcMode = 'service';
    return Promise.resolve(rpcMode);
}

export function isAndroidCobalt() {
    return !!(window.h5vcc && window.h5vcc.tizentube) && /Android/i.test(navigator.userAgent || '');
}

// Phone QR login. On Android TV the Companion service owns the PKCE flow and
// polls the relay itself (the YouTube TV page CSP blocks direct external fetches).
export function beginQrAuthorization(profileId, profileName, clientId) {
    if (isAndroidCobalt()) {
        return serviceRequest('/discord/qr/start', 'POST', {
            profileId: profileId,
            profileName: profileName,
            clientId: clientId
        }).then((response) => ({ qrUrl: response.qrUrl, state: response.state }));
    }
    return beginInlineQr(profileId, profileName, clientId);
}

export function pollQrAuthorization(state) {
    if (isAndroidCobalt()) {
        return serviceRequest('/discord/qr/poll?state=' + encodeURIComponent(state), 'GET').then((response) => ({
            status: response.status || 'pending',
            username: response.username,
            error: response.error
        })).catch(() => ({ status: 'pending' }));
    }
    return pollInlineQr(state);
}

export function getRedirectUri() {
    if (isAndroidCobalt()) return 'https://batch-data.github.io/ytu/oauth.html';
    if (rpcMode === 'inline') return getInlineRedirectUri();
    // Must match the redirect URI registered in the Discord application and the
    // one used by the service's OAuth token exchange (localhost, not 127.0.0.1).
    return (isStandaloneApp() ? 'http://localhost:8100' : 'http://localhost:8085') + '/discord/oauth/callback';
}

function serviceRequest(path, method, body) {
    const init = {
        method: method || 'GET',
        cache: 'no-store'
    };
    if (body !== undefined && body !== null) {
        init.headers = { 'Content-Type': 'application/json' };
        init.body = JSON.stringify(body);
    }
    return fetch(getServiceBase() + path, init).then((response) => {
        return response.text().then((text) => {
            let data = {};
            try { data = text ? JSON.parse(text) : {}; } catch (e) { data = {}; }
            if (!response.ok) {
                const err = new Error(data && data.error ? data.error : ('HTTP ' + response.status));
                err.status = response.status;
                err.data = data;
                throw err;
            }
            return data;
        });
    });
}

function withTimeout(promise, ms, fallback) {
    return new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => {
            if (!done) { done = true; resolve(fallback); }
        }, ms);
        Promise.resolve(promise).then((value) => {
            if (!done) { done = true; clearTimeout(timer); resolve(value); }
        }).catch(() => {
            if (!done) { done = true; clearTimeout(timer); resolve(fallback); }
        });
    });
}

function getMappings() {
    if (!window._yttv) return null;
    try {
        const values = Object.keys(window._yttv).map((key) => window._yttv[key]);
        const owner = values.find((value) => value && value.mappings);
        return owner ? owner.mappings : null;
    } catch (e) {
        return null;
    }
}

// Current YouTube TV / Cobalt builds store DI services in the mappings as
// { type: 'mapping', value: <service> } descriptors. Older builds stored the
// service directly. Support both shapes.
function unwrapMapping(value) {
    if (value && value.type === 'mapping' && value.value) return value.value;
    return value;
}

function extractText(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (typeof value.simpleText === 'string') return value.simpleText;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.runs)) return value.runs.map((run) => (run && run.text) || '').join('');
    return '';
}

function collectAccountCandidates(root) {
    const found = [];
    const seen = [];
    function walk(node, depth) {
        if (!node || typeof node !== 'object' || depth > 12) return;
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
            return;
        }
        let candidate = null;
        if (node.accountItem && (node.accountItem.accountName || node.accountItem.accountByline)) {
            candidate = node.accountItem;
        } else if (node.accountItemRenderer && (node.accountItemRenderer.accountName || node.accountItemRenderer.accountByline)) {
            candidate = node.accountItemRenderer;
        } else if (node.accountName && (node.serviceEndpoint || node.accountPhoto || node.accountByline || node.channelHandle)) {
            candidate = node;
        }
        if (candidate) {
            if (seen.indexOf(candidate) === -1) {
                seen.push(candidate);
                found.push(candidate);
            }
            return;
        }
        const keys = Object.keys(node);
        for (let i = 0; i < keys.length; i++) walk(node[keys[i]], depth + 1);
    }
    walk(root, 0);
    return found;
}

function requestInnertubeAccounts(mappings, path) {
    return new Promise((resolve) => {
        let settled = false;
        function finish(value) {
            if (settled) return;
            settled = true;
            resolve(value);
        }
        try {
            const client = unwrapMapping(mappings.get('KabukiInnerTubeClient'));
            if (!client || typeof client.fetch !== 'function') return finish([]);
            const subscription = client.fetch({ path: path, payload: {} }).subscribe((response) => {
                finish(collectAccountCandidates(response));
                try {
                    if (subscription && typeof subscription.unsubscribe === 'function') subscription.unsubscribe();
                } catch (e) { }
            }, () => finish([]));
        } catch (e) {
            finish([]);
        }
        setTimeout(() => finish([]), 5000);
    });
}

function resolveActiveProfile(refreshName) {
    return new Promise((resolve) => {
        const mappings = getMappings();
        if (!mappings) return resolve(null);
        const identityService = unwrapMapping(mappings.get('CurrentIdentityService'));
        if (!identityService || typeof identityService.get !== 'function') return resolve(null);

        let identityPromise;
        try {
            identityPromise = identityService.get();
        } catch (e) {
            return resolve(null);
        }
        withTimeout(identityPromise, 5000, null).then((identity) => {
            if (!identity) return resolve(null);
            const rawId = identity.effectiveObfuscatedGaiaId || identity.ownerObfuscatedGaiaId;
            if (rawId === undefined || rawId === null || String(rawId) === '') return resolve(null);
            const id = String(rawId);

            const sameProfile = !!(cachedProfile && cachedProfile.id === id);
            const hasName = sameProfile && cachedProfile.name && cachedProfile.name !== 'YouTube profile';
            // Same YouTube profile as before: skip the extra Innertube request entirely.
            // This keeps background profile polling essentially free on low-end devices.
            if (!refreshName && hasName) return resolve(cachedProfile);
            // If the name lookup failed once, do not hammer the endpoint every poll; retry
            // after five minutes (or immediately when Settings asks with refreshName).
            if (!refreshName && sameProfile && !hasName && Date.now() - lastNameLookupAt < 300000) {
                return resolve(cachedProfile);
            }
            lastNameLookupAt = Date.now();

            requestInnertubeAccounts(mappings, '/youtubei/v1/account/accounts_list').then((candidates) => {
                if (candidates && candidates.length) return candidates;
                return requestInnertubeAccounts(mappings, '/youtubei/v1/account/account_menu');
            }).then((candidates) => {
                let chosen = null;
                if (candidates && candidates.length) {
                    for (let i = 0; i < candidates.length; i++) {
                        try {
                            if (JSON.stringify(candidates[i]).indexOf(id) !== -1) { chosen = candidates[i]; break; }
                        } catch (e) { }
                    }
                    if (!chosen && candidates.length === 1) chosen = candidates[0];
                    if (!chosen) {
                        for (let i = 0; i < candidates.length; i++) {
                            if (candidates[i].isSelected === true) { chosen = candidates[i]; break; }
                        }
                    }
                }
                let name = chosen ? (extractText(chosen.accountName) || extractText(chosen.title)) : '';
                if (!name && chosen) name = extractText(chosen.accountByline);
                resolve({ id: id, name: name || 'YouTube profile' });
            });
        });
    });
}

export function refreshProfile(force, refreshName) {
    const now = Date.now();
    if (!force && profilePromise) return profilePromise;
    if (!force && now - profileFetchedAt < 12000) return Promise.resolve(cachedProfile);
    const promise = resolveActiveProfile(!!refreshName).then((profile) => {
        cachedProfile = profile;
        profileFetchedAt = Date.now();
        profileResolvedOnce = true;
        if (profilePromise === promise) profilePromise = null;
        return profile;
    }).catch(() => {
        profileResolvedOnce = true;
        if (profilePromise === promise) profilePromise = null;
        return cachedProfile;
    });
    profilePromise = promise;
    return promise;
}

export function getCachedProfile() {
    return cachedProfile;
}

export function getStatus(profileId) {
    return resolveRpcMode().then((mode) => {
        if (mode === 'inline') return getInlineStatus(profileId);
        const query = profileId ? ('?profileId=' + encodeURIComponent(profileId)) : '';
        return serviceRequest('/discord/status' + query, 'GET').catch((err) => ({
            connected: false,
            serviceUnavailable: true,
            error: err && err.message ? err.message : 'service_unavailable'
        }));
    });
}

function validApplicationId(value) {
    return /^\d{15,25}$/.test(String(value || '').replace(/^\s+|\s+$/g, ''));
}

export function getConfiguredApplicationId() {
    const configured = String(configRead('discordApplicationId') || '').replace(/^\s+|\s+$/g, '');
    return configured || defaultDiscordApplicationId;
}

export function startDiscordConnect() {
    return resolveRpcMode().then((mode) => refreshProfile(true).then((profile) => {
        if (!profile) {
            const err = new Error('not_signed_in');
            err.code = 'not_signed_in';
            throw err;
        }
        const clientId = getConfiguredApplicationId();
        if (!validApplicationId(clientId)) {
            const err = new Error('missing_application_id');
            err.code = 'missing_application_id';
            throw err;
        }
        if (mode === 'inline') {
            return startInlineAuthorization(profile.id, profile.name, clientId);
        }
        return serviceRequest('/discord/oauth/start', 'POST', {
            profileId: profile.id,
            profileName: profile.name,
            clientId: clientId,
            returnUrl: window.location.href
        }).then((response) => response.url);
    }));
}

export function logoutDiscord(profileId) {
    return resolveRpcMode().then((mode) => {
        const request = mode === 'inline'
            ? logoutInline(profileId || null)
            : serviceRequest('/discord/oauth/logout', 'POST', { profileId: profileId || null });
        return request.then((response) => {
            forcePublish();
            return response;
        });
    });
}

function textOfSelector(selector) {
    try {
        const element = document.querySelector(selector);
        return element && element.textContent ? element.textContent.trim() : '';
    } catch (e) {
        return '';
    }
}

function isWatchContext() {
    return !!(document.querySelector('ytlr-watch-default') ||
        document.querySelector('ytlr-watch-metadata') ||
        document.querySelector('ytlr-reel-watch'));
}

export function collectPlayback() {
    const empty = { videoId: '', title: '', channel: '', positionMs: 0, durationMs: 0, isLive: false, playing: false };
    if (!isWatchContext()) return empty;
    const video = document.querySelector('video');
    const player = document.querySelector('.html5-video-player');
    if (!video || !player) return empty;

    const videoData = typeof player.getVideoData === 'function' ? (player.getVideoData() || {}) : {};
    const playerState = typeof player.getPlayerStateObject === 'function' ? (player.getPlayerStateObject() || {}) : {};
    const meta = navigator.mediaSession && navigator.mediaSession.metadata ? navigator.mediaSession.metadata : null;

    const videoId = videoData.video_id || '';
    if (!videoId) return empty;

    let title = String(videoData.title || (meta && meta.title) || textOfSelector('ytlr-watch-metadata ytlr-video-metadata-title') || textOfSelector('ytlr-video-title') || '');
    let channel = String(videoData.author || videoData.ownerChannelName || (meta && meta.artist) || textOfSelector('ytlr-watch-metadata ytlr-video-channel-name') || textOfSelector('ytlr-video-channel-name') || '');
    title = title.trim();
    channel = channel.trim();
    if (!title || !channel) return empty;

    const rawDuration = Number(video.duration);
    const isLive = playerState.isLive === true || rawDuration === Infinity;
    if (!isFinite(rawDuration) && !isLive) return empty;
    const durationMs = isLive ? 0 : Math.max(0, Math.round(rawDuration * 1000));
    if (!isLive && durationMs <= 0) return empty;

    let playing = !video.paused && !video.ended;
    if (playerState.isBuffering === true) playing = lastKnownPlaying;
    lastKnownPlaying = playing;

    return {
        videoId: videoId,
        title: title,
        channel: channel,
        positionMs: Math.max(0, Math.round((Number(video.currentTime) || 0) * 1000)),
        durationMs: durationMs,
        isLive: isLive,
        playing: playing
    };
}

export function getOptionsSnapshot() {
    return {
        enabled: configRead('enableDiscordRPC') !== false,
        applicationId: getConfiguredApplicationId(),
        activityName: String(configRead('discordActivityName') || 'youtube_unchanged'),
        customActivityName: String(configRead('discordCustomActivityName') || 'YouTube Unchanged on TV'),
        detailsTemplate: String(configRead('discordDetailsTemplate') || '{video.name}'),
        stateTemplate: String(configRead('discordStateTemplate') || '{channel.name}'),
        buttonLabel: String(configRead('discordButtonLabel') || 'Watch on YouTube'),
        showTimestamps: configRead('discordShowTimestamps') !== false,
        showButtons: configRead('discordShowButtons') !== false,
        hideWhenPaused: configRead('discordHideWhenPaused') !== false,
        animatedArtwork: configRead('discordAnimatedArtwork') === true,
        onlyWhenOnlineElsewhere: configRead('discordOnlyWhenOnlineElsewhere') !== false
    };
}

function optionsKey(options) {
    return JSON.stringify(options);
}

function sendPlaybackState(playback, profile, options, disabled) {
    const profileId = profile ? profile.id : null;
    const now = Date.now();
    const payload = {
        profileId: profileId,
        profileName: profile ? profile.name : '',
        videoId: playback.videoId,
        title: playback.title,
        channel: playback.channel,
        positionMs: playback.positionMs,
        durationMs: playback.durationMs,
        isLive: playback.isLive,
        playing: playback.playing,
        options: options
    };
    lastSent = {
        profileId: profileId,
        videoId: playback.videoId,
        title: playback.title,
        channel: playback.channel,
        playing: playback.playing,
        positionMs: playback.positionMs,
        sentAt: now,
        optionsKey: optionsKey(options),
        disabled: !!disabled
    };
    if (rpcMode === 'inline') {
        try {
            setInlineState(payload);
        } catch (err) {
            console.warn('YouTube Unchanged: Discord RPC inline state update failed:', err && err.message);
        }
        return;
    }
    serviceRequest('/discord/state', 'POST', payload).catch((err) => {
        console.warn('YouTube Unchanged: Discord RPC state update failed:', err && err.message);
    });
}

function tick() {
    if (!profileResolvedOnce || !window._yttv || !rpcMode) return;
    if (!forceDirty && document.hidden) return;
    const options = getOptionsSnapshot();

    if (!options.enabled) {
        if (lastSent && !lastSent.disabled) {
            sendPlaybackState(collectPlayback(), cachedProfile, options, true);
        }
        return;
    }

    const profileId = cachedProfile ? cachedProfile.id : null;
    const now = Date.now();
    const currentOptionsKey = optionsKey(options);

    // When no YouTube profile is signed in, only tell the service once (to clear
    // any previous profile's presence). No need to touch the video DOM every tick.
    if (!profileId) {
        if (lastSent && lastSent.profileId === null && !lastSent.disabled && lastSent.optionsKey === currentOptionsKey && !forceDirty) return;
        forceDirty = false;
        sendPlaybackState({ videoId: '', title: '', channel: '', positionMs: 0, durationMs: 0, isLive: false, playing: false }, null, options, false);
        return;
    }

    const playback = collectPlayback();
    let shouldSend = forceDirty || !lastSent || lastSent.disabled;

    if (!shouldSend) {
        if (lastSent.profileId !== profileId ||
            lastSent.videoId !== playback.videoId ||
            lastSent.playing !== playback.playing ||
            lastSent.title !== playback.title ||
            lastSent.channel !== playback.channel ||
            lastSent.optionsKey !== currentOptionsKey) {
            shouldSend = true;
        } else if (playback.playing && playback.videoId && lastSent.playing && lastSent.videoId === playback.videoId) {
            const expected = lastSent.positionMs + (now - lastSent.sentAt);
            if (Math.abs(playback.positionMs - expected) > 2500) shouldSend = true;
        }
    }

    if (shouldSend) {
        forceDirty = false;
        sendPlaybackState(playback, cachedProfile, options, false);
    }
}

function scheduleQuickPublish(delay) {
    if (quickTimer) return;
    quickTimer = setTimeout(() => {
        quickTimer = null;
        tick();
    }, typeof delay === 'number' ? delay : 100);
}

export function forcePublish() {
    forceDirty = true;
    scheduleQuickPublish(60);
}

function sendPageHideState() {
    try {
        if (!cachedProfile) return;
        const options = getOptionsSnapshot();
        if (!options.enabled) return;
        if (rpcMode === 'inline') {
            pageHideInline();
            return;
        }
        const payload = {
            profileId: cachedProfile.id,
            profileName: cachedProfile.name || '',
            videoId: '',
            title: '',
            channel: '',
            positionMs: 0,
            durationMs: 0,
            isLive: false,
            playing: false,
            options: options
        };
        const body = JSON.stringify(payload);
        if (navigator.sendBeacon) {
            // text/plain avoids a CORS preflight for sendBeacon; the service parses JSON anyway.
            navigator.sendBeacon(getServiceBase() + '/discord/state', new Blob([body], { type: 'text/plain' }));
        }
    } catch (e) { }
}

function onConfigChange(event) {
    if (event && event.detail && DISCORD_CONFIG_KEYS.indexOf(event.detail.key) !== -1) {
        forcePublish();
    }
}

function onMediaEvent(event) {
    if (!event || !event.target || event.target.tagName !== 'VIDEO') return;
    if (event.type === 'timeupdate') return; // handled by the periodic tick (seek detection)
    scheduleQuickPublish(event.type === 'loadedmetadata' || event.type === 'durationchange' ? 200 : 80);
}

function refreshProfileInBackground() {
    if (document.hidden) return;
    refreshProfile(true).then((profile) => {
        const newId = profile ? profile.id : null;
        if (!lastSent || lastSent.profileId !== newId) forcePublish();
    });
}

export function startDiscordRPC() {
    if (started) return;
    started = true;

    // Complete a Discord OAuth redirect if this page load is the callback.
    handleAuthCallback().then((result) => {
        if (result && result.handled) {
            if (result.success) {
                console.info('YouTube Unchanged: Discord connected as ' + result.username);
                forcePublish();
            } else {
                console.warn('YouTube Unchanged: Discord login failed:', result.error);
            }
        }
    });

    resolveRpcMode().then((mode) => {
        if (mode === 'inline') console.info('YouTube Unchanged: Discord RPC running in in-page mode');
        forcePublish();
    });

    configChangeEmitter.addEventListener('configChange', onConfigChange);
    const mediaEvents = ['play', 'playing', 'pause', 'ended', 'loadedmetadata', 'durationchange', 'seeking', 'seeked', 'emptied'];
    mediaEvents.forEach((type) => document.addEventListener(type, onMediaEvent, true));
    window.addEventListener('pagehide', sendPageHideState);
    window.addEventListener('beforeunload', sendPageHideState);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            refreshProfileInBackground();
            scheduleQuickPublish(100);
        } else {
            // Leaving the app (home screen, app switch) must remove the Discord session promptly.
            sendPageHideState();
        }
    });

    refreshProfile(true).then(() => scheduleQuickPublish(100));
    if (monitorTimer) clearInterval(monitorTimer);
    // 1s is plenty for seek detection (2.5s tolerance) and keeps idle CPU/DOM work low.
    monitorTimer = setInterval(tick, 1000);
    if (profilePollTimer) clearInterval(profilePollTimer);
    // Cheap identity check; the account-list request is skipped unless the profile changes.
    profilePollTimer = setInterval(refreshProfileInBackground, 12000);
}

// Convenience for the UI.
export function getProfileAndStatus() {
    return refreshProfile(true, true).then((profile) => {
        if (!profile) return { profile: null, status: null };
        return getStatus(profile.id).then((status) => ({ profile: profile, status: status }));
    });
}

export { validApplicationId };


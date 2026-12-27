/*
 * In-page Discord Rich Presence transport for the Android TV / Mi Box S build
 * (TizenTube Cobalt), where no local Node service is available.
 *
 * Everything runs inside the YouTube TV page:
 *  - OAuth2 Authorization Code + PKCE with redirect URI https://www.youtube.com/tv
 *  - Discord tokens are stored in this app's localStorage
 *  - Discord Gateway WebSocket connection is managed directly from the page
 *  - Presence payloads are identical to the local-service backend.
 */

import sha256 from '../tiny-sha256.js';

const INLINE_REDIRECT_URI = 'https://www.youtube.com/tv';
const QR_HELPER_URL = 'https://batch-data.github.io/ytu/oauth.html';
const RELAY_BASE = 'https://ntfy.sh';
const ACCOUNTS_KEY = 'ytaf-discord-rpc-accounts-v1';
const PENDING_KEY = 'ytaf-discord-rpc-pending-v1';
const DISCORD_API = 'https://discord.com/api/v10';
const AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
const TOKEN_URL = DISCORD_API + '/oauth2/token';
const REVOKE_URL = DISCORD_API + '/oauth2/token/revoke';
const GATEWAY_BASE_URL = 'wss://gateway.discord.gg';
const GATEWAY_QUERY = '/?v=10&encoding=json';
const OAUTH_SCOPES = 'openid sdk.social_layer_presence';
const USER_AGENT = 'YouTubeUnchanged/1.0';
const DEFAULT_ACTIVITY_NAME = 'YouTube Unchanged on TV';

const REFRESH_BEFORE_EXPIRY_MS = 24 * 60 * 60 * 1000;
const MIN_UPDATE_INTERVAL_MS = 5000;
const MAX_ACTIVITY_TEXT = 128;
const MAX_BUTTON_LABEL = 32;
const MAX_CACHED_ARTWORK = 64;
const PENDING_AUTH_TTL_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10000;

const OPCODE_DISPATCH = 0;
const OPCODE_HEARTBEAT = 1;
const OPCODE_IDENTIFY = 2;
const OPCODE_PRESENCE_UPDATE = 3;
const OPCODE_RESUME = 6;
const OPCODE_RECONNECT = 7;
const OPCODE_INVALID_SESSION = 9;
const OPCODE_HELLO = 10;
const OPCODE_HEARTBEAT_ACK = 11;

const CLOSE_NORMAL = 1000;
const CLOSE_AUTHENTICATION_FAILED = 4004;
const CLOSE_INVALID_SEQUENCE = 4007;
const CLOSE_SESSION_TIMED_OUT = 4009;
const CLOSE_FATAL_FIRST = 4010;
const CLOSE_FATAL_LAST = 4014;
const RECONNECT_MIN_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 60000;
const RECONNECT_MAX_DOUBLINGS = 6;
const INVALID_SESSION_DELAY_MS = 2000;

function logDebug(message) {
    try { console.log('[DiscordRPC-inline] ' + message); } catch (e) { }
}

function trimText(value) {
    return typeof value === 'string' ? value.replace(/^\s+|\s+$/g, '') : '';
}

function asString(value) { return typeof value === 'string' ? value : ''; }
function asNumber(value, fallback) { const n = Number(value); return isFinite(n) ? n : fallback; }
function safeParse(text) { try { return JSON.parse(text); } catch (e) { return null; } }

function loadAccounts() {
    try {
        const parsed = safeParse(window.localStorage.getItem(ACCOUNTS_KEY));
        if (parsed && typeof parsed === 'object') return parsed;
    } catch (e) { }
    return {};
}

function saveAccounts(accounts) {
    try { window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts)); } catch (e) { }
}

function loadPending() {
    try {
        const parsed = safeParse(window.localStorage.getItem(PENDING_KEY));
        if (parsed && typeof parsed === 'object') return parsed;
    } catch (e) { }
    return null;
}

function savePending(pending) {
    try {
        if (pending) window.localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
        else window.localStorage.removeItem(PENDING_KEY);
    } catch (e) { }
}

function base64UrlFromBytes(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBase64Url(byteCount) {
    const bytes = new Uint8Array(byteCount);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return base64UrlFromBytes(bytes);
}

function sha256Challenge(verifier) {
    const hex = sha256(verifier);
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    return base64UrlFromBytes(bytes);
}

function encodeForm(params) {
    const parts = [];
    for (const key in params) {
        if (Object.prototype.hasOwnProperty.call(params, key)) {
            parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(params[key])));
        }
    }
    return parts.join('&');
}

function fetchJson(url, options, timeoutMs) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('timeout'));
        }, timeoutMs || REQUEST_TIMEOUT_MS);
        fetch(url, options).then((response) => {
            return response.text().then((text) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve({ status: response.status, text: text, json: safeParse(text) });
            });
        }).catch((err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
        });
    });
}

function userName(account) {
    if (!account || !account.user) return '';
    return trimText(account.user.globalName) || trimText(account.user.username) || '';
}

function renderTemplate(template, track) {
    const text = typeof template === 'string' && trimText(template) ? template : '{video.name}';
    return text
        .replace(/\{video\.name\}/g, track.title)
        .replace(/\{song\.name\}/g, track.title)
        .replace(/\{channel\.name\}/g, track.channel)
        .replace(/\{artist\.name\}/g, track.channel);
}

function truncate(text, maxLength) {
    return text.length <= maxLength ? text : text.substring(0, maxLength);
}

/* ---------------------------------------------------------------------------
 * OAuth
 * ------------------------------------------------------------------------- */

export function startAuthorization(profileId, profileName, clientId) {
    return new Promise((resolve) => {
        const state = randomBase64Url(16);
        const verifier = randomBase64Url(32);
        savePending({
            state: state,
            verifier: verifier,
            profileId: profileId,
            profileName: profileName || '',
            clientId: clientId,
            redirectUri: INLINE_REDIRECT_URI,
            createdAt: Date.now()
        });
        const url = AUTHORIZE_URL + '?' + encodeForm({
            client_id: clientId,
            response_type: 'code',
            redirect_uri: INLINE_REDIRECT_URI,
            scope: OAUTH_SCOPES,
            state: state,
            code_challenge: sha256Challenge(verifier),
            code_challenge_method: 'S256'
        });
        resolve(url);
    });
}

function cleanCallbackUrl() {
    try {
        const url = new URL(window.location.href);
        ['code', 'state', 'error', 'error_description', 'iss'].forEach((key) => url.searchParams.delete(key));
        const clean = url.pathname + (url.searchParams.toString() ? ('?' + url.searchParams.toString()) : '') + url.hash;
        window.history.replaceState(null, '', clean);
    } catch (e) { }
}

function storeLinkedAccount(pending, tokens, user) {
    const accounts = loadAccounts();
    accounts[pending.profileId] = {
        profileId: pending.profileId,
        profileName: pending.profileName || '',
        clientId: pending.clientId,
        updatedAt: Date.now(),
        token: {
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token,
            expiresAt: Date.now() + asNumber(tokens.expires_in, 604800) * 1000,
            tokenType: tokens.token_type || 'Bearer',
            scope: tokens.scope || ''
        },
        user: user || { id: '', username: '', globalName: '' }
    };
    saveAccounts(accounts);
}

function exchangeCode(code, pending) {
    const form = encodeForm({
        client_id: pending.clientId,
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: pending.redirectUri || INLINE_REDIRECT_URI,
        code_verifier: pending.verifier
    });
    return fetchJson(TOKEN_URL, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form
    }).then((result) => {
        if (result.status !== 200 || !result.json || !result.json.access_token || !result.json.refresh_token) {
            throw new Error('Discord login failed (HTTP ' + result.status + ')');
        }
        const tokens = result.json;
        return fetchJson(DISCORD_API + '/users/@me', {
            method: 'GET',
            credentials: 'omit',
            headers: { 'Authorization': 'Bearer ' + tokens.access_token }
        }).then((userResult) => {
            let user = { id: '', username: '', globalName: '' };
            if (userResult.status === 200 && userResult.json) {
                user = {
                    id: asString(userResult.json.id),
                    username: asString(userResult.json.username),
                    globalName: asString(userResult.json.global_name)
                };
            }
            storeLinkedAccount(pending, tokens, user);
            if (inline.profileId === pending.profileId) {
                disconnectGateway();
                resetArtworkCaches();
            }
            return { username: userName({ user: user }) || 'Discord', profileId: pending.profileId };
        });
    });
}

/**
 * Called once at page startup. If the current URL is a Discord OAuth redirect,
 * completes the login, cleans the URL and resolves { handled, success, ... }.
 */
export function handleAuthCallback() {
    let code = '';
    let state = '';
    let error = '';
    try {
        const params = new URLSearchParams(window.location.search);
        code = params.get('code') || '';
        state = params.get('state') || '';
        error = params.get('error') || '';
    } catch (e) {
        return Promise.resolve({ handled: false });
    }
    const pending = loadPending();
    if (!pending || !state || pending.state !== state) return Promise.resolve({ handled: false });
    if (!code && !error) return Promise.resolve({ handled: false });

    cleanCallbackUrl();
    savePending(null);

    if (Date.now() - asNumber(pending.createdAt, 0) > PENDING_AUTH_TTL_MS) {
        return Promise.resolve({ handled: true, success: false, error: 'Discord login expired' });
    }
    if (error) {
        return Promise.resolve({ handled: true, success: false, error: error });
    }
    return exchangeCode(code, pending).then((result) => {
        inlinePromiseRefresh();
        return { handled: true, success: true, username: result.username, profileId: result.profileId };
    }).catch((err) => {
        return { handled: true, success: false, error: err && err.message ? err.message : 'Discord login failed' };
    });
}

function inlinePromiseRefresh() {
    // Placeholder for symmetry; state updates will refresh the presence automatically.
}

export function getInlineRedirectUri() {
    return QR_HELPER_URL;
}

/**
 * Starts the second-screen (phone QR) OAuth flow. The TV keeps the PKCE verifier;
 * the helper page on GitHub Pages only relays the one-time authorization code via
 * a random ntfy.sh topic.
 */
export function beginQrAuthorization(profileId, profileName, clientId) {
    return new Promise((resolve) => {
        const state = randomBase64Url(16);
        const verifier = randomBase64Url(32);
        const challenge = sha256Challenge(verifier);
        savePending({
            state: state,
            verifier: verifier,
            profileId: profileId,
            profileName: profileName || '',
            clientId: clientId,
            challenge: challenge,
            redirectUri: QR_HELPER_URL,
            createdAt: Date.now()
        });
        const qrUrl = QR_HELPER_URL + '?' + encodeForm({
            state: state,
            challenge: challenge,
            client_id: clientId
        });
        resolve({ qrUrl: qrUrl, state: state });
    });
}

function relayTopic(state) {
    return 'ytu-discord-' + state;
}

export function pollQrAuthorization(state) {
    return new Promise((resolve) => {
        const pending = loadPending();
        if (!pending || pending.state !== state) return resolve({ status: 'expired' });
        if (Date.now() - asNumber(pending.createdAt, 0) > PENDING_AUTH_TTL_MS) {
            savePending(null);
            return resolve({ status: 'expired' });
        }
        fetchJson(RELAY_BASE + '/' + relayTopic(state) + '/json?poll=1&since=all', {
            method: 'GET',
            credentials: 'omit',
            cache: 'no-store'
        }).then((result) => {
            if (result.status !== 200 || !result.text) return resolve({ status: 'pending' });
            const lines = result.text.split('\n');
            let message = null;
            for (let i = lines.length - 1; i >= 0; i--) {
                const line = lines[i].replace(/^\s+|\s+$/g, '');
                if (!line) continue;
                const obj = safeParse(line);
                if (obj && obj.event === 'message' && obj.message) {
                    message = String(obj.message);
                    break;
                }
            }
            if (!message) return resolve({ status: 'pending' });
            if (message.indexOf('ERR:') === 0) {
                savePending(null);
                return resolve({ status: 'error', error: message.substring(4) || 'access_denied' });
            }
            const latest = loadPending();
            if (!latest || latest.state !== state) return resolve({ status: 'expired' });
            savePending(null);
            exchangeCode(message, latest).then((info) => {
                resolve({ status: 'success', username: info.username, profileId: info.profileId });
            }).catch((err) => {
                resolve({ status: 'error', error: err && err.message ? err.message : 'Discord login failed' });
            });
        }).catch(() => resolve({ status: 'pending' }));
    });
}

/* ---------------------------------------------------------------------------
 * Gateway
 * ------------------------------------------------------------------------- */

function InlineGateway(listener) {
    this.listener = listener || {};
    this.socket = null;
    this.ready = false;
    this.token = null;
    this.sessionId = null;
    this.resumeUrl = null;
    this.sequence = 0;
    this.preferredStatus = 'online';
    this.otherSessionStatus = null;
    this.otherSessionClient = null;
    this.otherSessionOs = null;
    this.activeIdentifyClient = null;
    this.ownSessionIds = new Set();
    this.onlyWhenOnlineElsewhere = true;
    this.heartbeatAck = true;
    this.heartbeatFirstTimer = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.failedConnects = 0;
    this.refused = false;
}

InlineGateway.prototype.isReady = function () { return this.ready; };
InlineGateway.prototype.isConnected = function () { return !!(this.socket || this.reconnectTimer); };
InlineGateway.prototype.setOnlyWhenOnlineElsewhere = function (value) {
    this.onlyWhenOnlineElsewhere = value !== false;
};
InlineGateway.prototype.getStatus = function () {
    if (!this.onlyWhenOnlineElsewhere) return this.preferredStatus || 'online';
    if (!this.preferredStatus || this.preferredStatus === 'invisible') return 'invisible';
    if (!this.otherSessionStatus) return 'invisible';
    return this.otherSessionStatus;
};

InlineGateway.prototype.connect = function (token) {
    if (token !== this.token) {
        this.disconnect();
        this.token = token;
    }
    if (this.refused || this.socket || this.reconnectTimer) return;
    const resume = !!(this.sessionId && this.resumeUrl);
    const base = resume ? this.resumeUrl : GATEWAY_BASE_URL;
    const self = this;
    let ws;
    try {
        ws = new WebSocket(base + GATEWAY_QUERY);
    } catch (e) {
        this.handleConnectionLost(4006);
        return;
    }
    this.socket = ws;
    ws.onopen = function () { logDebug('Gateway connected'); };
    ws.onmessage = function (event) {
        if (self.socket === ws) self.handleMessage(event.data);
    };
    ws.onclose = function (event) {
        if (self.socket === ws) {
            self.socket = null;
            self.handleConnectionLost(event && event.code ? event.code : 4006);
        }
    };
    ws.onerror = function () { };
};

InlineGateway.prototype.disconnect = function () {
    this.cancelReconnect();
    this.cancelHeartbeat();
    this.token = null;
    this.sessionId = null;
    this.resumeUrl = null;
    this.sequence = 0;
    this.preferredStatus = 'online';
    this.otherSessionStatus = null;
    this.otherSessionClient = null;
    this.otherSessionOs = null;
    this.activeIdentifyClient = null;
    this.ownSessionIds = new Set();
    this.failedConnects = 0;
    this.refused = false;
    this.ready = false;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
        try { socket.close(CLOSE_NORMAL); } catch (e) { }
    }
};

InlineGateway.prototype.sendRaw = function (payload) {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return false;
    try { socket.send(payload); return true; } catch (e) { return false; }
};

InlineGateway.prototype.send = function (payload) {
    return !!(this.ready && this.sendRaw(payload));
};

InlineGateway.prototype.sendOpcode = function (opcode, data) {
    this.sendRaw(JSON.stringify({ op: opcode, d: data }));
};

InlineGateway.prototype.handleMessage = function (text) {
    const message = safeParse(text);
    if (!message) return;
    if (typeof message.s === 'number') this.sequence = message.s;
    switch (message.op) {
        case OPCODE_HELLO:
            if (message.d) this.startHeartbeat(asNumber(message.d.heartbeat_interval, 41250));
            if (this.sessionId) this.sendResume(); else this.sendIdentify();
            break;
        case OPCODE_HEARTBEAT_ACK:
            this.heartbeatAck = true;
            break;
        case OPCODE_HEARTBEAT:
            this.sendHeartbeat();
            break;
        case OPCODE_DISPATCH:
            this.handleDispatch(message.t, message.d);
            break;
        case OPCODE_RECONNECT:
            this.reconnectNow();
            break;
        case OPCODE_INVALID_SESSION:
            if (message.d !== true) { this.sessionId = null; this.resumeUrl = null; }
            this.closeSocket();
            this.scheduleReconnect(INVALID_SESSION_DELAY_MS);
            break;
        default:
            break;
    }
};

InlineGateway.prototype.handleDispatch = function (type, data) {
    if (type === 'SESSIONS_REPLACE') {
        const changed = this.updateSessions(data);
        if (this.maybeSwitchIdentity()) return;
        if (changed && this.listener.onStatusChanged) this.listener.onStatusChanged();
        return;
    }
    if (type === 'USER_SETTINGS_UPDATE') {
        if (data && this.updateStatus(data) && this.listener.onStatusChanged) this.listener.onStatusChanged();
        return;
    }
    if (type === 'READY' && data) {
        this.sessionId = data.session_id || null;
        if (this.sessionId) this.ownSessionIds.add(this.sessionId);
        this.resumeUrl = data.resume_gateway_url || null;
        this.otherSessionStatus = null;
        this.otherSessionClient = null;
        this.otherSessionOs = null;
        if (data.user_settings) this.updateStatus(data.user_settings);
        if (Array.isArray(data.sessions)) this.updateSessions(data.sessions);
        if (this.maybeSwitchIdentity()) return;
    } else if (type !== 'RESUMED') {
        return;
    }
    this.ready = true;
    this.failedConnects = 0;
    if (this.listener.onReady) this.listener.onReady();
};

InlineGateway.prototype.updateStatus = function (settings) {
    const newStatus = settings && settings.status;
    if (!newStatus || newStatus === this.preferredStatus) return false;
    if (newStatus === 'online' || newStatus === 'idle' || newStatus === 'dnd' || newStatus === 'invisible') {
        this.preferredStatus = newStatus;
        return true;
    }
    return false;
};

function gatewayStatusRank(status) {
    if (status === 'online') return 3;
    if (status === 'dnd') return 2;
    if (status === 'idle') return 1;
    return 0;
}

InlineGateway.prototype.updateSessions = function (sessions) {
    if (!Array.isArray(sessions)) return false;
    let best = null;
    let bestClient = null;
    let bestOs = null;
    let bestRank = 0;
    for (let i = 0; i < sessions.length; i++) {
        const session = sessions[i];
        if (!session) continue;
        const sid = asString(session.session_id);
        if (!sid || sid === 'all') continue;
        if ((this.sessionId && sid === this.sessionId) || this.ownSessionIds.has(sid)) continue;
        const status = asString(session.status);
        const rank = gatewayStatusRank(status);
        if (rank > bestRank) {
            bestRank = rank;
            best = status;
            const ci = session.client_info || {};
            bestClient = asString(ci.client) || null;
            bestOs = asString(ci.os) || null;
        }
    }
    if (best === this.otherSessionStatus && bestClient === this.otherSessionClient && bestOs === this.otherSessionOs) return false;
    this.otherSessionStatus = best;
    this.otherSessionClient = bestClient;
    this.otherSessionOs = bestOs;
    return true;
};

function gatewayOsProp(os) {
    if (os === 'osx') return 'Mac OS X';
    if (os === 'windows') return 'Windows';
    if (os === 'linux') return 'Linux';
    if (os === 'ios') return 'iOS';
    if (os === 'android') return 'Android';
    if (os === 'playstation') return 'Playstation';
    if (os === 'xbox') return 'Xbox';
    return 'Unknown';
}

InlineGateway.prototype.mirrorProfile = function () {
    if (!this.otherSessionStatus) return null;
    const client = this.otherSessionClient || '';
    let os = this.otherSessionOs || '';
    if (client === 'desktop') {
        if (os !== 'osx' && os !== 'windows' && os !== 'linux') os = 'windows';
        return { client: 'desktop', os: os, propOs: gatewayOsProp(os), browser: 'Discord Client' };
    }
    if (client === 'mobile') {
        if (os === 'ios') return { client: 'mobile', os: 'ios', propOs: 'iOS', browser: 'Discord iOS' };
        return { client: 'mobile', os: 'android', propOs: 'Android', browser: 'Discord Android' };
    }
    if (client === 'vr') return { client: 'vr', os: 'android', propOs: 'Android', browser: 'Discord VR' };
    if (client === 'embedded') {
        if (!os) os = 'playstation';
        return { client: 'embedded', os: os, propOs: gatewayOsProp(os), browser: 'Discord Embedded' };
    }
    if (client === 'web') {
        if (!os) os = 'windows';
        return { client: 'web', os: os, propOs: gatewayOsProp(os), browser: 'Chrome' };
    }
    return null;
};

InlineGateway.prototype.identifyProfile = function () {
    return this.mirrorProfile() || { client: 'web', os: 'android', propOs: 'Android', browser: 'YouTube Unchanged' };
};

InlineGateway.prototype.restartForIdentity = function () {
    this.cancelHeartbeat();
    this.cancelReconnect();
    this.ready = false;
    this.sessionId = null;
    this.resumeUrl = null;
    this.sequence = 0;
    const old = this.socket;
    this.socket = null;
    if (old) { try { old.close(CLOSE_NORMAL); } catch (e) { } }
    const token = this.token;
    if (token) this.connect(token);
};

InlineGateway.prototype.maybeSwitchIdentity = function () {
    const mirror = this.mirrorProfile();
    if (!mirror) return false;
    if (mirror.client === this.activeIdentifyClient) return false;
    if (!this.token || !this.socket) return false;
    this.restartForIdentity();
    return true;
};

InlineGateway.prototype.sendHeartbeat = function () {
    this.heartbeatAck = false;
    this.sendOpcode(OPCODE_HEARTBEAT, this.sequence > 0 ? this.sequence : null);
};

InlineGateway.prototype.sendIdentify = function () {
    const profile = this.identifyProfile();
    this.activeIdentifyClient = profile.client;
    this.sendOpcode(OPCODE_IDENTIFY, {
        token: this.token,
        intents: 0,
        properties: { os: profile.propOs, browser: profile.browser, device: 'YouTube Unchanged' },
        compress: false
    });
};

InlineGateway.prototype.sendResume = function () {
    this.sendOpcode(OPCODE_RESUME, { token: this.token, session_id: this.sessionId, seq: this.sequence });
};

InlineGateway.prototype.startHeartbeat = function (intervalMs) {
    this.cancelHeartbeat();
    this.heartbeatAck = true;
    const self = this;
    const firstDelay = Math.floor(Math.random() * intervalMs);
    this.heartbeatFirstTimer = setTimeout(() => {
        self.heartbeatFirstTimer = null;
        if (!self.socket) return;
        self.sendHeartbeat();
        self.heartbeatTimer = setInterval(() => {
            if (!self.socket) return;
            if (!self.heartbeatAck) { self.reconnectNow(); return; }
            self.sendHeartbeat();
        }, intervalMs);
    }, firstDelay);
};

InlineGateway.prototype.cancelHeartbeat = function () {
    if (this.heartbeatFirstTimer) { clearTimeout(this.heartbeatFirstTimer); this.heartbeatFirstTimer = null; }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    this.heartbeatAck = true;
};

InlineGateway.prototype.cancelReconnect = function () {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
};

InlineGateway.prototype.closeSocket = function () {
    this.ready = false;
    this.cancelHeartbeat();
    const socket = this.socket;
    this.socket = null;
    if (socket) { try { socket.close(CLOSE_NORMAL); } catch (e) { } }
};

InlineGateway.prototype.reconnectNow = function () {
    this.closeSocket();
    this.scheduleReconnect(0);
};

InlineGateway.prototype.scheduleReconnect = function (delayMs) {
    this.cancelReconnect();
    const self = this;
    this.reconnectTimer = setTimeout(() => {
        self.reconnectTimer = null;
        const token = self.token;
        if (token) self.connect(token);
    }, delayMs);
};

InlineGateway.prototype.handleConnectionLost = function (code) {
    logDebug('Gateway closed with code ' + code);
    this.ready = false;
    this.cancelHeartbeat();
    if (code === CLOSE_AUTHENTICATION_FAILED || (code >= CLOSE_FATAL_FIRST && code <= CLOSE_FATAL_LAST)) {
        this.sessionId = null;
        this.resumeUrl = null;
        this.refused = true;
        if (code === CLOSE_AUTHENTICATION_FAILED && this.listener.onAuthenticationFailed) this.listener.onAuthenticationFailed();
        return;
    }
    if (code === CLOSE_INVALID_SEQUENCE || code === CLOSE_SESSION_TIMED_OUT) {
        this.sessionId = null;
        this.resumeUrl = null;
    }
    const doublings = Math.min(this.failedConnects++, RECONNECT_MAX_DOUBLINGS);
    this.scheduleReconnect(Math.min(RECONNECT_MIN_DELAY_MS * Math.pow(2, doublings), RECONNECT_MAX_DELAY_MS));
};

/* ---------------------------------------------------------------------------
 * Token handling + presence manager
 * ------------------------------------------------------------------------- */

const inline = {
    profileId: null,
    state: null,
    options: {},
    authToken: null,
    gateway: null,
    gatewayToken: null,
    refreshedAfterRefusal: false,
    pendingTimer: null,
    lastUpdateAtMs: 0,
    lastPayload: null,
    tokenRefresh: null,
    artworkAssets: {},
    artworkFailed: {},
    artworkAssetCount: 0,
    artworkLookupVideoId: null,
    context: 0
};

function accountFor(profileId) {
    if (!profileId) return null;
    const account = loadAccounts()[profileId];
    if (!account || !account.token || !account.token.refreshToken) return null;
    return account;
}

export function getInlineStatus(profileId) {
    const accounts = loadAccounts();
    const account = profileId ? accounts[profileId] : null;
    const response = {
        service: 'ok',
        mode: 'inline',
        redirectUri: INLINE_REDIRECT_URI,
        profileId: profileId || null,
        connected: !!(account && account.token && account.token.refreshToken),
        gatewayReady: !!(inline.gateway && inline.gateway.isReady()),
        activeProfileId: inline.profileId
    };
    if (response.connected) {
        response.username = userName(account);
        response.discordId = account.user && account.user.id || '';
        response.profileName = account.profileName || '';
        response.linkedAt = account.updatedAt || 0;
    }
    return response;
}

export function logoutInline(profileId) {
    return new Promise((resolve) => {
        const accounts = loadAccounts();
        const account = profileId ? accounts[profileId] : null;
        if (account) {
            delete accounts[profileId];
            saveAccounts(accounts);
            if (inline.profileId === profileId) {
                disconnectGateway();
                resetArtworkCaches();
                inline.context++;
            }
            const refreshToken = account.token && account.token.refreshToken;
            if (refreshToken && account.clientId) {
                fetch(REVOKE_URL, {
                    method: 'POST',
                    credentials: 'omit',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: encodeForm({ token: refreshToken, token_type_hint: 'refresh_token', client_id: account.clientId })
                }).catch(() => { });
            }
        }
        resolve({ ok: true, connected: false });
    });
}

function getAccessToken(profileId, force) {
    return new Promise((resolve, reject) => {
        const accounts = loadAccounts();
        const account = accounts[profileId];
        if (!account || !account.token || !account.token.refreshToken) {
            reject(new Error('not_logged_in'));
            return;
        }
        const now = Date.now();
        if (!force && account.token.accessToken && now < account.token.expiresAt - REFRESH_BEFORE_EXPIRY_MS) {
            resolve(account.token.accessToken);
            return;
        }
        if (inline.tokenRefresh && inline.tokenRefresh.profileId === profileId) {
            inline.tokenRefresh.callbacks.push({ resolve: resolve, reject: reject });
            return;
        }
        const refreshState = { profileId: profileId, callbacks: [{ resolve: resolve, reject: reject }] };
        inline.tokenRefresh = refreshState;
        function finish(err, token) {
            if (inline.tokenRefresh === refreshState) inline.tokenRefresh = null;
            const callbacks = refreshState.callbacks.slice();
            refreshState.callbacks = [];
            callbacks.forEach((cb) => { if (err) cb.reject(err); else cb.resolve(token); });
        }
        if (!account.clientId) { finish(new Error('missing_client_id')); return; }
        fetchJson(TOKEN_URL, {
            method: 'POST',
            credentials: 'omit',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: encodeForm({
                client_id: account.clientId,
                grant_type: 'refresh_token',
                refresh_token: account.token.refreshToken
            })
        }).then((result) => {
            if (result.status === 200 && result.json && result.json.access_token) {
                const latestAccounts = loadAccounts();
                const latest = latestAccounts[profileId];
                if (latest) {
                    latest.token.accessToken = result.json.access_token;
                    if (result.json.refresh_token) latest.token.refreshToken = result.json.refresh_token;
                    latest.token.expiresAt = Date.now() + asNumber(result.json.expires_in, 604800) * 1000;
                    latest.token.tokenType = result.json.token_type || 'Bearer';
                    latest.token.scope = result.json.scope || latest.token.scope || '';
                    saveAccounts(latestAccounts);
                    finish(null, latest.token.accessToken);
                } else {
                    finish(new Error('not_logged_in'));
                }
                return;
            }
            const invalidGrant = result.status === 400 && result.text.indexOf('invalid_grant') !== -1;
            if (invalidGrant) {
                const latestAccounts = loadAccounts();
                delete latestAccounts[profileId];
                saveAccounts(latestAccounts);
                if (inline.profileId === profileId) disconnectGateway();
                finish(new Error('invalid_grant'));
                return;
            }
            if (account.token.accessToken && Date.now() < account.token.expiresAt) finish(null, account.token.accessToken);
            else finish(new Error('token_refresh_failed'));
        }).catch((err) => {
            if (account.token.accessToken && Date.now() < account.token.expiresAt) finish(null, account.token.accessToken);
            else finish(err || new Error('token_refresh_failed'));
        });
    });
}

function cancelPendingUpdate() {
    if (inline.pendingTimer) { clearTimeout(inline.pendingTimer); inline.pendingTimer = null; }
}

function resetArtworkCaches() {
    inline.artworkAssets = {};
    inline.artworkFailed = {};
    inline.artworkLookupVideoId = null;
    inline.artworkAssetCount = 0;
}

function disconnectGateway() {
    cancelPendingUpdate();
    inline.authToken = null;
    inline.gatewayToken = null;
    inline.refreshedAfterRefusal = false;
    inline.lastPayload = null;
    inline.lastUpdateAtMs = 0;
    const gateway = inline.gateway;
    inline.gateway = null;
    if (gateway) gateway.disconnect();
}

function switchProfile(profileId, profileName) {
    if (inline.profileId === profileId) return;
    disconnectGateway();
    resetArtworkCaches();
    inline.context++;
    inline.profileId = profileId || null;
    inline.state = null;
    inline.tokenRefresh = null;
}

function ensureGateway(authToken) {
    if (inline.gateway) {
        if (inline.gatewayToken === authToken) {
            if (!inline.gateway.isConnected()) inline.gateway.connect(authToken);
            return;
        }
        const oldGateway = inline.gateway;
        inline.gateway = null;
        inline.gatewayToken = null;
        oldGateway.disconnect();
    }
    const gateway = new InlineGateway({
        onReady: function () {
            inline.refreshedAfterRefusal = false;
            cancelPendingUpdate();
            inline.lastPayload = null;
            inline.lastUpdateAtMs = 0;
            requestUpdate();
        },
        onAuthenticationFailed: function () {
            if (inline.refreshedAfterRefusal) return;
            inline.refreshedAfterRefusal = true;
            inline.authToken = null;
            const profileId = inline.profileId;
            if (!profileId) return;
            getAccessToken(profileId, true).then((token) => {
                if (inline.profileId !== profileId) return;
                inline.authToken = token;
                ensureGateway('Bearer ' + token);
                requestUpdate();
            }).catch(() => { disconnectGateway(); });
        },
        onStatusChanged: function () { requestUpdate(); }
    });
    inline.gateway = gateway;
    inline.gatewayToken = authToken;
    gateway.setOnlyWhenOnlineElsewhere(inline.options.onlyWhenOnlineElsewhere !== false);
    gateway.connect(authToken);
}

function requestUpdate() {
    if (inline.pendingTimer) return;
    const delay = Math.max(0, inline.lastUpdateAtMs + MIN_UPDATE_INTERVAL_MS - Date.now());
    inline.pendingTimer = setTimeout(() => {
        inline.pendingTimer = null;
        updatePresence();
    }, delay);
}

function buildTrack() {
    const state = inline.state;
    if (!state) return null;
    const title = trimText(state.title);
    const channel = trimText(state.channel);
    const videoId = trimText(state.videoId);
    if (!title || !channel || !videoId) return null;
    return {
        title: title,
        channel: channel,
        videoId: videoId,
        durationMs: state.isLive ? 0 : Math.max(0, asNumber(state.durationMs, 0)),
        playing: !!state.playing,
        startTimeMs: Date.now() - Math.max(0, asNumber(state.positionMs, 0))
    };
}

function resolveActivityName(track) {
    const options = inline.options || {};
    const kind = options.activityName || 'youtube_unchanged';
    let name = '';
    if (kind === 'youtube') name = 'YouTube';
    else if (kind === 'youtube_unchanged_short') name = 'YouTube Unchanged';
    else if (kind === 'channel') name = track.channel;
    else if (kind === 'title') name = track.title;
    else if (kind === 'custom') name = renderTemplate(options.customActivityName || DEFAULT_ACTIVITY_NAME, track);
    else name = DEFAULT_ACTIVITY_NAME;
    name = trimText(name);
    return truncate(name || DEFAULT_ACTIVITY_NAME, MAX_ACTIVITY_TEXT);
}

function buildActivity(track, imageKey) {
    const options = inline.options || {};
    const videoUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(track.videoId);
    const activity = {
        name: resolveActivityName(track),
        type: 3,
        details_url: videoUrl
    };
    const details = trimText(renderTemplate(options.detailsTemplate || '{video.name}', track));
    if (details) activity.details = truncate(details, MAX_ACTIVITY_TEXT);
    const stateText = trimText(renderTemplate(options.stateTemplate || '{channel.name}', track));
    if (stateText) activity.state = truncate(stateText, MAX_ACTIVITY_TEXT);
    if (track.playing && options.showTimestamps !== false) {
        activity.timestamps = { start: track.startTimeMs };
        if (track.durationMs > 0) activity.timestamps.end = track.startTimeMs + track.durationMs;
    }
    if (imageKey) activity.assets = { large_image: imageKey };
    if (options.showButtons !== false) {
        const label = truncate(trimText(options.buttonLabel) || 'Watch on YouTube', MAX_BUTTON_LABEL);
        activity.buttons = [label];
        activity.metadata = { button_urls: [videoUrl] };
    }
    return activity;
}

function presencePayload(activity, status) {
    return JSON.stringify({
        op: OPCODE_PRESENCE_UPDATE,
        d: { since: 0, activities: activity ? [activity] : [], status: status || 'online', afk: true }
    });
}

function sendPayload(gateway, payload) {
    if (!gateway || !gateway.isReady()) return false;
    if (payload === inline.lastPayload) return false;
    if (gateway.send(payload)) {
        inline.lastPayload = payload;
        inline.lastUpdateAtMs = Date.now();
        logDebug('Presence updated');
        return true;
    }
    return false;
}

function storeArtworkAsset(videoId, key) {
    if (!inline.artworkAssets[videoId]) inline.artworkAssetCount++;
    inline.artworkAssets[videoId] = key;
    if (inline.artworkAssetCount > MAX_CACHED_ARTWORK) {
        const keys = Object.keys(inline.artworkAssets);
        if (keys.length > MAX_CACHED_ARTWORK) {
            delete inline.artworkAssets[keys[0]];
            inline.artworkAssetCount = Math.max(0, inline.artworkAssetCount - 1);
        }
    }
}

function lookupExternalArtwork(videoId, token, clientId) {
    if (inline.artworkLookupVideoId || inline.artworkAssets[videoId] || inline.artworkFailed[videoId]) return;
    inline.artworkLookupVideoId = videoId;
    const lookupProfile = inline.profileId;
    const lookupContext = inline.context;
    fetchJson(DISCORD_API + '/applications/' + encodeURIComponent(clientId) + '/external-assets', {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: ['https://i.ytimg.com/vi/' + videoId + '/mqdefault.jpg'] })
    }).then((result) => {
        let assetKey = null;
        if (result.status === 200 && Array.isArray(result.json) && result.json.length) {
            const assetPath = asString(result.json[0] && result.json[0].external_asset_path);
            if (assetPath) assetKey = 'mp:' + assetPath;
        }
        if (inline.profileId !== lookupProfile || inline.context !== lookupContext || inline.artworkLookupVideoId !== videoId) return;
        if (assetKey) storeArtworkAsset(videoId, assetKey);
        else inline.artworkFailed[videoId] = true;
        inline.artworkLookupVideoId = null;
        requestUpdate();
    }).catch(() => {
        if (inline.profileId !== lookupProfile || inline.context !== lookupContext || inline.artworkLookupVideoId !== videoId) return;
        inline.artworkFailed[videoId] = true;
        inline.artworkLookupVideoId = null;
        requestUpdate();
    });
}

function updatePresence() {
    const profileId = inline.profileId;
    const account = accountFor(profileId);
    const options = inline.options || {};
    let gateway = inline.gateway;

    if (!profileId || !account || !options.enabled) {
        disconnectGateway();
        return;
    }

    const track = buildTrack();
    if (!track || (!track.playing && options.hideWhenPaused !== false)) {
        if (gateway && gateway.isReady()) sendPayload(gateway, presencePayload(null, gateway.getStatus()));
        else if (gateway && !track) disconnectGateway();
        return;
    }

    if (!inline.authToken) {
        getAccessToken(profileId, false).then((token) => {
            if (inline.profileId !== profileId) return;
            inline.authToken = token;
            ensureGateway('Bearer ' + token);
            requestUpdate();
        }).catch(() => { disconnectGateway(); });
        return;
    }

    ensureGateway('Bearer ' + inline.authToken);
    gateway = inline.gateway;
    if (!gateway || !gateway.isReady()) return;

    const videoId = track.videoId;
    let imageKey = inline.artworkAssets[videoId] || null;
    if (!imageKey && !inline.artworkFailed[videoId]) {
        if (inline.artworkLookupVideoId) return;
        lookupExternalArtwork(videoId, inline.authToken, account.clientId);
        return;
    }

    const activity = buildActivity(track, imageKey);
    sendPayload(gateway, presencePayload(activity, gateway.getStatus()));
}

/**
 * Same payload shape as POST /discord/state on the service backend.
 */
export function setInlineState(body) {
    const profileId = asString(body.profileId) || null;
    const rawOptions = body.options && typeof body.options === 'object' ? body.options : {};
    const options = {
        enabled: rawOptions.enabled !== false,
        applicationId: asString(rawOptions.applicationId),
        activityName: asString(rawOptions.activityName) || 'youtube_unchanged',
        customActivityName: asString(rawOptions.customActivityName) || DEFAULT_ACTIVITY_NAME,
        detailsTemplate: asString(rawOptions.detailsTemplate) || '{video.name}',
        stateTemplate: asString(rawOptions.stateTemplate) || '{channel.name}',
        buttonLabel: asString(rawOptions.buttonLabel) || 'Watch on YouTube',
        showTimestamps: rawOptions.showTimestamps !== false,
        showButtons: rawOptions.showButtons !== false,
        hideWhenPaused: rawOptions.hideWhenPaused !== false,
        animatedArtwork: rawOptions.animatedArtwork === true,
        onlyWhenOnlineElsewhere: rawOptions.onlyWhenOnlineElsewhere !== false
    };

    switchProfile(profileId, body.profileName);
    const optionsChanged = JSON.stringify(options) !== JSON.stringify(inline.options);
    inline.options = options;
    if (inline.gateway) inline.gateway.setOnlyWhenOnlineElsewhere(options.onlyWhenOnlineElsewhere !== false);

    if (!options.enabled) {
        inline.state = null;
        disconnectGateway();
        return;
    }

    const videoId = asString(body.videoId);
    const title = asString(body.title);
    const channel = asString(body.channel);
    if (!videoId || !trimText(title) || !trimText(channel)) {
        inline.state = null;
    } else {
        inline.state = {
            videoId: videoId,
            title: title,
            channel: channel,
            positionMs: Math.max(0, asNumber(body.positionMs, 0)),
            durationMs: Math.max(0, asNumber(body.durationMs, 0)),
            isLive: body.isLive === true,
            playing: body.playing === true
        };
    }
    if (optionsChanged) cancelPendingUpdate();
    requestUpdate();
}

export function pageHideInline() {
    if (!inline.profileId) return;
    if (!inline.options.enabled) return;
    setInlineState({
        profileId: inline.profileId,
        profileName: '',
        videoId: '',
        title: '',
        channel: '',
        positionMs: 0,
        durationMs: 0,
        isLive: false,
        playing: false,
        options: inline.options
    });
}

'use strict';

/*
 * Discord Rich Presence backend for YouTube Unchanged.
 *
 * This module is intentionally written in ES5-compatible CommonJS so that it can be
 * bundled both into the TizenBrew module service (service/service.js) and into the
 * standalone service (standalone/service/index.js), both of which may run on old Tizen
 * devices with old Node.js versions.
 *
 * Design:
 *  - Discord OAuth2 (Authorization Code + PKCE) is completed in the TV browser and the
 *    redirect is caught by a localhost endpoint on this service.
 *  - Tokens are stored only on the TV filesystem, never in the page.
 *  - Accounts are stored per YouTube profile id, so different YouTube profiles can be
 *    linked to different Discord accounts.
 *  - The Discord Gateway connection is managed here (with a tiny RFC 6455 WebSocket
 *    client) so the page only sends small playback state updates.
 */

var crypto = require('crypto');
var fs = require('fs');
var https = require('https');
var http = require('http');
var path = require('path');
var url = require('url');

var DISCORD_API = process.env.YOUTUBE_UNCHANGED_DISCORD_API || 'https://discord.com/api/v10';
var AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
var TOKEN_URL = DISCORD_API + '/oauth2/token';
var REVOKE_URL = DISCORD_API + '/oauth2/token/revoke';
var GATEWAY_BASE_URL = process.env.YOUTUBE_UNCHANGED_GATEWAY_BASE_URL || 'wss://gateway.discord.gg';
var GATEWAY_PATH = '/?v=10&encoding=json';
var OAUTH_SCOPES = 'openid sdk.social_layer_presence';
var USER_AGENT = 'YouTubeUnchanged/1.0';
var DEFAULT_ACTIVITY_NAME = 'YouTube Unchanged on TV';

var REFRESH_BEFORE_EXPIRY_MS = 24 * 60 * 60 * 1000;
var MIN_UPDATE_INTERVAL_MS = 5000;
var MAX_ACTIVITY_TEXT = 128;
var MAX_BUTTON_LABEL = 32;
var MAX_CACHED_ARTWORK = 64;
var MIN_ANIMATED_REMAINING_MS = 60 * 60 * 1000;
var ANIMATED_ARTWORK_DELAY_MS = 5000;
var PENDING_AUTH_TTL_MS = 15 * 60 * 1000;
var REQUEST_TIMEOUT_MS = 15000;

var OPCODE_DISPATCH = 0;
var OPCODE_HEARTBEAT = 1;
var OPCODE_IDENTIFY = 2;
var OPCODE_PRESENCE_UPDATE = 3;
var OPCODE_RESUME = 6;
var OPCODE_RECONNECT = 7;
var OPCODE_INVALID_SESSION = 9;
var OPCODE_HELLO = 10;
var OPCODE_HEARTBEAT_ACK = 11;

var CLOSE_NORMAL = 1000;
var CLOSE_ABNORMAL = 1006;
var CLOSE_KEEP_SESSION = 4000;
var CLOSE_AUTHENTICATION_FAILED = 4004;
var CLOSE_INVALID_SEQUENCE = 4007;
var CLOSE_SESSION_TIMED_OUT = 4009;
var CLOSE_FATAL_FIRST = 4010;
var CLOSE_FATAL_LAST = 4014;

var RECONNECT_MIN_DELAY_MS = 1000;
var RECONNECT_MAX_DELAY_MS = 60000;
var RECONNECT_MAX_DOUBLINGS = 6;
var INVALID_SESSION_DELAY_MS = 2000;

var WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
var WS_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

function logInfo(msg) {
    try { console.log('[DiscordRPC] ' + msg); } catch (e) {}
}

function logDebug(msg) {
    try { console.log('[DiscordRPC] ' + msg); } catch (e) {}
}

function base64url(buffer) {
    return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBase64url(bytes) {
    return base64url(crypto.randomBytes(bytes));
}

function trimText(value) {
    return typeof value === 'string' ? value.replace(/^\s+|\s+$/g, '') : '';
}

function asString(value) {
    return typeof value === 'string' ? value : '';
}

function asNumber(value, fallback) {
    var n = Number(value);
    return isFinite(n) ? n : fallback;
}

function asBoolean(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}

function truncate(text, maxLength) {
    return text.length <= maxLength ? text : text.substring(0, maxLength);
}

function renderTemplate(template, track) {
    var text = typeof template === 'string' && trimText(template) ? template : '{video.name}';
    return text
        .replace(/\{video\.name\}/g, track.title)
        .replace(/\{song\.name\}/g, track.title)
        .replace(/\{channel\.name\}/g, track.channel)
        .replace(/\{artist\.name\}/g, track.channel);
}

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeJsonParse(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
}

function queryString(params) {
    var parts = [];
    for (var key in params) {
        if (Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined && params[key] !== null) {
            parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(params[key])));
        }
    }
    return parts.join('&');
}

/*
 * Minimal HTTP(S) request helper. Callback receives (err, statusCode, body).
 * `binary` requests return a Buffer body instead of a string.
 */
function httpRequest(method, urlString, headers, body, binary, callback) {
    var finished = false;
    function finish(err, status, data) {
        if (finished) return;
        finished = true;
        callback(err, status, data);
    }

    var parsed;
    try { parsed = url.parse(urlString); } catch (e) { finish(e); return; }
    var isHttps = parsed.protocol !== 'http:';
    var lib = isHttps ? https : http;
    var requestHeaders = {};
    if (headers) {
        for (var key in headers) {
            if (Object.prototype.hasOwnProperty.call(headers, key)) requestHeaders[key] = headers[key];
        }
    }
    requestHeaders['Accept-Encoding'] = 'identity';
    var payload = null;
    if (body !== undefined && body !== null) {
        payload = Buffer.isBuffer(body) ? body : new Buffer(String(body), 'utf8');
        requestHeaders['Content-Length'] = payload.length;
    }

    var options = {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.path,
        method: method,
        headers: requestHeaders
    };
    if (isHttps) options.servername = parsed.hostname;

    var request;
    try {
        request = lib.request(options, function (response) {
            var chunks = [];
            var size = 0;
            var tooLarge = false;
            response.on('data', function (chunk) {
                size += chunk.length;
                if (size > 25 * 1024 * 1024) {
                    tooLarge = true;
                    request.abort();
                    return;
                }
                chunks.push(chunk);
            });
            response.on('end', function () {
                if (tooLarge) return;
                var buffer = Buffer.concat(chunks);
                finish(null, response.statusCode, binary ? buffer : buffer.toString('utf8'));
            });
            response.on('error', function (err) { finish(err); });
        });
    } catch (e) {
        finish(e);
        return;
    }

    request.setTimeout(REQUEST_TIMEOUT_MS, function () {
        request.abort();
    });
    request.on('error', function (err) {
        // Aborted requests can surface as ECONNRESET; report the timeout instead.
        if (err && err.code === 'ECONNRESET') finish(new Error('Request timed out'));
        else finish(err);
    });
    if (payload) {
        try { request.write(payload); } catch (writeErr) { finish(writeErr); return; }
    }
    request.end();
}

function readRequestBody(req, maxBytes, callback) {
    var chunks = [];
    var size = 0;
    var done = false;
    function finish(err, body) {
        if (done) return;
        done = true;
        callback(err, body);
    }
    req.on('data', function (chunk) {
        size += chunk.length;
        if (size > maxBytes) {
            finish(new Error('Request body too large'));
            try { req.destroy(); } catch (e) {}
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', function () {
        var text = Buffer.concat(chunks).toString('utf8');
        if (!trimText(text)) return finish(null, {});
        var parsed = safeJsonParse(text);
        if (!parsed || typeof parsed !== 'object') return finish(new Error('Invalid JSON'));
        finish(null, parsed);
    });
    req.on('error', function (err) { finish(err); });
}

function sendJson(res, statusCode, data) {
    var body = JSON.stringify(data);
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', Buffer.byteLength(body));
    res.end(body);
}

function sendHtml(res, statusCode, html) {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', Buffer.byteLength(html));
    res.end(html);
}

/*
 * RFC 6455 WebSocket client over TLS, enough for the Discord gateway JSON protocol.
 */
function GatewaySocket(urlString, userAgent, listener) {
    this.url = url.parse(urlString);
    this.userAgent = userAgent;
    this.listener = listener || {};
    this.socket = null;
    this.request = null;
    this.buffer = new Buffer(0);
    this.fragments = [];
    this.closedByClient = false;
    this.closeNotified = false;
}

GatewaySocket.prototype.start = function () {
    var self = this;
    var isSecure = this.url.protocol !== 'ws:';
    var lib = isSecure ? https : http;
    var host = this.url.hostname;
    var port = this.url.port || (isSecure ? 443 : 80);
    var key = crypto.randomBytes(16).toString('base64');
    var requestPath = (this.url.pathname || '/') + (this.url.search || '');

    var options = {
        hostname: host,
        port: port,
        path: requestPath,
        method: 'GET',
        headers: {
            'Connection': 'Upgrade',
            'Upgrade': 'websocket',
            'Sec-WebSocket-Key': key,
            'Sec-WebSocket-Version': '13',
            'User-Agent': this.userAgent || USER_AGENT
        },
        agent: false
    };
    if (isSecure) options.servername = host;

    var request;
    try {
        request = lib.request(options);
    } catch (e) {
        this.notifyClose(CLOSE_ABNORMAL);
        return;
    }
    this.request = request;

    request.on('upgrade', function (response, socket, head) {
        if (self.closedByClient) {
            try { socket.destroy(); } catch (e) {}
            return;
        }
        var accept = response.headers['sec-websocket-accept'];
        var expected = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
        if (accept !== expected) {
            logDebug('WebSocket accept mismatch');
            try { socket.destroy(); } catch (e) {}
            self.notifyClose(CLOSE_ABNORMAL);
            return;
        }
        self.socket = socket;
        socket.setNoDelay && socket.setNoDelay(true);
        socket.setKeepAlive && socket.setKeepAlive(true, 30000);
        socket.on('data', function (chunk) {
            if (self.closedByClient) return;
            self.buffer = Buffer.concat([self.buffer, chunk]);
            self.processBuffer();
        });
        socket.on('error', function () {
            self.notifyClose(CLOSE_ABNORMAL);
        });
        socket.on('close', function () {
            self.notifyClose(CLOSE_ABNORMAL);
        });
        socket.on('end', function () {
            self.notifyClose(CLOSE_ABNORMAL);
        });
        if (head && head.length) {
            self.buffer = Buffer.concat([self.buffer, head]);
            self.processBuffer();
        }
        if (self.listener.onOpen) self.listener.onOpen(self);
    });
    request.on('response', function (response) {
        // An HTTP error instead of a 101 upgrade.
        logDebug('WebSocket handshake failed with HTTP ' + response.statusCode);
        try { response.resume(); } catch (e) {}
        self.notifyClose(CLOSE_ABNORMAL);
    });
    request.on('error', function (err) {
        if (!self.closedByClient) logDebug('WebSocket connect error: ' + (err && err.message));
        self.notifyClose(CLOSE_ABNORMAL);
    });
    request.setTimeout(15000, function () {
        try { request.abort(); } catch (e) {}
    });
    request.end();
};

GatewaySocket.prototype.notifyClose = function (code) {
    if (this.closedByClient || this.closeNotified) return;
    this.closeNotified = true;
    this.socket = null;
    this.buffer = new Buffer(0);
    this.fragments = [];
    if (this.listener.onClose) this.listener.onClose(code);
};

GatewaySocket.prototype.processBuffer = function () {
    var buffer = this.buffer;
    var offset = 0;

    while (true) {
        if (buffer.length - offset < 2) break;
        var first = buffer[offset];
        var second = buffer[offset + 1];
        var fin = (first & 0x80) !== 0;
        var opcode = first & 0x0f;
        var masked = (second & 0x80) !== 0;
        var length = second & 0x7f;
        var pos = offset + 2;

        if (length === 126) {
            if (buffer.length - pos < 2) break;
            length = buffer.readUInt16BE(pos);
            pos += 2;
        } else if (length === 127) {
            if (buffer.length - pos < 8) break;
            var high = buffer.readUInt32BE(pos);
            var low = buffer.readUInt32BE(pos + 4);
            if (high !== 0) {
                this.closeWithError();
                return;
            }
            length = low;
            pos += 8;
        }
        if (length < 0 || length > WS_MAX_MESSAGE_BYTES) {
            this.closeWithError();
            return;
        }
        var mask = null;
        if (masked) {
            if (buffer.length - pos < 4) break;
            mask = buffer.slice(pos, pos + 4);
            pos += 4;
        }
        if (buffer.length - pos < length) break;

        var payload = new Buffer(length);
        if (masked) {
            for (var i = 0; i < length; i++) payload[i] = buffer[pos + i] ^ mask[i % 4];
        } else {
            buffer.copy(payload, 0, pos, pos + length);
        }
        offset = pos + length;

        if (opcode === 0x0 || opcode === 0x1) {
            this.fragments.push(payload);
            if (fin) {
                var message = Buffer.concat(this.fragments).toString('utf8');
                this.fragments = [];
                if (this.listener.onMessage) this.listener.onMessage(message);
            }
        } else if (opcode === 0x8) {
            var closeCode = payload.length >= 2 ? ((payload[0] << 8) | payload[1]) : CLOSE_NORMAL;
            var closingSocket = this.socket;
            this.closeNotified = true;
            this.closedByClient = true;
            this.socket = null;
            this.buffer = new Buffer(0);
            try { if (closingSocket) closingSocket.end(); } catch (e) {}
            setTimeout(function () {
                try { if (closingSocket) closingSocket.destroy(); } catch (e) {}
            }, 50);
            if (this.listener.onClose) this.listener.onClose(closeCode);
            return;
        } else if (opcode === 0x9) {
            this.writeFrame(0xa, payload);
        }
        // Pong (0xa) and unknown opcodes are ignored.
    }
    this.buffer = offset > 0 ? buffer.slice(offset) : buffer;
};

GatewaySocket.prototype.closeWithError = function () {
    try { if (this.socket) this.socket.destroy(); } catch (e) {}
    this.notifyClose(CLOSE_ABNORMAL);
};

GatewaySocket.prototype.writeFrame = function (opcode, payload) {
    if (!this.socket) return false;
    var length = payload.length;
    var headerLength = 2;
    if (length > 125 && length <= 65535) headerLength += 2;
    else if (length > 65535) headerLength += 8;
    headerLength += 4; // mask key

    var frame = new Buffer(headerLength + length);
    var p = 0;
    frame[p++] = 0x80 | (opcode & 0x0f);
    if (length <= 125) {
        frame[p++] = 0x80 | length;
    } else if (length <= 65535) {
        frame[p++] = 0x80 | 126;
        frame.writeUInt16BE(length, p);
        p += 2;
    } else {
        frame[p++] = 0x80 | 127;
        frame.writeUInt32BE(0, p);
        frame.writeUInt32BE(length, p + 4);
        p += 8;
    }
    var mask = crypto.randomBytes(4);
    mask.copy(frame, p);
    p += 4;
    for (var i = 0; i < length; i++) frame[p + i] = payload[i] ^ mask[i % 4];

    try {
        this.socket.write(frame);
        return true;
    } catch (e) {
        return false;
    }
};

GatewaySocket.prototype.send = function (text) {
    return this.writeFrame(0x1, new Buffer(text, 'utf8'));
};

GatewaySocket.prototype.close = function (code) {
    if (this.closedByClient) return;
    var closeCode = typeof code === 'number' ? code : CLOSE_NORMAL;
    var payload = new Buffer(2);
    payload.writeUInt16BE(closeCode, 0);
    this.writeFrame(0x8, payload);
    this.closedByClient = true;
    var socket = this.socket;
    this.socket = null;
    if (socket) {
        try { socket.end(); } catch (e) {}
        setTimeout(function () {
            try { socket.destroy(); } catch (e) {}
        }, 250);
    } else if (this.request) {
        try { this.request.abort(); } catch (e) {}
    }
};

/*
 * Discord gateway session (identify, heartbeat, resume, reconnect).
 */
function DiscordGateway(listener) {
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
    this.ownSessionIds = {};
    this.onlyWhenOnlineElsewhere = true;
    this.heartbeatAck = true;
    this.heartbeatFirstTimer = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.failedConnects = 0;
    this.refused = false;
}

DiscordGateway.prototype.isReady = function () { return this.ready; };
DiscordGateway.prototype.isConnected = function () { return !!(this.socket || this.reconnectTimer); };
DiscordGateway.prototype.setOnlyWhenOnlineElsewhere = function (value) {
    this.onlyWhenOnlineElsewhere = value !== false;
};
DiscordGateway.prototype.getStatus = function () {
    if (!this.onlyWhenOnlineElsewhere) return this.preferredStatus || 'online';
    if (!this.preferredStatus || this.preferredStatus === 'invisible') return 'invisible';
    if (!this.otherSessionStatus) return 'invisible';
    return this.otherSessionStatus;
};

DiscordGateway.prototype.connect = function (token) {
    if (token !== this.token) {
        this.disconnect();
        this.token = token;
    }
    if (this.refused || this.socket || this.reconnectTimer) return;

    var resume = !!(this.sessionId && this.resumeUrl);
    var base = resume ? this.resumeUrl : GATEWAY_BASE_URL;
    var wsUrl = base + GATEWAY_PATH;
    var self = this;

    var socket = new GatewaySocket(wsUrl, USER_AGENT, {
        onOpen: function () {
            logDebug('Gateway connected');
        },
        onMessage: function (text) {
            if (self.socket === socket) self.handleMessage(text);
        },
        onClose: function (code) {
            if (self.socket === socket) {
                self.socket = null;
                self.handleConnectionLost(code);
            }
        }
    });
    this.socket = socket;
    socket.start();
};

DiscordGateway.prototype.disconnect = function () {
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
    this.ownSessionIds = {};
    this.failedConnects = 0;
    this.refused = false;
    this.ready = false;
    var socket = this.socket;
    this.socket = null;
    if (socket) socket.close(CLOSE_NORMAL);
};

DiscordGateway.prototype.send = function (payload) {
    var socket = this.socket;
    return !!(this.ready && socket && socket.send(payload));
};

DiscordGateway.prototype.sendOpcode = function (opcode, data) {
    var socket = this.socket;
    if (!socket) return;
    try {
        socket.send(JSON.stringify({ op: opcode, d: data }));
    } catch (e) {
        logDebug('Could not serialize gateway payload');
    }
};

DiscordGateway.prototype.handleMessage = function (text) {
    var message = safeJsonParse(text);
    if (!message) return;

    if (typeof message.s === 'number') this.sequence = message.s;

    switch (message.op) {
        case OPCODE_HELLO:
            if (message.d) this.startHeartbeat(asNumber(message.d.heartbeat_interval, 41250));
            if (this.sessionId) this.sendResume();
            else this.sendIdentify();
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
            logDebug('Gateway asked to reconnect');
            this.reconnectNow();
            break;
        case OPCODE_INVALID_SESSION:
            logDebug('Gateway session invalid');
            if (!(message.d === true)) {
                this.sessionId = null;
                this.resumeUrl = null;
            }
            this.closeSocketKeepingSession();
            this.scheduleReconnect(INVALID_SESSION_DELAY_MS);
            break;
        default:
            break;
    }
};

DiscordGateway.prototype.handleDispatch = function (type, data) {
    if (type === 'SESSIONS_REPLACE') {
        var sessionsChanged = this.updateSessions(data);
        if (this.maybeSwitchIdentity()) return;
        if (sessionsChanged && this.listener.onStatusChanged) this.listener.onStatusChanged();
        return;
    }
    if (type === 'USER_SETTINGS_UPDATE') {
        if (data && this.updateStatus(data)) {
            logDebug('Discord preferred status changed to ' + this.preferredStatus);
            if (this.listener.onStatusChanged) this.listener.onStatusChanged();
        }
        return;
    }
    if (type === 'READY' && data) {
        this.sessionId = data.session_id || null;
        if (this.sessionId) this.ownSessionIds[this.sessionId] = true;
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
    logDebug('Gateway session ' + type + ' with status ' + this.getStatus());
    this.ready = true;
    this.failedConnects = 0;
    if (this.listener.onReady) this.listener.onReady();
};

DiscordGateway.prototype.updateStatus = function (userSettings) {
    var newStatus = userSettings && userSettings.status;
    if (!newStatus || newStatus === this.preferredStatus) return false;
    if (newStatus === 'online' || newStatus === 'idle' || newStatus === 'dnd' || newStatus === 'invisible') {
        this.preferredStatus = newStatus;
        return true;
    }
    logDebug('Ignoring unknown Discord status: ' + newStatus);
    return false;
};

function gatewayStatusRank(status) {
    if (status === 'online') return 3;
    if (status === 'dnd') return 2;
    if (status === 'idle') return 1;
    return 0;
}

DiscordGateway.prototype.updateSessions = function (sessions) {
    if (!Array.isArray(sessions)) return false;
    var best = null;
    var bestClient = null;
    var bestOs = null;
    var bestRank = 0;
    for (var i = 0; i < sessions.length; i++) {
        var session = sessions[i];
        if (!session) continue;
        var sid = asString(session.session_id);
        if (!sid || sid === 'all') continue;
        if ((this.sessionId && sid === this.sessionId) || this.ownSessionIds[sid]) continue;
        var status = asString(session.status);
        var rank = gatewayStatusRank(status);
        if (rank > bestRank) {
            bestRank = rank;
            best = status;
            var ci = session.client_info || {};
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

DiscordGateway.prototype.mirrorProfile = function () {
    if (!this.otherSessionStatus) return null;
    var client = this.otherSessionClient || '';
    var os = this.otherSessionOs || '';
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

DiscordGateway.prototype.identifyProfile = function () {
    return this.mirrorProfile() || { client: 'web', os: 'android', propOs: 'Android', browser: 'YouTube Unchanged' };
};

DiscordGateway.prototype.restartForIdentity = function () {
    this.cancelHeartbeat();
    this.cancelReconnect();
    this.ready = false;
    this.sessionId = null;
    this.resumeUrl = null;
    this.sequence = 0;
    var old = this.socket;
    this.socket = null;
    if (old) {
        try { old.close(CLOSE_NORMAL); } catch (e) { }
    }
    var token = this.token;
    if (token) this.connect(token);
};

DiscordGateway.prototype.maybeSwitchIdentity = function () {
    var mirror = this.mirrorProfile();
    if (!mirror) return false;
    if (mirror.client === this.activeIdentifyClient) return false;
    if (!this.token || !this.socket) return false;
    logDebug('Switching Discord session platform to ' + mirror.client + '/' + mirror.os);
    this.restartForIdentity();
    return true;
};

DiscordGateway.prototype.sendHeartbeat = function () {
    this.heartbeatAck = false;
    this.sendOpcode(OPCODE_HEARTBEAT, this.sequence > 0 ? this.sequence : null);
};

DiscordGateway.prototype.sendIdentify = function () {
    var profile = this.identifyProfile();
    this.activeIdentifyClient = profile.client;
    logDebug('Gateway identify platform ' + profile.client + '/' + profile.os + ' (browser ' + profile.browser + ')');
    this.sendOpcode(OPCODE_IDENTIFY, {
        token: this.token,
        intents: 0,
        properties: { os: profile.propOs, browser: profile.browser, device: 'YouTube Unchanged' },
        compress: false
    });
};

DiscordGateway.prototype.sendResume = function () {
    this.sendOpcode(OPCODE_RESUME, {
        token: this.token,
        session_id: this.sessionId,
        seq: this.sequence
    });
};

DiscordGateway.prototype.startHeartbeat = function (intervalMs) {
    this.cancelHeartbeat();
    this.heartbeatAck = true;
    var self = this;
    var firstDelay = Math.floor(Math.random() * intervalMs);
    this.heartbeatFirstTimer = setTimeout(function () {
        self.heartbeatFirstTimer = null;
        if (!self.socket) return;
        self.sendHeartbeat();
        self.heartbeatTimer = setInterval(function () {
            if (!self.socket) return;
            if (!self.heartbeatAck) {
                logDebug('Gateway heartbeat was not acknowledged');
                self.reconnectNow();
                return;
            }
            self.sendHeartbeat();
        }, intervalMs);
    }, firstDelay);
};

DiscordGateway.prototype.cancelHeartbeat = function () {
    if (this.heartbeatFirstTimer) {
        clearTimeout(this.heartbeatFirstTimer);
        this.heartbeatFirstTimer = null;
    }
    if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
    }
    this.heartbeatAck = true;
};

DiscordGateway.prototype.cancelReconnect = function () {
    if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
    }
};

DiscordGateway.prototype.closeSocketKeepingSession = function (code) {
    this.ready = false;
    this.cancelHeartbeat();
    var socket = this.socket;
    this.socket = null;
    if (socket) socket.close(code || CLOSE_KEEP_SESSION);
};

DiscordGateway.prototype.reconnectNow = function () {
    this.closeSocketKeepingSession(CLOSE_KEEP_SESSION);
    this.scheduleReconnect(0);
};

DiscordGateway.prototype.scheduleReconnect = function (delayMs) {
    this.cancelReconnect();
    var self = this;
    this.reconnectTimer = setTimeout(function () {
        self.reconnectTimer = null;
        var token = self.token;
        if (token) self.connect(token);
    }, delayMs);
};

DiscordGateway.prototype.handleConnectionLost = function (code) {
    logDebug('Gateway closed with code ' + code);
    this.ready = false;
    this.cancelHeartbeat();

    if (code === CLOSE_AUTHENTICATION_FAILED || (code >= CLOSE_FATAL_FIRST && code <= CLOSE_FATAL_LAST)) {
        logInfo('Gateway refused the connection with code ' + code);
        this.sessionId = null;
        this.resumeUrl = null;
        this.refused = true;
        if (code === CLOSE_AUTHENTICATION_FAILED && this.listener.onAuthenticationFailed) {
            this.listener.onAuthenticationFailed();
        }
        return;
    }
    if (code === CLOSE_INVALID_SEQUENCE || code === CLOSE_SESSION_TIMED_OUT) {
        this.sessionId = null;
        this.resumeUrl = null;
    }
    var doublings = Math.min(this.failedConnects++, RECONNECT_MAX_DOUBLINGS);
    var delay = Math.min(RECONNECT_MIN_DELAY_MS * Math.pow(2, doublings), RECONNECT_MAX_DELAY_MS);
    this.scheduleReconnect(delay);
};

/*
 * Main attach function.
 */
function attachDiscordRpc(app, options) {
    options = options || {};
    var port = options.port || 8085;
    var serviceOrigin = 'http://localhost:' + port;
    var redirectUri = options.redirectUri || (serviceOrigin + '/discord/oauth/callback');
    var dataFile = options.dataFile || '/home/owner/share/youtube-unchanged-discord.json';
    var defaultReturnUrl = options.defaultReturnUrl || (port === 8100 ? 'http://localhost:8100/tv' : 'https://www.youtube.com/tv');

    var pendingAuth = {};
    var store = loadStore();

    var manager = {
        profileId: null,
        profileName: '',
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
        artworkLookupVideoId: null,
        animatedPreviews: {},
        animatedAttempted: {},
        animatedTaskVideoId: null,
        animatedTimer: null,
        artworkAssetCount: 0,
        context: 0
    };

    function loadStore() {
        try {
            if (fs.existsSync(dataFile)) {
                var data = safeJsonParse(fs.readFileSync(dataFile, 'utf8'));
                if (data && typeof data === 'object' && data.accounts && typeof data.accounts === 'object') {
                    return data;
                }
            }
        } catch (e) {
            logInfo('Could not load Discord RPC store: ' + (e && e.message));
        }
        return { accounts: {} };
    }

    function saveStore() {
        try {
            var dir = path.dirname(dataFile);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir);
            var tempFile = dataFile + '.tmp';
            fs.writeFileSync(tempFile, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 384 });
            fs.renameSync(tempFile, dataFile);
            try { fs.chmodSync(dataFile, 384); } catch (e) {}
        } catch (e) {
            logInfo('Could not save Discord RPC store: ' + (e && e.message));
        }
    }

    function isAllowedOrigin(origin) {
        if (!origin) return true;
        return /^https?:\/\/(www\.|m\.)?youtube\.com$/i.test(origin) ||
            /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
    }

    function isAllowedReturnUrl(returnUrl) {
        if (typeof returnUrl !== 'string' || !returnUrl) return false;
        return /^https:\/\/(www\.|m\.)?youtube\.com\//i.test(returnUrl) ||
            /^http:\/\/(localhost|127\.0\.0\.1):8100\//i.test(returnUrl) ||
            /^http:\/\/(localhost|127\.0\.0\.1):8085\//i.test(returnUrl);
    }

    function apiRoute(handler) {
        return function (req, res) {
            var origin = req.headers && req.headers.origin;
            if (origin && !isAllowedOrigin(origin)) {
                res.statusCode = 403;
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.end('Forbidden origin');
                return;
            }
            if (origin) {
                res.setHeader('Access-Control-Allow-Origin', origin);
                res.setHeader('Vary', 'Origin');
            }
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
            res.setHeader('Cache-Control', 'no-store');
            if (req.method === 'OPTIONS') {
                res.statusCode = 204;
                res.end();
                return;
            }
            try {
                handler(req, res);
            } catch (e) {
                logInfo('Discord RPC route error: ' + (e && e.stack || e));
                if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
            }
        };
    }

    function accountFor(profileId) {
        if (!profileId) return null;
        var account = store.accounts[profileId];
        if (!account || !account.token || !account.token.refreshToken) return null;
        return account;
    }

    function userName(account) {
        if (!account || !account.user) return '';
        return trimText(account.user.globalName) || trimText(account.user.username) || '';
    }

    function cancelPendingUpdate() {
        if (manager.pendingTimer) {
            clearTimeout(manager.pendingTimer);
            manager.pendingTimer = null;
        }
    }

    function cancelAnimatedTimer() {
        if (manager.animatedTimer) {
            clearTimeout(manager.animatedTimer);
            manager.animatedTimer = null;
        }
    }

    function resetArtworkCaches() {
        manager.artworkAssets = {};
        manager.artworkFailed = {};
        manager.artworkLookupVideoId = null;
        manager.artworkAssetCount = 0;
        manager.animatedPreviews = {};
        manager.animatedAttempted = {};
        manager.animatedTaskVideoId = null;
        cancelAnimatedTimer();
    }

    function disconnectGateway() {
        cancelPendingUpdate();
        cancelAnimatedTimer();
        manager.animatedTaskVideoId = null;
        manager.authToken = null;
        manager.gatewayToken = null;
        manager.refreshedAfterRefusal = false;
        manager.lastPayload = null;
        manager.lastUpdateAtMs = 0;
        var gateway = manager.gateway;
        manager.gateway = null;
        if (gateway) gateway.disconnect();
    }

    function switchProfile(profileId, profileName) {
        if (manager.profileId === profileId) {
            if (profileName) manager.profileName = profileName;
            return;
        }
        disconnectGateway();
        resetArtworkCaches();
        manager.context++;
        manager.profileId = profileId || null;
        manager.profileName = profileName || '';
        manager.state = null;
        manager.tokenRefresh = null;
    }

    function requestUpdate() {
        if (manager.pendingTimer) return;
        var delay = Math.max(0, manager.lastUpdateAtMs + MIN_UPDATE_INTERVAL_MS - Date.now());
        manager.pendingTimer = setTimeout(function () {
            manager.pendingTimer = null;
            updatePresence();
        }, delay);
    }

    function refreshAccountToken(profileId, force, callback) {
        var account = accountFor(profileId);
        if (!account) {
            callback(new Error('not_logged_in'));
            return;
        }
        var now = Date.now();
        var token = account.token;
        if (!force && token.accessToken && now < token.expiresAt - REFRESH_BEFORE_EXPIRY_MS) {
            callback(null, token.accessToken);
            return;
        }

        if (manager.tokenRefresh && manager.tokenRefresh.profileId === profileId) {
            manager.tokenRefresh.callbacks.push({ force: force, callback: callback });
            return;
        }
        var refreshState = { profileId: profileId, callbacks: [{ force: force, callback: callback }] };
        manager.tokenRefresh = refreshState;

        function finish(err, accessToken) {
            if (manager.tokenRefresh === refreshState) manager.tokenRefresh = null;
            var callbacks = refreshState.callbacks.slice();
            refreshState.callbacks = [];
            for (var i = 0; i < callbacks.length; i++) {
                try { callbacks[i].callback(err, accessToken); } catch (e) { logInfo('Token callback error: ' + e); }
            }
        }

        var clientId = account.clientId;
        if (!clientId) {
            finish(new Error('missing_client_id'));
            return;
        }
        var form = queryString({
            client_id: clientId,
            grant_type: 'refresh_token',
            refresh_token: token.refreshToken
        });
        logDebug('Refreshing Discord access token for profile ' + profileId);
        httpRequest('POST', TOKEN_URL, {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT
        }, form, false, function (err, status, body) {
            if (err) {
                logInfo('Could not refresh Discord access token: ' + (err && err.message));
                var oldToken = account.token && account.token.accessToken;
                if (oldToken && Date.now() < account.token.expiresAt) finish(null, oldToken);
                else finish(err);
                return;
            }
            var parsed = safeJsonParse(body);
            if (status === 200 && parsed && parsed.access_token) {
                account.token.accessToken = parsed.access_token;
                if (parsed.refresh_token) account.token.refreshToken = parsed.refresh_token;
                account.token.expiresAt = Date.now() + asNumber(parsed.expires_in, 604800) * 1000;
                account.token.tokenType = parsed.token_type || 'Bearer';
                account.token.scope = parsed.scope || account.token.scope || '';
                saveStore();
                logDebug('Discord access token refreshed');
                finish(null, account.token.accessToken);
                return;
            }
            var isInvalidGrant = status === 400 && typeof body === 'string' && body.indexOf('invalid_grant') !== -1;
            if (isInvalidGrant) {
                logInfo('Discord authorization is no longer valid; unlinking profile ' + profileId);
                if (store.accounts[profileId] === account) {
                    delete store.accounts[profileId];
                    saveStore();
                }
                if (manager.profileId === profileId) disconnectGateway();
                finish(new Error('invalid_grant'));
                return;
            }
            logInfo('Could not refresh Discord access token: HTTP ' + status);
            var currentToken = account.token && account.token.accessToken;
            if (currentToken && Date.now() < account.token.expiresAt) finish(null, currentToken);
            else finish(new Error('token_refresh_failed'));
        });
    }

    function ensureGateway(authToken) {
        if (manager.gateway) {
            if (manager.gatewayToken === authToken) {
                if (!manager.gateway.isConnected()) manager.gateway.connect(authToken);
                return;
            }
            var oldGateway = manager.gateway;
            manager.gateway = null;
            manager.gatewayToken = null;
            oldGateway.disconnect();
        }
        var gateway = new DiscordGateway({
            onReady: function () {
                manager.refreshedAfterRefusal = false;
                cancelPendingUpdate();
                manager.lastPayload = null;
                manager.lastUpdateAtMs = 0;
                requestUpdate();
            },
            onAuthenticationFailed: function () {
                if (manager.refreshedAfterRefusal) {
                    logInfo('Discord refused the refreshed access token');
                    return;
                }
                manager.refreshedAfterRefusal = true;
                manager.authToken = null;
                var profileId = manager.profileId;
                if (!profileId) return;
                refreshAccountToken(profileId, true, function (err, token) {
                    if (err || !token) {
                        logInfo('Discord token refresh after refusal failed');
                        disconnectGateway();
                        return;
                    }
                    if (manager.profileId !== profileId) return;
                    manager.authToken = token;
                    ensureGateway('Bearer ' + token);
                    requestUpdate();
                });
            },
            onStatusChanged: function () {
                requestUpdate();
            }
        });
        manager.gateway = gateway;
        manager.gatewayToken = authToken;
        gateway.setOnlyWhenOnlineElsewhere(manager.options.onlyWhenOnlineElsewhere !== false);
        gateway.connect(authToken);
    }

    function buildTrack() {
        var state = manager.state;
        if (!state) return null;
        var title = trimText(state.title);
        var channel = trimText(state.channel);
        var videoId = trimText(state.videoId);
        if (!title || !channel || !videoId) return null;
        var durationMs = state.isLive ? 0 : Math.max(0, asNumber(state.durationMs, 0));
        var positionMs = Math.max(0, asNumber(state.positionMs, 0));
        return {
            title: title,
            channel: channel,
            videoId: videoId,
            durationMs: durationMs,
            playing: !!state.playing,
            startTimeMs: Date.now() - positionMs
        };
    }

    function resolveActivityName(track) {
        var options = manager.options || {};
        var kind = options.activityName || 'youtube_unchanged';
        var name = '';
        if (kind === 'youtube') name = 'YouTube';
        else if (kind === 'youtube_unchanged') name = DEFAULT_ACTIVITY_NAME;
        else if (kind === 'youtube_unchanged_short') name = 'YouTube Unchanged';
        else if (kind === 'channel') name = track.channel;
        else if (kind === 'title') name = track.title;
        else if (kind === 'custom') name = renderTemplate(options.customActivityName || DEFAULT_ACTIVITY_NAME, track);
        else name = DEFAULT_ACTIVITY_NAME;
        name = trimText(name);
        if (!name) name = DEFAULT_ACTIVITY_NAME;
        return truncate(name, MAX_ACTIVITY_TEXT);
    }

    function buildActivity(track, imageKey) {
        var options = manager.options || {};
        var videoUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(track.videoId);
        var activity = {
            name: resolveActivityName(track),
            type: 3,
            details_url: videoUrl
        };
        var details = trimText(renderTemplate(options.detailsTemplate || '{video.name}', track));
        if (details) activity.details = truncate(details, MAX_ACTIVITY_TEXT);
        var stateText = trimText(renderTemplate(options.stateTemplate || '{channel.name}', track));
        if (stateText) activity.state = truncate(stateText, MAX_ACTIVITY_TEXT);
        if (track.playing && options.showTimestamps !== false) {
            activity.timestamps = { start: track.startTimeMs };
            if (track.durationMs > 0) activity.timestamps.end = track.startTimeMs + track.durationMs;
        }
        if (imageKey) {
            activity.assets = { large_image: imageKey };
        }
        if (options.showButtons !== false) {
            var label = truncate(trimText(options.buttonLabel) || 'Watch on YouTube', MAX_BUTTON_LABEL);
            activity.buttons = [label];
            activity.metadata = { button_urls: [videoUrl] };
        }
        return activity;
    }

    function presencePayload(activity, status) {
        return JSON.stringify({
            op: OPCODE_PRESENCE_UPDATE,
            d: {
                since: 0,
                activities: activity ? [activity] : [],
                status: status || 'online',
                afk: true
            }
        });
    }

    function sendPayload(gateway, payload) {
        if (!gateway || !gateway.isReady()) return false;
        if (payload === manager.lastPayload) return false;
        if (gateway.send(payload)) {
            manager.lastPayload = payload;
            manager.lastUpdateAtMs = Date.now();
            logDebug('Discord presence updated');
            return true;
        }
        return false;
    }

    function sendEmptyPresence(gateway) {
        if (!gateway || !gateway.isReady()) return;
        sendPayload(gateway, presencePayload(null, gateway.getStatus()));
    }

    function storeArtworkAsset(videoId, key) {
        if (!manager.artworkAssets[videoId]) manager.artworkAssetCount++;
        manager.artworkAssets[videoId] = key;
        if (manager.artworkAssetCount > MAX_CACHED_ARTWORK) {
            var keys = Object.keys(manager.artworkAssets);
            if (keys.length > MAX_CACHED_ARTWORK) {
                delete manager.artworkAssets[keys[0]];
                manager.artworkAssetCount = Math.max(0, manager.artworkAssetCount - 1);
            }
        }
    }

    function lookupExternalArtwork(videoId, token, clientId) {
        if (manager.artworkLookupVideoId || manager.artworkAssets[videoId] || manager.artworkFailed[videoId]) return;
        manager.artworkLookupVideoId = videoId;
        var lookupProfile = manager.profileId;
        var lookupContext = manager.context;
        var thumbUrl = 'https://i.ytimg.com/vi/' + videoId + '/mqdefault.jpg';
        var body = JSON.stringify({ urls: [thumbUrl] });
        httpRequest('POST', DISCORD_API + '/applications/' + encodeURIComponent(clientId) + '/external-assets', {
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT
        }, body, false, function (err, status, responseBody) {
            var assetKey = null;
            if (!err && status === 200) {
                var assets = safeJsonParse(responseBody);
                if (assets && assets.length) {
                    var assetPath = asString(assets[0] && assets[0].external_asset_path);
                    if (assetPath) assetKey = 'mp:' + assetPath;
                }
            }
            if (manager.profileId === lookupProfile && manager.context === lookupContext && manager.artworkLookupVideoId === videoId) {
                if (assetKey) storeArtworkAsset(videoId, assetKey);
                else manager.artworkFailed[videoId] = true;
                manager.artworkLookupVideoId = null;
                requestUpdate();
            }
        });
    }

    function getUsableAnimated(videoId) {
        var image = manager.animatedPreviews[videoId];
        if (image && image.assetKey && Date.now() < image.expiresAt - MIN_ANIMATED_REMAINING_MS) return image.assetKey;
        return null;
    }

    function scheduleAnimatedArtwork(videoId) {
        if (manager.animatedAttempted[videoId] || manager.animatedTaskVideoId === videoId || manager.animatedTimer) return;
        var scheduledVideoId = videoId;
        manager.animatedTimer = setTimeout(function () {
            manager.animatedTimer = null;
            var state = manager.state;
            var options = manager.options || {};
            if (!state || state.videoId !== scheduledVideoId || !state.playing || !options.animatedArtwork) return;
            if (manager.animatedTaskVideoId) return;
            var account = accountFor(manager.profileId);
            if (!account || !manager.authToken) return;
            manager.animatedTaskVideoId = scheduledVideoId;
            var taskProfile = manager.profileId;
            var taskContext = manager.context;
            createAnimatedPreview(scheduledVideoId, manager.authToken, account.clientId, function (image) {
                if (manager.profileId !== taskProfile || manager.context !== taskContext) return;
                if (manager.animatedTaskVideoId === scheduledVideoId) manager.animatedTaskVideoId = null;
                if (image) manager.animatedPreviews[scheduledVideoId] = image;
                else manager.animatedAttempted[scheduledVideoId] = true;
                requestUpdate();
            });
        }, ANIMATED_ARTWORK_DELAY_MS);
    }

    function findPreviewUrl(response, videoId) {
        try {
            var sections = response.contents.twoColumnSearchResultsRenderer.primaryContents
                .sectionListRenderer.contents;
            for (var i = 0; i < sections.length; i++) {
                var items = sections[i].itemSectionRenderer && sections[i].itemSectionRenderer.contents;
                if (!items) continue;
                for (var j = 0; j < items.length; j++) {
                    var video = items[j].videoRenderer;
                    if (video && video.videoId === videoId) {
                        var thumbs = video.richThumbnail && video.richThumbnail.movingThumbnailRenderer &&
                            video.richThumbnail.movingThumbnailRenderer.movingThumbnailDetails &&
                            video.richThumbnail.movingThumbnailRenderer.movingThumbnailDetails.thumbnails;
                        if (thumbs && thumbs.length && thumbs[0].url) return thumbs[0].url;
                    }
                }
            }
        } catch (e) {}
        return null;
    }

    function createAnimatedPreview(videoId, token, clientId, callback) {
        var fieldBase = 'contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents.itemSectionRenderer.contents.videoRenderer';
        var fields = fieldBase + '.videoId,' + fieldBase + '.richThumbnail.movingThumbnailRenderer.movingThumbnailDetails.thumbnails.url';
        var searchUrl = 'https://www.youtube.com/youtubei/v1/search?prettyPrint=false&fields=' + fields;
        var searchBody = JSON.stringify({
            context: {
                client: {
                    clientName: 'WEB',
                    clientVersion: '2.20261119.07.00',
                    hl: 'en',
                    gl: 'US'
                }
            },
            query: '"' + videoId + '"'
        });
        var webUserAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

        function done(image) {
            try { callback(image); } catch (e) { logInfo('Animated artwork callback error: ' + e); }
        }

        httpRequest('POST', searchUrl, {
            'Content-Type': 'application/json',
            'User-Agent': webUserAgent
        }, searchBody, false, function (err, status, body) {
            if (err || status !== 200) { done(null); return; }
            var response = safeJsonParse(body);
            var previewUrl = response ? findPreviewUrl(response, videoId) : null;
            if (!previewUrl) { done(null); return; }

            httpRequest('GET', previewUrl, { 'User-Agent': webUserAgent }, null, true, function (err2, status2, imageBuffer) {
                if (err2 || status2 !== 200 || !imageBuffer || !imageBuffer.length) { done(null); return; }
                uploadAttachment(token, clientId, imageBuffer, function (uploadErr, attachment) {
                    if (uploadErr || !attachment) { done(null); return; }
                    var proxyUrl = asString(attachment.proxy_url);
                    if (!proxyUrl) { done(null); return; }
                    var parsed;
                    try { parsed = url.parse(proxyUrl); } catch (e) { done(null); return; }
                    var query = parsed.query || '';
                    var match = /(?:^|&)ex=([0-9a-fA-F]+)/.exec(query);
                    if (!match) { done(null); return; }
                    var expiresAt = parseInt(match[1], 16) * 1000;
                    if (!isFinite(expiresAt)) { done(null); return; }
                    var assetPath = (parsed.pathname || '').replace(/^\//, '');
                    if (!assetPath || !query) { done(null); return; }
                    done({
                        assetKey: 'mp:' + assetPath + '?' + query + (/&$/.test(query) ? '' : '&') + 'animated=true',
                        expiresAt: expiresAt
                    });
                });
            });
        });
    }

    function uploadAttachment(token, clientId, imageBuffer, callback) {
        var boundary = '----YouTubeUnchanged' + crypto.randomBytes(12).toString('hex');
        var head = new Buffer('--' + boundary + '\r\n' +
            'Content-Disposition: form-data; name="file"; filename="artwork.webp"\r\n' +
            'Content-Type: image/webp\r\n\r\n', 'utf8');
        var tail = new Buffer('\r\n--' + boundary + '--\r\n', 'utf8');
        var body = Buffer.concat([head, imageBuffer, tail]);
        httpRequest('POST', DISCORD_API + '/applications/' + encodeURIComponent(clientId) + '/attachment', {
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'multipart/form-data; boundary=' + boundary,
            'User-Agent': USER_AGENT
        }, body, false, function (err, status, responseBody) {
            if (err || status !== 200) {
                logDebug('Discord attachment upload failed: ' + (err ? err.message : ('HTTP ' + status)));
                callback(err || new Error('HTTP ' + status), null);
                return;
            }
            var parsed = safeJsonParse(responseBody);
            if (!parsed || !parsed.attachment) {
                callback(new Error('Invalid attachment response'), null);
                return;
            }
            callback(null, parsed.attachment);
        });
    }

    function updatePresence() {
        var profileId = manager.profileId;
        var account = accountFor(profileId);
        var options = manager.options || {};
        var gateway = manager.gateway;

        if (!profileId || !account) {
            disconnectGateway();
            return;
        }
        if (!options.enabled) {
            disconnectGateway();
            return;
        }

        var track = buildTrack();
        if (!track || (!track.playing && options.hideWhenPaused !== false)) {
            if (gateway && gateway.isReady()) sendEmptyPresence(gateway);
            else if (gateway && !gateway.isConnected()) { /* nothing */ }
            else if (gateway && !gateway.isReady() && !track) {
                // Do not keep a pending connection if there is nothing to show.
                disconnectGateway();
            }
            return;
        }

        if (!manager.authToken) {
            refreshAccountToken(profileId, false, function (err, token) {
                if (err || !token) {
                    if (err && err.message !== 'not_logged_in') logInfo('Discord token unavailable: ' + err.message);
                    disconnectGateway();
                    return;
                }
                if (manager.profileId !== profileId) return;
                manager.authToken = token;
                ensureGateway('Bearer ' + token);
                requestUpdate();
            });
            return;
        }

        var authToken = 'Bearer ' + manager.authToken;
        ensureGateway(authToken);
        gateway = manager.gateway;
        if (!gateway || !gateway.isReady()) return;

        var videoId = track.videoId;
        var imageKey = null;

        if (options.animatedArtwork) {
            imageKey = getUsableAnimated(videoId);
            if (!imageKey) scheduleAnimatedArtwork(videoId);
        }
        if (!imageKey) {
            imageKey = manager.artworkAssets[videoId] || null;
            if (!imageKey && !manager.artworkFailed[videoId]) {
                if (manager.artworkLookupVideoId) return;
                lookupExternalArtwork(videoId, manager.authToken, account.clientId);
                return;
            }
        }

        var activity = buildActivity(track, imageKey);
        var payload = presencePayload(activity, gateway.getStatus());
        sendPayload(gateway, payload);
    }

    /*
     * OAuth helpers.
     */
    function completeAuthorization(code, pending, callback) {
        var form = queryString({
            client_id: pending.clientId,
            grant_type: 'authorization_code',
            code: code,
            redirect_uri: redirectUri,
            code_verifier: pending.verifier
        });
        httpRequest('POST', TOKEN_URL, {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT
        }, form, false, function (err, status, body) {
            if (err) {
                callback(err);
                return;
            }
            var tokens = safeJsonParse(body);
            if (status !== 200 || !tokens || !tokens.access_token || !tokens.refresh_token) {
                callback(new Error('Discord login failed (HTTP ' + status + ')'));
                return;
            }
            httpRequest('GET', DISCORD_API + '/users/@me', {
                'Authorization': 'Bearer ' + tokens.access_token,
                'User-Agent': USER_AGENT
            }, null, false, function (userErr, userStatus, userBody) {
                var user = null;
                if (!userErr && userStatus === 200) {
                    var parsedUser = safeJsonParse(userBody);
                    if (parsedUser) {
                        user = {
                            id: asString(parsedUser.id),
                            username: asString(parsedUser.username),
                            globalName: asString(parsedUser.global_name)
                        };
                    }
                }
                var account = {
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
                store.accounts[pending.profileId] = account;
                saveStore();

                if (manager.profileId === pending.profileId) {
                    // New login: reconnect the gateway with the new account on the next update.
                    disconnectGateway();
                    resetArtworkCaches();
                    requestUpdate();
                }
                callback(null, account);
            });
        });
    }

    function renderCallbackPage(title, message, returnUrl, isError) {
        var safeTitle = escapeHtml(title);
        var safeMessage = escapeHtml(message);
        var safeReturnUrl = escapeHtml(returnUrl || defaultReturnUrl);
        var redirectScript = returnUrl ? ('window.setTimeout(function(){ window.location.replace(' + JSON.stringify(returnUrl).replace(/</g, '\\u003c') + '); }, ' + (isError ? '4000' : '1600') + ');') : '';
        return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
            '<title>' + safeTitle + '</title><style>' +
            'html,body{margin:0;height:100%;background:#0b0714;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;}' +
            'body{display:flex;align-items:center;justify-content:center;}' +
            '.card{max-width:820px;margin:32px;padding:48px 56px;border-radius:28px;background:linear-gradient(135deg,#1c0f33,#2a0d3f 55%,#38103f);box-shadow:0 0 90px rgba(255,45,160,.35);border:1px solid rgba(255,90,190,.35);text-align:center;}' +
            'h1{font-size:52px;margin:0 0 18px;background:linear-gradient(90deg,#ff35c8,#b13bff 55%,#3d5bff);-webkit-background-clip:text;background-clip:text;color:transparent;}' +
            'p{font-size:26px;line-height:1.45;margin:0 0 22px;color:#f3e9ff;}' +
            'a{display:inline-block;margin-top:8px;padding:14px 26px;border-radius:999px;background:linear-gradient(90deg,#ff2fb3,#7a3cff);color:#fff;text-decoration:none;font-size:22px;font-weight:700;}' +
            '</style></head><body><div class="card"><h1>' + safeTitle + '</h1><p>' + safeMessage + '</p>' +
            '<a href="' + safeReturnUrl + '">Return to YouTube Unchanged</a></div>' +
            '<script>' + redirectScript + '</script></body></html>';
    }

    /*
     * Routes.
     */
    // CORS + preflight for every /discord endpoint. Using app.use here works with
    // Express 4 and Express 5 alike (wildcard route strings differ between them).
    app.use('/discord', function (req, res, next) {
        var origin = req.headers && req.headers.origin;
        if (origin && !isAllowedOrigin(origin)) {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Forbidden origin');
            return;
        }
        if (origin) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
        }
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            res.end();
            return;
        }
        next();
    });

    app.get('/discord/status', apiRoute(function (req, res) {
        var profileId = asString(req.query && req.query.profileId);
        var account = accountFor(profileId);
        var response = {
            service: 'ok',
            redirectUri: redirectUri,
            profileId: profileId || null,
            connected: !!account,
            gatewayReady: !!(manager.gateway && manager.gateway.isReady()),
            activeProfileId: manager.profileId
        };
        if (account) {
            response.username = userName(account);
            response.discordId = account.user && account.user.id || '';
            response.profileName = account.profileName || '';
            response.linkedAt = account.updatedAt || 0;
        }
        sendJson(res, 200, response);
    }));

    app.post('/discord/state', apiRoute(function (req, res) {
        readRequestBody(req, 64 * 1024, function (err, body) {
            if (err) { sendJson(res, 400, { error: 'invalid_body' }); return; }
            var profileId = asString(body.profileId) || null;
            var profileName = asString(body.profileName);
            var rawOptions = body.options && typeof body.options === 'object' ? body.options : {};
            var options = {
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

            switchProfile(profileId, profileName);
            manager.profileName = profileName || manager.profileName;
            var optionsChanged = JSON.stringify(options) !== JSON.stringify(manager.options);
            manager.options = options;
            if (manager.gateway) manager.gateway.setOnlyWhenOnlineElsewhere(options.onlyWhenOnlineElsewhere !== false);

            if (!options.enabled) {
                manager.state = null;
                disconnectGateway();
                sendJson(res, 200, { ok: true, active: false });
                return;
            }

            var videoId = asString(body.videoId);
            var title = asString(body.title);
            var channel = asString(body.channel);
            if (!videoId || !trimText(title) || !trimText(channel)) {
                manager.state = null;
            } else {
                manager.state = {
                    videoId: videoId,
                    title: title,
                    channel: channel,
                    positionMs: Math.max(0, asNumber(body.positionMs, 0)),
                    durationMs: Math.max(0, asNumber(body.durationMs, 0)),
                    isLive: body.isLive === true,
                    playing: body.playing === true,
                    receivedAt: Date.now()
                };
            }
            if (optionsChanged) cancelPendingUpdate();
            requestUpdate();
            sendJson(res, 200, { ok: true, active: !!accountFor(profileId) });
        });
    }));

    app.post('/discord/oauth/start', apiRoute(function (req, res) {
        readRequestBody(req, 16 * 1024, function (err, body) {
            if (err) { sendJson(res, 400, { error: 'invalid_body' }); return; }
            var profileId = asString(body.profileId);
            var profileName = asString(body.profileName);
            var clientId = asString(body.clientId).replace(/^\s+|\s+$/g, '');
            var returnUrl = isAllowedReturnUrl(body.returnUrl) ? body.returnUrl : defaultReturnUrl;
            if (!profileId) { sendJson(res, 400, { error: 'missing_profile' }); return; }
            if (!/^\d{15,25}$/.test(clientId)) { sendJson(res, 400, { error: 'invalid_client_id' }); return; }

            var now = Date.now();
            for (var stateKey in pendingAuth) {
                if (Object.prototype.hasOwnProperty.call(pendingAuth, stateKey) && pendingAuth[stateKey].expiresAt < now) {
                    delete pendingAuth[stateKey];
                }
            }

            var state = randomBase64url(16);
            var verifier = randomBase64url(32);
            var challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
            pendingAuth[state] = {
                verifier: verifier,
                profileId: profileId,
                profileName: profileName,
                clientId: clientId,
                returnUrl: returnUrl,
                expiresAt: now + PENDING_AUTH_TTL_MS
            };
            var authorizeUrl = AUTHORIZE_URL + '?' + queryString({
                client_id: clientId,
                response_type: 'code',
                redirect_uri: redirectUri,
                scope: OAUTH_SCOPES,
                state: state,
                code_challenge: challenge,
                code_challenge_method: 'S256'
            });
            sendJson(res, 200, { url: authorizeUrl, redirectUri: redirectUri });
        });
    }));

    app.get('/discord/oauth/callback', function (req, res) {
        var query = req.query || {};
        var state = asString(query.state);
        var pending = state ? pendingAuth[state] : null;
        if (state) delete pendingAuth[state];
        var returnUrl = pending && isAllowedReturnUrl(pending.returnUrl) ? pending.returnUrl : defaultReturnUrl;

        if (asString(query.error)) {
            sendHtml(res, 400, renderCallbackPage('Discord login canceled', 'Discord did not authorize YouTube Unchanged. You can close this page and try again from Settings.', returnUrl, true));
            return;
        }
        if (!pending || pending.expiresAt < Date.now()) {
            sendHtml(res, 400, renderCallbackPage('Discord login expired', 'This login session is no longer valid. Return to YouTube Unchanged and press Connect again.', returnUrl, true));
            return;
        }
        var code = asString(query.code);
        if (!code) {
            sendHtml(res, 400, renderCallbackPage('Discord login failed', 'Discord did not return an authorization code.', returnUrl, true));
            return;
        }
        completeAuthorization(code, pending, function (err, account) {
            if (err) {
                logInfo('Discord login failed: ' + (err && err.message));
                sendHtml(res, 500, renderCallbackPage('Discord login failed', err && err.message ? err.message : 'Could not complete Discord login.', returnUrl, true));
                return;
            }
            var name = userName(account) || 'Discord';
            var profileName = trimText(pending.profileName) || 'your YouTube profile';
            sendHtml(res, 200, renderCallbackPage('Discord connected', name + ' is now linked to ' + profileName + '. Returning to YouTube Unchanged...', returnUrl, false));
        });
    });

    app.post('/discord/oauth/logout', apiRoute(function (req, res) {
        readRequestBody(req, 16 * 1024, function (err, body) {
            if (err) { sendJson(res, 400, { error: 'invalid_body' }); return; }
            var profileId = asString(body.profileId);
            var account = profileId ? store.accounts[profileId] : null;
            if (account) {
                delete store.accounts[profileId];
                saveStore();
                if (manager.profileId === profileId) {
                    disconnectGateway();
                    resetArtworkCaches();
                    manager.context++;
                }
                var refreshToken = account.token && account.token.refreshToken;
                if (refreshToken && account.clientId) {
                    var form = queryString({
                        token: refreshToken,
                        token_type_hint: 'refresh_token',
                        client_id: account.clientId
                    });
                    httpRequest('POST', REVOKE_URL, {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'User-Agent': USER_AGENT
                    }, form, false, function () {});
                }
            }
            sendJson(res, 200, { ok: true, connected: false });
        });
    }));

    logInfo('Mounted on ' + serviceOrigin + ' (redirect ' + redirectUri + ')');
    return {
        redirectUri: redirectUri,
        // Exposed for tests.
        _getManager: function () { return manager; },
        _getStore: function () { return store; }
    };
}

attachDiscordRpc._test = {
    GatewaySocket: GatewaySocket,
    DiscordGateway: DiscordGateway,
    presencePayload: function (activity, status) {
        return JSON.stringify({ op: OPCODE_PRESENCE_UPDATE, d: { since: 0, activities: activity ? [activity] : [], status: status || 'online', afk: true } });
    }
};

module.exports = attachDiscordRpc;

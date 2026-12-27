package com.yu.companion;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.net.UnknownHostException;

import okhttp3.Dns;
import okhttp3.FormBody;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.BufferedSource;

public class DiscordRpcBackend {
    static final int PORT = 8100;
    static final String API = "https://discord.com/api/v10";
    static final String AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
    static final String REDIRECT_URI = "http://localhost:8100/discord/oauth/callback";
    static final String QR_HELPER_URL = "https://batch-data.github.io/ytu/oauth.html";
    static final String RELAY_BASE = "https://ntfy.adminforge.de";
    static final String SCOPES = "openid sdk.social_layer_presence";
    static final long REFRESH_BEFORE_MS = 24L * 60 * 60 * 1000;
    static final long MIN_UPDATE_INTERVAL_MS = 5000;
    static final long PENDING_TTL_MS = 15L * 60 * 1000;
    static final int MAX_TEXT = 128;
    static final int MAX_BUTTON = 32;
    static final String DEFAULT_ACTIVITY_NAME = "YouTube Unchanged on TV";
    static final String CUSTOM_UA = "YouTubeUnchanged-Companion/1.0";

    final Context context;
    final OkHttpClient http;
    LocalProxy localProxy;
    final ScheduledExecutorService exec = Executors.newSingleThreadScheduledExecutor();
    final Object storeLock = new Object();
    final Map<String, JSONObject> pending = new HashMap<>();
    final Map<String, JSONObject> qrPending = new HashMap<>();
    final Map<String, okhttp3.Call> qrCalls = new HashMap<>();
    final SecureRandom random = new SecureRandom();

    JSONObject store;
    File storeFile;
    ServerSocket server;
    volatile boolean running;

    // Manager state (only touched on `exec`, except volatile reads for status)
    volatile String profileId;
    JSONObject state;
    JSONObject options = new JSONObject();
    String authToken;
    WebSocket gateway;
    String gatewayToken;
    volatile boolean gatewayReady;
    volatile String gatewayStatus = "invisible";
    volatile String preferredStatus = "online";
    volatile String otherSessionStatus = null;
    volatile String otherSessionClient = null;
    volatile String otherSessionOs = null;
    volatile String activeIdentifyClient = null;
    String ownClientInfo = "";
    final Set<String> ownSessionIds = new HashSet<>();
    String gatewaySessionId;
    String gatewayResumeUrl;
    int gatewaySeq;
    boolean gatewayRefused;
    boolean gatewayAuthRetried;
    long lastUpdateAt;
    String lastPayload;
    ScheduledFuture<?> pendingUpdate;
    ScheduledFuture<?> hbFirst;
    ScheduledFuture<?> hbTimer;
    ScheduledFuture<?> reconnectTimer;
    boolean hbAck = true;
    int failedConnects;
    final Map<String, String> artCache = new HashMap<>();
    final Set<String> artFailed = new HashSet<>();

    public DiscordRpcBackend(Context context) {
        this.context = context.getApplicationContext();
        this.http = new OkHttpClient.Builder()
                .dns(new Dns() {
                    @Override public List<InetAddress> lookup(String hostname) throws UnknownHostException {
                        List<InetAddress> all = Dns.SYSTEM.lookup(hostname);
                        List<InetAddress> v4 = new ArrayList<>();
                        for (InetAddress a : all) if (a instanceof Inet4Address) v4.add(a);
                        return v4.isEmpty() ? all : v4;
                    }
                })
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(20, TimeUnit.SECONDS)
                .build();
        this.storeFile = new File(this.context.getFilesDir(), "discord-rpc.json");
        loadStore();
    }

    // ------------------------------------------------------------------
    // Store
    // ------------------------------------------------------------------
    void loadStore() {
        synchronized (storeLock) {
            try {
                if (storeFile.exists()) {
                    String text = readFile(storeFile);
                    JSONObject parsed = new JSONObject(text);
                    if (parsed.optJSONObject("accounts") != null) {
                        store = parsed;
                        return;
                    }
                }
            } catch (Exception ignored) { }
            store = new JSONObject();
            try { store.put("accounts", new JSONObject()); } catch (Exception ignored) { }
        }
    }

    void saveStore() {
        synchronized (storeLock) {
            try {
                File tmp = new File(storeFile.getParentFile(), storeFile.getName() + ".tmp");
                FileOutputStream fos = new FileOutputStream(tmp);
                fos.write(store.toString(2).getBytes(StandardCharsets.UTF_8));
                fos.close();
                if (storeFile.exists()) storeFile.delete();
                tmp.renameTo(storeFile);
            } catch (Exception ignored) { }
        }
    }

    static String readFile(File file) throws IOException {
        InputStream in = new java.io.FileInputStream(file);
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        in.close();
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    JSONObject getAccount(String pid) {
        if (pid == null || pid.isEmpty()) return null;
        synchronized (storeLock) {
            JSONObject accs = store.optJSONObject("accounts");
            if (accs == null) return null;
            JSONObject acc = accs.optJSONObject(pid);
            if (acc == null) return null;
            JSONObject token = acc.optJSONObject("token");
            if (token == null || token.optString("refreshToken", "").isEmpty()) return null;
            return acc;
        }
    }

    void putAccount(String pid, JSONObject account) {
        synchronized (storeLock) {
            JSONObject accs = store.optJSONObject("accounts");
            if (accs == null) { accs = new JSONObject(); try { store.put("accounts", accs); } catch (Exception ignored) { } }
            try { accs.put(pid, account); } catch (Exception ignored) { }
            saveStore();
        }
    }

    JSONObject removeAccount(String pid) {
        synchronized (storeLock) {
            JSONObject accs = store.optJSONObject("accounts");
            if (accs == null) return null;
            JSONObject acc = accs.optJSONObject(pid);
            if (acc != null) { accs.remove(pid); saveStore(); }
            return acc;
        }
    }

    // ------------------------------------------------------------------
    // HTTP server
    // ------------------------------------------------------------------
    void start() {
        running = true;
        localProxy = new LocalProxy();
        localProxy.start();
        Thread serverThread = new Thread(new Runnable() {
            @Override public void run() { serveLoop(); }
        }, "yu-http");
        serverThread.setDaemon(true);
        serverThread.start();
    }

    void stop() {
        running = false;
        if (localProxy != null) localProxy.stop();
        try { if (server != null) server.close(); } catch (Exception ignored) { }
        exec.execute(new Runnable() { @Override public void run() { disconnectGateway(); } });
        exec.shutdown();
    }

    void serveLoop() {
        try {
            server = new ServerSocket(PORT, 50, InetAddress.getByName("127.0.0.1"));
            server.setReuseAddress(true);
            while (running) {
                final Socket socket = server.accept();
                Thread t = new Thread(new Runnable() {
                    @Override public void run() { handleSocket(socket); }
                });
                t.setDaemon(true);
                t.start();
            }
        } catch (Exception e) {
            if (running) {
                try { Thread.sleep(1500); } catch (InterruptedException ignored) { }
                if (running) serveLoop();
            }
        }
    }

    static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') break;
            if (c != '\r') bos.write(c);
        }
        if (c == -1 && bos.size() == 0) return null;
        return bos.toString("UTF-8");
    }

    static byte[] readN(InputStream in, int n) throws IOException {
        byte[] data = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(data, off, n - off);
            if (r < 0) break;
            off += r;
        }
        if (off == n) return data;
        byte[] out = new byte[off];
        System.arraycopy(data, 0, out, 0, off);
        return out;
    }

    static Map<String, String> parseQuery(String q) {
        Map<String, String> map = new HashMap<>();
        if (q == null || q.isEmpty()) return map;
        String[] parts = q.split("&");
        for (String p : parts) {
            int idx = p.indexOf('=');
            try {
                String k = idx >= 0 ? URLDecoder.decode(p.substring(0, idx), "UTF-8") : URLDecoder.decode(p, "UTF-8");
                String v = idx >= 0 ? URLDecoder.decode(p.substring(idx + 1), "UTF-8") : "";
                map.put(k, v);
            } catch (Exception ignored) { }
        }
        return map;
    }

    static boolean isAllowedOrigin(String origin) {
        if (origin == null || origin.isEmpty()) return true;
        String o = origin.toLowerCase(Locale.ROOT);
        return o.matches("^https?://(www\\.|m\\.)?youtube\\.com$") || o.matches("^https?://(localhost|127\\.0\\.0\\.1)(:\\d+)?$");
    }

    void handleSocket(Socket socket) {
        try {
            socket.setSoTimeout(15000);
            InputStream in = socket.getInputStream();
            OutputStream out = socket.getOutputStream();
            String requestLine = readLine(in);
            if (requestLine == null) { socket.close(); return; }
            String[] rl = requestLine.split(" ");
            if (rl.length < 2) { socket.close(); return; }
            String method = rl[0].toUpperCase(Locale.ROOT);
            String target = rl[1];
            Map<String, String> headers = new HashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int idx = line.indexOf(':');
                if (idx > 0) headers.put(line.substring(0, idx).trim().toLowerCase(Locale.ROOT), line.substring(idx + 1).trim());
            }
            int contentLength = 0;
            try { contentLength = Integer.parseInt(headers.containsKey("content-length") ? headers.get("content-length") : "0"); } catch (Exception ignored) { }
            byte[] bodyBytes = contentLength > 0 ? readN(in, contentLength) : new byte[0];
            String body = new String(bodyBytes, StandardCharsets.UTF_8);
            String path = target;
            String query = "";
            int q = target.indexOf('?');
            if (q >= 0) { path = target.substring(0, q); query = target.substring(q + 1); }

            String origin = headers.get("origin");
            if (!isAllowedOrigin(origin)) {
                writeResponse(out, 403, "text/plain; charset=utf-8", "Forbidden origin", null);
                socket.close();
                return;
            }
            Map<String, String> extra = new HashMap<>();
            if (origin != null) {
                extra.put("Access-Control-Allow-Origin", origin);
                extra.put("Vary", "Origin");
            }
            extra.put("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
            extra.put("Access-Control-Allow-Headers", "Content-Type");
            extra.put("Cache-Control", "no-store");

            if ("OPTIONS".equals(method)) {
                writeResponse(out, 204, "text/plain", "", extra);
                socket.close();
                return;
            }

            if ("/discord/status".equals(path) && "GET".equals(method)) {
                String pid = parseQuery(query).get("profileId");
                writeResponse(out, 200, "application/json; charset=utf-8", statusJson(pid), extra);
            } else if ("/discord/state".equals(path) && "POST".equals(method)) {
                onState(body);
                writeResponse(out, 200, "application/json; charset=utf-8", "{\"ok\":true}", extra);
            } else if ("/discord/oauth/start".equals(path) && "POST".equals(method)) {
                JSONObject res = startAuthorization(body);
                writeResponse(out, res.has("error") ? 400 : 200, "application/json; charset=utf-8", res.toString(), extra);
            } else if ("/discord/oauth/logout".equals(path) && "POST".equals(method)) {
                logoutRequest(body);
                writeResponse(out, 200, "application/json; charset=utf-8", "{\"ok\":true,\"connected\":false}", extra);
            } else if ("/discord/qr/start".equals(path) && "POST".equals(method)) {
                JSONObject res = startQrAuthorization(body);
                writeResponse(out, res.has("error") ? 400 : 200, "application/json; charset=utf-8", res.toString(), extra);
            } else if ("/discord/qr/poll".equals(path) && "GET".equals(method)) {
                String st = parseQuery(query).get("state");
                JSONObject res = pollQrAuthorization(st);
                writeResponse(out, 200, "application/json; charset=utf-8", res.toString(), extra);
            } else if ("/discord/oauth/callback".equals(path) && "GET".equals(method)) {
                CallbackPage page = handleCallback(parseQuery(query));
                writeResponse(out, page.status, "text/html; charset=utf-8", page.html, extra);
            } else {
                writeResponse(out, 404, "application/json; charset=utf-8", "{\"error\":\"not_found\"}", extra);
            }
            socket.close();
        } catch (Exception e) {
            try { socket.close(); } catch (Exception ignored) { }
        }
    }

    void writeResponse(OutputStream out, int status, String contentType, String body, Map<String, String> extra) throws IOException {
        byte[] bytes = body == null ? new byte[0] : body.getBytes(StandardCharsets.UTF_8);
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(status).append(" ").append(status >= 200 && status < 300 ? "OK" : "Error").append("\r\n");
        sb.append("Content-Type: ").append(contentType).append("\r\n");
        sb.append("Content-Length: ").append(bytes.length).append("\r\n");
        sb.append("Connection: close\r\n");
        if (extra != null) {
            for (Map.Entry<String, String> e : extra.entrySet()) sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
        }
        sb.append("\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        if (bytes.length > 0) out.write(bytes);
        out.flush();
    }

    String statusJson(String pid) {
        try {
            JSONObject res = new JSONObject();
            res.put("service", "ok");
            res.put("mode", "service");
            res.put("redirectUri", REDIRECT_URI);
            res.put("profileId", pid == null ? JSONObject.NULL : pid);
            JSONObject acc = getAccount(pid);
            res.put("connected", acc != null);
            res.put("gatewayReady", gatewayReady);
            res.put("activeProfileId", profileId == null ? JSONObject.NULL : profileId);
            res.put("presenceStatus", gatewayStatus);
            res.put("preferredStatus", preferredStatus);
            res.put("onlineElsewhere", otherSessionStatus != null);
            res.put("otherSessionStatus", otherSessionStatus == null ? JSONObject.NULL : otherSessionStatus);
            res.put("onlyWhenOnlineElsewhere", options.optBoolean("onlyWhenOnlineElsewhere", true));
            res.put("mirroredPlatform", activeIdentifyClient == null ? JSONObject.NULL : activeIdentifyClient);
            res.put("otherSessionPlatform", otherSessionClient == null ? JSONObject.NULL : otherSessionClient);
            res.put("ownClientInfo", ownClientInfo);
            if (acc != null) {
                res.put("username", userName(acc));
                JSONObject user = acc.optJSONObject("user");
                res.put("discordId", user == null ? "" : user.optString("id", ""));
                res.put("profileName", acc.optString("profileName", ""));
                res.put("linkedAt", acc.optLong("updatedAt", 0));
            }
            return res.toString();
        } catch (Exception e) {
            return "{\"connected\":false,\"serviceUnavailable\":true}";
        }
    }

    static String userName(JSONObject account) {
        if (account == null) return "";
        JSONObject user = account.optJSONObject("user");
        if (user == null) return "";
        String name = user.optString("globalName", "").trim();
        if (name.isEmpty()) name = user.optString("username", "").trim();
        return name;
    }

    // ------------------------------------------------------------------
    // OAuth
    // ------------------------------------------------------------------
    static String base64Url(byte[] data) {
        String s = android.util.Base64.encodeToString(data, android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP | android.util.Base64.NO_PADDING);
        return s;
    }

    String randomBase64Url(int bytes) {
        byte[] b = new byte[bytes];
        random.nextBytes(b);
        return base64Url(b);
    }

    String sha256Challenge(String verifier) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        return base64Url(md.digest(verifier.getBytes(StandardCharsets.US_ASCII)));
    }

    static String formEncode(Map<String, String> params) throws Exception {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : params.entrySet()) {
            if (sb.length() > 0) sb.append('&');
            sb.append(URLEncoder.encode(e.getKey(), "UTF-8")).append('=').append(URLEncoder.encode(e.getValue(), "UTF-8"));
        }
        return sb.toString();
    }

    static class HttpResult { int code; String body; }

    HttpResult httpCall(String method, String url, Map<String, String> headers, String body, boolean form) {
        HttpResult res = new HttpResult();
        try {
            Request.Builder rb = new Request.Builder().url(url);
            if (headers != null) for (Map.Entry<String, String> e : headers.entrySet()) rb.header(e.getKey(), e.getValue());
            if (body != null) {
                MediaType mt = MediaType.parse(form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8");
                rb.method(method, RequestBody.create(mt, body));
            } else if ("GET".equals(method)) {
                rb.get();
            } else {
                rb.method(method, RequestBody.create(null, new byte[0]));
            }
            Response r = http.newCall(rb.build()).execute();
            res.code = r.code();
            res.body = r.body() == null ? "" : r.body().string();
            r.close();
        } catch (Exception e) {
            res.code = 0;
            res.body = e.getMessage() == null ? "network_error" : e.getMessage();
        }
        return res;
    }

    JSONObject startAuthorization(String body) {
        JSONObject res = new JSONObject();
        try {
            JSONObject req = new JSONObject(body);
            String pid = req.optString("profileId", "");
            String pname = req.optString("profileName", "");
            String clientId = req.optString("clientId", "").trim();
            if (pid.isEmpty()) { res.put("error", "missing_profile"); return res; }
            if (!clientId.matches("^\\d{15,25}$")) { res.put("error", "invalid_client_id"); return res; }
            long now = System.currentTimeMillis();
            synchronized (pending) {
                List<String> expired = new ArrayList<>();
                for (Map.Entry<String, JSONObject> e : pending.entrySet()) {
                    if (e.getValue().optLong("expiresAt", 0) < now) expired.add(e.getKey());
                }
                for (String k : expired) pending.remove(k);
            }
            String state = randomBase64Url(16);
            String verifier = randomBase64Url(32);
            String challenge = sha256Challenge(verifier);
            JSONObject p = new JSONObject();
            p.put("verifier", verifier);
            p.put("profileId", pid);
            p.put("profileName", pname);
            p.put("clientId", clientId);
            p.put("expiresAt", now + PENDING_TTL_MS);
            synchronized (pending) { pending.put(state, p); }
            String url = AUTHORIZE_URL + "?" + formEncode(new java.util.LinkedHashMap<String, String>() {{
                put("client_id", clientId);
                put("response_type", "code");
                put("redirect_uri", REDIRECT_URI);
                put("scope", SCOPES);
                put("state", state);
                put("code_challenge", challenge);
                put("code_challenge_method", "S256");
            }});
            res.put("url", url);
            res.put("redirectUri", REDIRECT_URI);
            res.put("externalBrowser", true);
            try {
                Intent i = new Intent(context, LoginActivity.class);
                i.putExtra("url", url);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(i);
            } catch (Exception e) {
                res.put("browserError", String.valueOf(e.getMessage()));
            }
        } catch (Exception e) {
            try { res.put("error", "invalid_body"); } catch (Exception ignored) { }
        }
        return res;
    }

    JSONObject startQrAuthorization(String body) {
        JSONObject res = new JSONObject();
        try {
            JSONObject req = new JSONObject(body);
            String pid = req.optString("profileId", "");
            String pname = req.optString("profileName", "");
            String clientId = req.optString("clientId", "").trim();
            if (pid.isEmpty()) { res.put("error", "missing_profile"); return res; }
            if (!clientId.matches("^\\d{15,25}$")) { res.put("error", "invalid_client_id"); return res; }
            long now = System.currentTimeMillis();
            synchronized (qrPending) {
                List<String> expired = new ArrayList<>();
                for (Map.Entry<String, JSONObject> e : qrPending.entrySet()) {
                    if (e.getValue().optLong("expiresAt", 0) < now) expired.add(e.getKey());
                }
                for (String k : expired) qrPending.remove(k);
            }
            String state = randomBase64Url(16);
            String verifier = randomBase64Url(32);
            String challenge = sha256Challenge(verifier);
            JSONObject p = new JSONObject();
            p.put("verifier", verifier);
            p.put("profileId", pid);
            p.put("profileName", pname);
            p.put("clientId", clientId);
            p.put("challenge", challenge);
            p.put("redirectUri", QR_HELPER_URL);
            p.put("expiresAt", now + PENDING_TTL_MS);
            p.put("status", "pending");
            p.put("username", "");
            p.put("error", "");
            synchronized (qrPending) { qrPending.put(state, p); }
            startQrStream(state, p);
            String qrUrl = QR_HELPER_URL + "?" + formEncode(new java.util.LinkedHashMap<String, String>() {{
                put("state", state);
                put("challenge", challenge);
                put("client_id", clientId);
            }});
            res.put("qrUrl", qrUrl);
            res.put("state", state);
        } catch (Exception e) {
            try { res.put("error", "invalid_body"); } catch (Exception ignored) { }
        }
        return res;
    }

    JSONObject pollQrAuthorization(String state) {
        JSONObject res = new JSONObject();
        try {
            if (state == null || state.isEmpty()) { res.put("status", "expired"); return res; }
            JSONObject p;
            synchronized (qrPending) { p = qrPending.get(state); }
            if (p == null) { res.put("status", "expired"); return res; }
            synchronized (p) {
                if (p.optLong("expiresAt", 0) < System.currentTimeMillis()) {
                    synchronized (qrPending) { qrPending.remove(state); }
                    cancelQrStream(state);
                    res.put("status", "expired");
                    return res;
                }
                String status = p.optString("status", "pending");
                if ("success".equals(status)) {
                    res.put("status", "success");
                    res.put("username", p.optString("username", "Discord"));
                    synchronized (qrPending) { qrPending.remove(state); }
                    cancelQrStream(state);
                } else if ("error".equals(status)) {
                    res.put("status", "error");
                    res.put("error", p.optString("error", "Discord login failed"));
                    synchronized (qrPending) { qrPending.remove(state); }
                    cancelQrStream(state);
                } else {
                    res.put("status", "pending");
                }
            }
        } catch (Exception e) {
            try { res.put("status", "pending"); } catch (Exception ignored) { }
        }
        return res;
    }

    void cancelQrStream(String state) {
        okhttp3.Call c;
        synchronized (qrCalls) { c = qrCalls.remove(state); }
        if (c != null) { try { c.cancel(); } catch (Exception ignored) { } }
    }

    void startQrStream(final String state, final JSONObject p) {
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                okhttp3.Call call = null;
                try {
                    Request req = new Request.Builder().url(RELAY_BASE + "/ytu-discord-" + state + "/json").build();
                    call = http.newCall(req);
                    synchronized (qrCalls) { qrCalls.put(state, call); }
                    Response resp = call.execute();
                    if (resp.code() != 200 || resp.body() == null) {
                        synchronized (p) { p.put("status", "error"); p.put("error", "Relay unavailable (HTTP " + resp.code() + ")"); }
                        return;
                    }
                    okio.BufferedSource source = resp.body().source();
                    String line;
                    while ((line = source.readUtf8Line()) != null) {
                        line = line.trim();
                        if (line.isEmpty()) continue;
                        JSONObject obj;
                        try { obj = new JSONObject(line); } catch (Exception e) { continue; }
                        if (!"message".equals(obj.optString("event", "")) || !obj.has("message")) continue;
                        String message = obj.optString("message", "");
                        if (message.startsWith("ERR:")) {
                            synchronized (p) { p.put("status", "error"); p.put("error", message.substring(4)); }
                        } else {
                            try {
                                JSONObject account = completeAuthorization(message, p, QR_HELPER_URL);
                                final String pid = p.getString("profileId");
                                synchronized (p) {
                                    p.put("status", "success");
                                    p.put("username", userName(account).isEmpty() ? "Discord" : userName(account));
                                }
                                exec.execute(new Runnable() {
                                    @Override public void run() {
                                        if (pid.equals(profileId)) {
                                            disconnectGateway();
                                            artCache.clear();
                                            artFailed.clear();
                                            scheduleUpdate(0);
                                        }
                                    }
                                });
                            } catch (Exception e) {
                                synchronized (p) { p.put("status", "error"); p.put("error", e.getMessage() == null ? "Discord login failed" : e.getMessage()); }
                            }
                        }
                        break;
                    }
                } catch (Exception e) {
                    try { synchronized (p) { if ("pending".equals(p.optString("status", "pending"))) { p.put("status", "pending"); } } } catch (Exception ignored) { }
                } finally {
                    synchronized (qrCalls) { qrCalls.remove(state); }
                    if (call != null && !call.isCanceled()) { try { call.cancel(); } catch (Exception ignored) { } }
                }
            }
        }, "yu-qr-" + state);
        t.setDaemon(true);
        t.start();
    }

    JSONObject completeAuthorization(String code, JSONObject p, String redirectUri) throws Exception {
        String pid = p.getString("profileId");
        String pname = p.optString("profileName", "");
        String clientId = p.getString("clientId");
        String verifier = p.getString("verifier");
        java.util.LinkedHashMap<String, String> form = new java.util.LinkedHashMap<>();
        form.put("client_id", clientId);
        form.put("grant_type", "authorization_code");
        form.put("code", code);
        form.put("redirect_uri", redirectUri);
        form.put("code_verifier", verifier);
        HttpResult tokenRes = httpCall("POST", API + "/oauth2/token", null, formEncode(form), true);
        if (tokenRes.code != 200) throw new Exception("Discord rejected the login (HTTP " + tokenRes.code + ")");
        JSONObject tokens = new JSONObject(tokenRes.body);
        String access = tokens.optString("access_token", "");
        String refresh = tokens.optString("refresh_token", "");
        if (access.isEmpty() || refresh.isEmpty()) throw new Exception("Discord did not return tokens");
        Map<String, String> auth = new HashMap<>();
        auth.put("Authorization", "Bearer " + access);
        HttpResult userRes = httpCall("GET", API + "/users/@me", auth, null, false);
        JSONObject user = new JSONObject();
        if (userRes.code == 200) {
            JSONObject u = new JSONObject(userRes.body);
            user.put("id", u.optString("id", ""));
            user.put("username", u.optString("username", ""));
            user.put("globalName", u.optString("global_name", ""));
        } else {
            user.put("id", ""); user.put("username", ""); user.put("globalName", "");
        }
        JSONObject token = new JSONObject();
        token.put("accessToken", access);
        token.put("refreshToken", refresh);
        token.put("expiresAt", System.currentTimeMillis() + tokens.optLong("expires_in", 604800) * 1000L);
        token.put("tokenType", tokens.optString("token_type", "Bearer"));
        token.put("scope", tokens.optString("scope", ""));
        JSONObject account = new JSONObject();
        account.put("profileId", pid);
        account.put("profileName", pname);
        account.put("clientId", clientId);
        account.put("updatedAt", System.currentTimeMillis());
        account.put("token", token);
        account.put("user", user);
        putAccount(pid, account);
        return account;
    }

    static class CallbackPage { int status; String html; }

    static String escapeHtml(String s) {
        return s == null ? "" : s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    static String htmlPage(String title, String message) {
        return "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
                "<title>" + escapeHtml(title) + "</title><style>" +
                "html,body{margin:0;height:100%;background:#0b0714;color:#fff;font-family:sans-serif}body{display:flex;align-items:center;justify-content:center}" +
                ".card{max-width:780px;margin:24px;padding:44px 50px;border-radius:28px;background:linear-gradient(135deg,#1c0f33,#2a0d3f 55%,#38103f);border:1px solid rgba(255,90,190,.35);box-shadow:0 0 80px rgba(255,45,160,.35);text-align:center}" +
                "h1{font-size:46px;margin:0 0 18px;color:#ff5fd2}p{font-size:26px;line-height:1.5;margin:0;color:#f3e9ff}</style></head>" +
                "<body><div class=\"card\"><h1>" + escapeHtml(title) + "</h1><p>" + escapeHtml(message) + "</p></div></body></html>";
    }

    CallbackPage handleCallback(Map<String, String> query) {
        CallbackPage page = new CallbackPage();
        String state = query.get("state");
        JSONObject p = null;
        if (state != null) synchronized (pending) { p = pending.remove(state); }
        if (query.containsKey("error")) {
            page.status = 400;
            page.html = htmlPage("Discord login canceled", "Discord did not approve the login. You can close this page and try again from YouTube Unchanged.");
            return page;
        }
        if (p == null || p.optLong("expiresAt", 0) < System.currentTimeMillis()) {
            page.status = 400;
            page.html = htmlPage("Discord login expired", "This login session is no longer valid. Return to YouTube Unchanged and press Connect Discord Account again.");
            return page;
        }
        String code = query.get("code");
        if (code == null || code.isEmpty()) {
            page.status = 400;
            page.html = htmlPage("Discord login failed", "Discord did not return an authorization code.");
            return page;
        }
        try {
            final String pid = p.getString("profileId");
            String pname = p.optString("profileName", "");
            String clientId = p.getString("clientId");
            String verifier = p.getString("verifier");
            java.util.LinkedHashMap<String, String> form = new java.util.LinkedHashMap<>();
            form.put("client_id", clientId);
            form.put("grant_type", "authorization_code");
            form.put("code", code);
            form.put("redirect_uri", REDIRECT_URI);
            form.put("code_verifier", verifier);
            HttpResult tokenRes = httpCall("POST", API + "/oauth2/token", null, formEncode(form), true);
            if (tokenRes.code != 200) {
                page.status = 400;
                page.html = htmlPage("Discord login failed", "Discord rejected the login (HTTP " + tokenRes.code + "). Return to YouTube Unchanged and try again.");
                return page;
            }
            JSONObject tokens = new JSONObject(tokenRes.body);
            String access = tokens.optString("access_token", "");
            String refresh = tokens.optString("refresh_token", "");
            if (access.isEmpty() || refresh.isEmpty()) {
                page.status = 400;
                page.html = htmlPage("Discord login failed", "Discord did not return tokens. Return to YouTube Unchanged and try again.");
                return page;
            }
            Map<String, String> auth = new HashMap<>();
            auth.put("Authorization", "Bearer " + access);
            HttpResult userRes = httpCall("GET", API + "/users/@me", auth, null, false);
            JSONObject user = new JSONObject();
            if (userRes.code == 200) {
                JSONObject u = new JSONObject(userRes.body);
                user.put("id", u.optString("id", ""));
                user.put("username", u.optString("username", ""));
                user.put("globalName", u.optString("global_name", ""));
            } else {
                user.put("id", ""); user.put("username", ""); user.put("globalName", "");
            }
            JSONObject token = new JSONObject();
            token.put("accessToken", access);
            token.put("refreshToken", refresh);
            token.put("expiresAt", System.currentTimeMillis() + tokens.optLong("expires_in", 604800) * 1000L);
            token.put("tokenType", tokens.optString("token_type", "Bearer"));
            token.put("scope", tokens.optString("scope", ""));
            JSONObject account = new JSONObject();
            account.put("profileId", pid);
            account.put("profileName", pname);
            account.put("clientId", clientId);
            account.put("updatedAt", System.currentTimeMillis());
            account.put("token", token);
            account.put("user", user);
            putAccount(pid, account);
            final String displayName = userName(account).isEmpty() ? "Discord" : userName(account);
            exec.execute(new Runnable() {
                @Override public void run() {
                    if (pid.equals(profileId)) {
                        disconnectGateway();
                        artCache.clear(); artFailed.clear();
                        scheduleUpdate(0);
                    }
                }
            });
            page.status = 200;
            page.html = htmlPage("Discord connected", displayName + " is now linked. Returning to YouTube Unchanged...");
            scheduleLaunchApp();
        } catch (Exception e) {
            page.status = 500;
            page.html = htmlPage("Discord login failed", e.getMessage() == null ? "Could not complete Discord login." : e.getMessage());
        }
        return page;
    }

    void scheduleLaunchApp() {
        exec.schedule(new Runnable() {
            @Override public void run() {
                try {
                    Intent launch = context.getPackageManager().getLaunchIntentForPackage("io.gh.reisxd.tizentube.cobalt");
                    if (launch != null) {
                        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                        context.startActivity(launch);
                    }
                } catch (Exception ignored) { }
            }
        }, 900, TimeUnit.MILLISECONDS);
    }

    void logoutRequest(String body) {
        final String pid;
        try { pid = new JSONObject(body).optString("profileId", ""); } catch (Exception e) { return; }
        if (pid.isEmpty()) return;
        final JSONObject acc = removeAccount(pid);
        if (acc != null) {
            final String refresh = acc.optJSONObject("token") != null ? acc.optJSONObject("token").optString("refreshToken", "") : "";
            final String clientId = acc.optString("clientId", "");
            if (!refresh.isEmpty() && !clientId.isEmpty()) {
                exec.execute(new Runnable() {
                    @Override public void run() {
                        try {
                            java.util.LinkedHashMap<String, String> form = new java.util.LinkedHashMap<>();
                            form.put("token", refresh);
                            form.put("token_type_hint", "refresh_token");
                            form.put("client_id", clientId);
                            httpCall("POST", API + "/oauth2/token/revoke", null, formEncode(form), true);
                        } catch (Exception ignored) { }
                    }
                });
            }
        }
        exec.execute(new Runnable() {
            @Override public void run() {
                if (pid.equals(profileId)) {
                    disconnectGateway();
                    artCache.clear();
                    artFailed.clear();
                }
            }
        });
    }

    // ------------------------------------------------------------------
    // Token refresh (call on exec thread)
    // ------------------------------------------------------------------
    String getAccessToken(String pid, boolean force) {
        JSONObject acc = getAccount(pid);
        if (acc == null) return null;
        JSONObject token = acc.optJSONObject("token");
        if (token == null) return null;
        long now = System.currentTimeMillis();
        String current = token.optString("accessToken", "");
        long expiresAt = token.optLong("expiresAt", 0);
        if (!force && !current.isEmpty() && now < expiresAt - REFRESH_BEFORE_MS) return current;
        String clientId = acc.optString("clientId", "");
        String refresh = token.optString("refreshToken", "");
        if (clientId.isEmpty() || refresh.isEmpty()) return null;
        java.util.LinkedHashMap<String, String> form = new java.util.LinkedHashMap<>();
        form.put("client_id", clientId);
        form.put("grant_type", "refresh_token");
        form.put("refresh_token", refresh);
        HttpResult res;
        try { res = httpCall("POST", API + "/oauth2/token", null, formEncode(form), true); } catch (Exception e) { res = null; }
        if (res != null && res.code == 200) {
            try {
                JSONObject parsed = new JSONObject(res.body);
                String access = parsed.optString("access_token", "");
                if (!access.isEmpty()) {
                    JSONObject fresh = getAccount(pid);
                    if (fresh == null) return null;
                    JSONObject ft = fresh.optJSONObject("token");
                    ft.put("accessToken", access);
                    if (parsed.has("refresh_token")) ft.put("refreshToken", parsed.optString("refresh_token", refresh));
                    ft.put("expiresAt", System.currentTimeMillis() + parsed.optLong("expires_in", 604800) * 1000L);
                    ft.put("tokenType", parsed.optString("token_type", "Bearer"));
                    if (parsed.has("scope")) ft.put("scope", parsed.optString("scope", ""));
                    putAccount(pid, fresh);
                    return access;
                }
            } catch (Exception ignored) { }
        }
        boolean invalidGrant = res != null && res.code == 400 && res.body != null && res.body.contains("invalid_grant");
        if (invalidGrant) {
            removeAccount(pid);
            if (pid.equals(profileId)) disconnectGateway();
            return null;
        }
        if (!current.isEmpty() && now < expiresAt) return current;
        return null;
    }

    // ------------------------------------------------------------------
    // Presence manager (all methods on exec thread unless noted)
    // ------------------------------------------------------------------
    void onState(final String body) {
        exec.execute(new Runnable() { @Override public void run() { handleState(body); } });
    }

    void handleState(String body) {
        try {
            JSONObject req = new JSONObject(body);
            String pid = req.optString("profileId", "");
            if (pid.isEmpty()) pid = null;
            String pname = req.optString("profileName", "");
            switchProfile(pid, pname);

            JSONObject rawOpts = req.optJSONObject("options");
            if (rawOpts == null) rawOpts = new JSONObject();
            JSONObject opts = new JSONObject();
            opts.put("enabled", rawOpts.optBoolean("enabled", true));
            opts.put("applicationId", rawOpts.optString("applicationId", ""));
            opts.put("activityName", rawOpts.optString("activityName", "youtube_unchanged"));
            opts.put("customActivityName", rawOpts.optString("customActivityName", DEFAULT_ACTIVITY_NAME));
            opts.put("detailsTemplate", rawOpts.optString("detailsTemplate", "{video.name}"));
            opts.put("stateTemplate", rawOpts.optString("stateTemplate", "{channel.name}"));
            opts.put("buttonLabel", rawOpts.optString("buttonLabel", "Watch on YouTube"));
            opts.put("showTimestamps", rawOpts.optBoolean("showTimestamps", true));
            opts.put("showButtons", rawOpts.optBoolean("showButtons", true));
            opts.put("hideWhenPaused", rawOpts.optBoolean("hideWhenPaused", true));
            opts.put("animatedArtwork", rawOpts.optBoolean("animatedArtwork", false));
            opts.put("onlyWhenOnlineElsewhere", rawOpts.optBoolean("onlyWhenOnlineElsewhere", true));
            boolean changed = !opts.toString().equals(options.toString());
            options = opts;
            refreshEffectiveStatus();

            if (!opts.optBoolean("enabled", true)) {
                state = null;
                disconnectGateway();
                return;
            }
            String videoId = req.optString("videoId", "");
            String title = req.optString("title", "");
            String channel = req.optString("channel", "");
            if (videoId.isEmpty() || title.trim().isEmpty() || channel.trim().isEmpty()) {
                state = null;
            } else {
                JSONObject st = new JSONObject();
                st.put("videoId", videoId);
                st.put("title", title);
                st.put("channel", channel);
                st.put("positionMs", Math.max(0, req.optLong("positionMs", 0)));
                st.put("durationMs", Math.max(0, req.optLong("durationMs", 0)));
                st.put("isLive", req.optBoolean("isLive", false));
                st.put("playing", req.optBoolean("playing", false));
                state = st;
            }
            if (changed) cancelPendingUpdate();
            scheduleUpdate(0);
        } catch (Exception ignored) { }
    }

    void switchProfile(String pid, String pname) {
        if (profileId == null ? pid == null : profileId.equals(pid)) return;
        disconnectGateway();
        artCache.clear();
        artFailed.clear();
        profileId = pid;
        state = null;
    }

    void cancelPendingUpdate() {
        if (pendingUpdate != null) { pendingUpdate.cancel(false); pendingUpdate = null; }
    }

    void scheduleUpdate(long delayMs) {
        if (pendingUpdate != null) return;
        pendingUpdate = exec.schedule(new Runnable() {
            @Override public void run() {
                pendingUpdate = null;
                updatePresence();
            }
        }, Math.max(0, delayMs), TimeUnit.MILLISECONDS);
    }

    void disconnectGateway() {
        cancelPendingUpdate();
        cancelHeartbeat();
        cancelReconnect();
        authToken = null;
        gatewayToken = null;
        gatewayReady = false;
        gatewayStatus = "invisible";
        preferredStatus = "online";
        otherSessionStatus = null;
        otherSessionClient = null;
        otherSessionOs = null;
        activeIdentifyClient = null;
        ownClientInfo = "";
        ownSessionIds.clear();
        gatewaySessionId = null;
        gatewayResumeUrl = null;
        gatewaySeq = 0;
        gatewayRefused = false;
        gatewayAuthRetried = false;
        failedConnects = 0;
        lastPayload = null;
        lastUpdateAt = 0;
        WebSocket ws = gateway;
        gateway = null;
        if (ws != null) { try { ws.close(1000, "bye"); } catch (Exception ignored) { } }
    }

    void cancelHeartbeat() {
        if (hbFirst != null) { hbFirst.cancel(false); hbFirst = null; }
        if (hbTimer != null) { hbTimer.cancel(false); hbTimer = null; }
        hbAck = true;
    }

    void cancelReconnect() {
        if (reconnectTimer != null) { reconnectTimer.cancel(false); reconnectTimer = null; }
    }

    void ensureGateway(String authHeader) {
        if (gateway != null) {
            if (gatewayToken != null && gatewayToken.equals(authHeader)) return;
            WebSocket old = gateway;
            gateway = null;
            gatewayReady = false;
            try { old.close(1000, "switch"); } catch (Exception ignored) { }
        }
        connectGateway(authHeader);
    }

    void connectGateway(String authHeader) {
        gatewayToken = authHeader;
        gatewayRefused = false;
        gatewayReady = false;
        openGatewaySocket();
    }

    void openGatewaySocket() {
        if (gatewayToken == null) return;
        String base = (gatewaySessionId != null && gatewayResumeUrl != null) ? gatewayResumeUrl : "wss://gateway.discord.gg";
        if (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        String url = base + "/?v=10&encoding=json";
        final WebSocket[] holder = new WebSocket[1];
        Request req = new Request.Builder().url(url).build();
        WebSocket socket = http.newWebSocket(req, new WebSocketListener() {
            @Override public void onOpen(WebSocket webSocket, Response response) { }
            @Override public void onMessage(WebSocket webSocket, String text) {
                exec.execute(new Runnable() {
                    @Override public void run() { if (gateway == holder[0]) handleGatewayMessage(text); }
                });
            }
            @Override public void onClosing(WebSocket webSocket, int code, String reason) {
                try { webSocket.close(1000, null); } catch (Exception ignored) { }
            }
            @Override public void onClosed(WebSocket webSocket, int code, String reason) {
                exec.execute(new Runnable() {
                    @Override public void run() {
                        if (gateway == holder[0]) {
                            gateway = null;
                            gatewayReady = false;
                            cancelHeartbeat();
                            handleGatewayClose(code);
                        }
                    }
                });
            }
            @Override public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                exec.execute(new Runnable() {
                    @Override public void run() {
                        if (gateway == holder[0]) {
                            gateway = null;
                            gatewayReady = false;
                            cancelHeartbeat();
                            handleGatewayClose(1006);
                        }
                    }
                });
            }
        });
        holder[0] = socket;
        gateway = socket;
    }

    void sendGatewayPayload(String text) {
        WebSocket ws = gateway;
        if (ws != null) { try { ws.send(text); } catch (Exception ignored) { } }
    }

    void sendOp(int op, Object d) {
        try {
            JSONObject msg = new JSONObject();
            msg.put("op", op);
            msg.put("d", d);
            sendGatewayPayload(msg.toString());
        } catch (Exception ignored) { }
    }

    void sendHeartbeat() {
        hbAck = false;
        sendOp(1, gatewaySeq > 0 ? gatewaySeq : JSONObject.NULL);
    }

    void startHeartbeat(final long intervalMs) {
        cancelHeartbeat();
        hbAck = true;
        long first = (long) (random.nextDouble() * intervalMs);
        hbFirst = exec.schedule(new Runnable() {
            @Override public void run() {
                hbFirst = null;
                if (gateway == null) return;
                sendHeartbeat();
                hbTimer = exec.scheduleWithFixedDelay(new Runnable() {
                    @Override public void run() {
                        if (gateway == null) return;
                        if (!hbAck) { reconnectNow(); return; }
                        sendHeartbeat();
                    }
                }, intervalMs, intervalMs, TimeUnit.MILLISECONDS);
            }
        }, first, TimeUnit.MILLISECONDS);
    }

    static class IdentifyProfile {
        final String client;
        final String osInfo;
        final String propOs;
        final String browser;
        IdentifyProfile(String client, String osInfo, String propOs, String browser) {
            this.client = client;
            this.osInfo = osInfo;
            this.propOs = propOs;
            this.browser = browser;
        }
    }

    static String osPropFor(String infoOs) {
        if ("osx".equals(infoOs)) return "Mac OS X";
        if ("windows".equals(infoOs)) return "Windows";
        if ("linux".equals(infoOs)) return "Linux";
        if ("ios".equals(infoOs)) return "iOS";
        if ("android".equals(infoOs)) return "Android";
        if ("playstation".equals(infoOs)) return "Playstation";
        if ("xbox".equals(infoOs)) return "Xbox";
        return "Unknown";
    }

    IdentifyProfile mirrorProfile() {
        if (otherSessionStatus == null) return null;
        String client = otherSessionClient == null ? "" : otherSessionClient;
        String os = otherSessionOs == null ? "" : otherSessionOs;
        if ("desktop".equals(client)) {
            if (!"osx".equals(os) && !"windows".equals(os) && !"linux".equals(os)) os = "windows";
            return new IdentifyProfile("desktop", os, osPropFor(os), "Discord Client");
        }
        if ("mobile".equals(client)) {
            if ("ios".equals(os)) return new IdentifyProfile("mobile", "ios", "iOS", "Discord iOS");
            return new IdentifyProfile("mobile", "android", "Android", "Discord Android");
        }
        if ("vr".equals(client)) return new IdentifyProfile("vr", "android", "Android", "Discord VR");
        if ("embedded".equals(client)) {
            if (os.isEmpty()) os = "playstation";
            return new IdentifyProfile("embedded", os, osPropFor(os), "Discord Embedded");
        }
        if ("web".equals(client)) {
            if (os.isEmpty()) os = "windows";
            return new IdentifyProfile("web", os, osPropFor(os), "Chrome");
        }
        return null;
    }

    IdentifyProfile identifyProfile() {
        IdentifyProfile mirror = mirrorProfile();
        if (mirror != null) return mirror;
        return new IdentifyProfile("web", "android", "Android", "YouTube Unchanged");
    }

    void sendIdentify() {
        try {
            IdentifyProfile profile = identifyProfile();
            activeIdentifyClient = profile.client;
            JSONObject d = new JSONObject();
            d.put("token", gatewayToken);
            d.put("intents", 0);
            JSONObject props = new JSONObject();
            props.put("os", profile.propOs);
            props.put("browser", profile.browser);
            props.put("device", "YouTube Unchanged");
            d.put("properties", props);
            d.put("compress", false);
            Log.i("YuRpc", "IDENTIFY platform=" + profile.client + "/" + profile.osInfo + " browser=" + profile.browser);
            sendOp(2, d);
        } catch (Exception ignored) { }
    }

    void restartGatewayForIdentity() {
        cancelPendingUpdate();
        cancelHeartbeat();
        cancelReconnect();
        gatewayReady = false;
        gatewaySessionId = null;
        gatewayResumeUrl = null;
        gatewaySeq = 0;
        lastPayload = null;
        lastUpdateAt = 0;
        WebSocket old = gateway;
        gateway = null;
        if (old != null) { try { old.close(1000, "switch"); } catch (Exception ignored) { } }
        String tok = gatewayToken;
        if (tok != null) connectGateway(tok);
    }

    boolean mirrorIdentityIfNeeded() {
        IdentifyProfile mirror = mirrorProfile();
        if (mirror == null) return false;
        if (mirror.client.equals(activeIdentifyClient)) return false;
        if (gatewayToken == null || gateway == null) return false;
        Log.i("YuRpc", "Switching session platform to " + mirror.client + "/" + mirror.osInfo);
        restartGatewayForIdentity();
        return true;
    }

    void sendResume() {
        try {
            JSONObject d = new JSONObject();
            d.put("token", gatewayToken);
            d.put("session_id", gatewaySessionId);
            d.put("seq", gatewaySeq);
            sendOp(6, d);
        } catch (Exception ignored) { }
    }

    void handleGatewayMessage(String text) {
        try {
            JSONObject message = new JSONObject(text);
            if (message.has("s") && !message.isNull("s")) gatewaySeq = message.optInt("s", gatewaySeq);
            int op = message.optInt("op", -1);
            if (op == 10) {
                JSONObject d = message.optJSONObject("d");
                startHeartbeat(d == null ? 41250 : d.optLong("heartbeat_interval", 41250));
                if (gatewaySessionId != null) sendResume(); else sendIdentify();
            } else if (op == 11) {
                hbAck = true;
            } else if (op == 1) {
                sendHeartbeat();
            } else if (op == 0) {
                String type = message.optString("t", "");
                if ("SESSIONS_REPLACE".equals(type)) {
                    JSONArray sessions = message.optJSONArray("d");
                    if (sessions != null) {
                        handleSessionsReplace(sessions);
                        refreshEffectiveStatus();
                        Log.i("YuRpc", "SESSIONS_REPLACE own=" + ownClientInfo + " other=" + otherSessionStatus + "/" + otherSessionClient + "/" + otherSessionOs + " presence=" + gatewayStatus);
                        if (!mirrorIdentityIfNeeded()) {
                            // nothing else; presence update (if status changed) is already scheduled
                        }
                    }
                    return;
                }
                JSONObject d = message.optJSONObject("d");
                if ("USER_SETTINGS_UPDATE".equals(type)) {
                    if (d != null && updateStatus(d)) refreshEffectiveStatus();
                } else if ("READY".equals(type) && d != null) {
                    gatewaySessionId = d.optString("session_id", null);
                    if (gatewaySessionId != null) ownSessionIds.add(gatewaySessionId);
                    gatewayResumeUrl = d.optString("resume_gateway_url", null);
                    otherSessionStatus = null;
                    otherSessionClient = null;
                    otherSessionOs = null;
                    JSONObject us = d.optJSONObject("user_settings");
                    if (us != null) updateStatus(us);
                    JSONArray initialSessions = d.optJSONArray("sessions");
                    if (initialSessions != null) handleSessionsReplace(initialSessions);
                    gatewayStatus = computeEffectiveStatus();
                    Log.i("YuRpc", "READY preferred=" + preferredStatus + " own=" + ownClientInfo + " other=" + otherSessionStatus + "/" + otherSessionClient + "/" + otherSessionOs + " presence=" + gatewayStatus);
                    if (mirrorIdentityIfNeeded()) return;
                    onGatewayReady();
                } else if ("RESUMED".equals(type)) {
                    onGatewayReady();
                }
            } else if (op == 7) {
                reconnectNow();
            } else if (op == 9) {
                if (!message.optBoolean("d", false)) { gatewaySessionId = null; gatewayResumeUrl = null; }
                WebSocket ws = gateway;
                gateway = null;
                gatewayReady = false;
                cancelHeartbeat();
                if (ws != null) { try { ws.close(1000, "invalid"); } catch (Exception ignored) { } }
                scheduleReconnect(2000);
            }
        } catch (Exception ignored) { }
    }

    void onGatewayReady() {
        gatewayReady = true;
        failedConnects = 0;
        gatewayAuthRetried = false;
        cancelPendingUpdate();
        lastPayload = null;
        lastUpdateAt = 0;
        scheduleUpdate(0);
    }

    boolean updateStatus(JSONObject settings) {
        String s = settings.optString("status", "");
        if (s.isEmpty() || s.equals(preferredStatus)) return false;
        if ("online".equals(s) || "idle".equals(s) || "dnd".equals(s) || "invisible".equals(s)) {
            preferredStatus = s;
            return true;
        }
        return false;
    }

    static int statusRank(String status) {
        if ("online".equals(status)) return 3;
        if ("dnd".equals(status)) return 2;
        if ("idle".equals(status)) return 1;
        return 0;
    }

    void handleSessionsReplace(JSONArray sessions) {
        String best = null;
        String bestClient = null;
        String bestOs = null;
        int bestRank = 0;
        String ownInfo = "";
        try {
            for (int i = 0; i < sessions.length(); i++) {
                JSONObject s = sessions.optJSONObject(i);
                if (s == null) continue;
                String sid = s.optString("session_id", "");
                if (sid.isEmpty() || "all".equals(sid)) continue;
                JSONObject ci = s.optJSONObject("client_info");
                String client = ci == null ? "" : ci.optString("client", "");
                String os = ci == null ? "" : ci.optString("os", "");
                if ((gatewaySessionId != null && gatewaySessionId.equals(sid)) || ownSessionIds.contains(sid)) {
                    ownInfo = client + "/" + os;
                    continue;
                }
                String st = s.optString("status", "");
                int rank = statusRank(st);
                if (rank > bestRank) {
                    bestRank = rank;
                    best = st;
                    bestClient = client;
                    bestOs = os;
                }
            }
        } catch (Exception ignored) { }
        ownClientInfo = ownInfo;
        otherSessionStatus = best;
        otherSessionClient = best == null ? null : bestClient;
        otherSessionOs = best == null ? null : bestOs;
    }

    String computeEffectiveStatus() {
        boolean onlyWhenOnline = options.optBoolean("onlyWhenOnlineElsewhere", true);
        if (!onlyWhenOnline) return preferredStatus == null ? "online" : preferredStatus;
        if ("invisible".equals(preferredStatus)) return "invisible";
        if (otherSessionStatus == null) return "invisible";
        return otherSessionStatus;
    }

    void refreshEffectiveStatus() {
        String next = computeEffectiveStatus();
        if (!next.equals(gatewayStatus)) {
            gatewayStatus = next;
            if (gateway != null && gatewayReady) {
                cancelPendingUpdate();
                scheduleUpdate(0);
            }
        }
    }

    void reconnectNow() {
        cancelHeartbeat();
        WebSocket ws = gateway;
        gateway = null;
        gatewayReady = false;
        if (ws != null) { try { ws.close(1000, "reconnect"); } catch (Exception ignored) { } }
        scheduleReconnect(0);
    }

    void scheduleReconnect(long delayMs) {
        cancelReconnect();
        reconnectTimer = exec.schedule(new Runnable() {
            @Override public void run() {
                reconnectTimer = null;
                if (authToken != null && !gatewayRefused) {
                    gatewayToken = "Bearer " + authToken;
                    openGatewaySocket();
                }
            }
        }, delayMs, TimeUnit.MILLISECONDS);
    }

    void handleGatewayClose(int code) {
        if (code == 4004 || (code >= 4010 && code <= 4014)) {
            gatewayRefused = true;
            gatewaySessionId = null;
            gatewayResumeUrl = null;
            if (code == 4004) onGatewayAuthFailed();
            return;
        }
        if (code == 4007 || code == 4009) { gatewaySessionId = null; gatewayResumeUrl = null; }
        int doublings = Math.min(failedConnects++, 6);
        long delay = Math.min(1000L << doublings, 60000L);
        scheduleReconnect(delay);
    }

    void onGatewayAuthFailed() {
        if (gatewayAuthRetried) return;
        gatewayAuthRetried = true;
        authToken = null;
        String pid = profileId;
        if (pid == null) return;
        String token = getAccessToken(pid, true);
        if (token == null) { disconnectGateway(); return; }
        authToken = token;
        connectGateway("Bearer " + token);
        scheduleUpdate(0);
    }

    void updatePresence() {
        String pid = profileId;
        JSONObject account = getAccount(pid);
        if (pid == null || account == null || !options.optBoolean("enabled", true)) {
            disconnectGateway();
            return;
        }
        JSONObject track = buildTrack();
        boolean hidePaused = options.optBoolean("hideWhenPaused", true);
        if (track == null || (!track.optBoolean("playing", false) && hidePaused)) {
            if (gateway != null && gatewayReady) {
                String payload = presencePayload(null, gatewayStatus);
                if (!payload.equals(lastPayload) && gateway != null) {
                    sendGatewayPayload(payload);
                    lastPayload = payload;
                    lastUpdateAt = System.currentTimeMillis();
                }
            } else if (gateway == null) {
                cancelPendingUpdate();
            }
            return;
        }
        if (authToken == null) {
            String token = getAccessToken(pid, false);
            if (token == null) { disconnectGateway(); return; }
            authToken = token;
        }
        String authHeader = "Bearer " + authToken;
        ensureGateway(authHeader);
        if (gateway == null || !gatewayReady) return;

        String videoId = track.optString("videoId", "");
        String imageKey = artCache.get(videoId);
        if (imageKey == null && !artFailed.contains(videoId)) {
            JSONObject acc = getAccount(pid);
            String clientId = acc == null ? "" : acc.optString("clientId", "");
            imageKey = fetchExternalAsset(videoId, authToken, clientId);
            if (imageKey != null) artCache.put(videoId, imageKey);
            else artFailed.add(videoId);
            if (!running) return;
        }
        try {
            JSONObject activity = buildActivity(track, imageKey);
            String payload = presencePayload(activity, gatewayStatus);
            if (payload.equals(lastPayload)) return;
            sendGatewayPayload(payload);
            lastPayload = payload;
            lastUpdateAt = System.currentTimeMillis();
        } catch (Exception ignored) { }
    }

    JSONObject buildTrack() {
        if (state == null) return null;
        try {
            if (state.optString("videoId", "").trim().isEmpty()) return null;
            if (state.optString("title", "").trim().isEmpty()) return null;
            if (state.optString("channel", "").trim().isEmpty()) return null;
            return state;
        } catch (Exception e) { return null; }
    }

    static String truncate(String text, int max) {
        return text.length() <= max ? text : text.substring(0, max);
    }

    static String renderTemplate(String template, JSONObject track, String defaultTpl) {
        String tpl = template == null ? "" : template.trim();
        if (tpl.isEmpty()) tpl = defaultTpl;
        return tpl.replace("{video.name}", track.optString("title", "")).replace("{song.name}", track.optString("title", ""))
                .replace("{channel.name}", track.optString("channel", "")).replace("{artist.name}", track.optString("channel", ""));
    }

    String resolveActivityName(JSONObject track) {
        String kind = options.optString("activityName", "youtube_unchanged");
        String name;
        if ("youtube".equals(kind)) name = "YouTube";
        else if ("youtube_unchanged_short".equals(kind)) name = "YouTube Unchanged";
        else if ("channel".equals(kind)) name = track.optString("channel", "");
        else if ("title".equals(kind)) name = track.optString("title", "");
        else if ("custom".equals(kind)) name = renderTemplate(options.optString("customActivityName", DEFAULT_ACTIVITY_NAME), track, DEFAULT_ACTIVITY_NAME);
        else name = DEFAULT_ACTIVITY_NAME;
        name = name == null ? "" : name.trim();
        if (name.isEmpty()) name = DEFAULT_ACTIVITY_NAME;
        return truncate(name, MAX_TEXT);
    }

    JSONObject buildActivity(JSONObject track, String imageKey) throws Exception {
        String videoId = track.optString("videoId", "");
        String url = "https://www.youtube.com/watch?v=" + URLEncoder.encode(videoId, "UTF-8");
        JSONObject activity = new JSONObject();
        activity.put("name", resolveActivityName(track));
        activity.put("type", 3);
        activity.put("details_url", url);
        String details = renderTemplate(options.optString("detailsTemplate", "{video.name}"), track, "{video.name}").trim();
        if (!details.isEmpty()) activity.put("details", truncate(details, MAX_TEXT));
        String stateText = renderTemplate(options.optString("stateTemplate", "{channel.name}"), track, "{channel.name}").trim();
        if (!stateText.isEmpty()) activity.put("state", truncate(stateText, MAX_TEXT));
        boolean playing = track.optBoolean("playing", false);
        long positionMs = Math.max(0, track.optLong("positionMs", 0));
        long start = System.currentTimeMillis() - positionMs;
        if (playing && options.optBoolean("showTimestamps", true)) {
            JSONObject ts = new JSONObject();
            ts.put("start", start);
            long durationMs = track.optBoolean("isLive", false) ? 0 : Math.max(0, track.optLong("durationMs", 0));
            if (durationMs > 0) ts.put("end", start + durationMs);
            activity.put("timestamps", ts);
        }
        if (imageKey != null && !imageKey.isEmpty()) {
            JSONObject assets = new JSONObject();
            assets.put("large_image", imageKey);
            activity.put("assets", assets);
        }
        if (options.optBoolean("showButtons", true)) {
            String label = options.optString("buttonLabel", "Watch on YouTube").trim();
            if (label.isEmpty()) label = "Watch on YouTube";
            JSONArray buttons = new JSONArray();
            buttons.put(truncate(label, MAX_BUTTON));
            activity.put("buttons", buttons);
            JSONObject metadata = new JSONObject();
            JSONArray urls = new JSONArray();
            urls.put(url);
            metadata.put("button_urls", urls);
            activity.put("metadata", metadata);
        }
        return activity;
    }

    String presencePayload(JSONObject activity, String status) {
        try {
            JSONObject data = new JSONObject();
            data.put("since", 0);
            JSONArray activities = new JSONArray();
            if (activity != null) activities.put(activity);
            data.put("activities", activities);
            data.put("status", status == null ? "online" : status);
            data.put("afk", true);
            JSONObject msg = new JSONObject();
            msg.put("op", 3);
            msg.put("d", data);
            return msg.toString();
        } catch (Exception e) { return "{}"; }
    }

    String fetchExternalAsset(String videoId, String token, String clientId) {
        if (clientId == null || clientId.isEmpty()) return null;
        try {
            Map<String, String> headers = new HashMap<>();
            headers.put("Authorization", "Bearer " + token);
            String thumb = "https://i.ytimg.com/vi/" + videoId + "/mqdefault.jpg";
            JSONObject body = new JSONObject();
            JSONArray urls = new JSONArray();
            urls.put(thumb);
            body.put("urls", urls);
            HttpResult res = httpCall("POST", API + "/applications/" + clientId + "/external-assets", headers, body.toString(), false);
            if (res.code != 200) return null;
            JSONArray arr = new JSONArray(res.body);
            if (arr.length() == 0) return null;
            String path = arr.getJSONObject(0).optString("external_asset_path", "");
            if (path.isEmpty()) return null;
            return "mp:" + path;
        } catch (Exception e) { return null; }
    }
}

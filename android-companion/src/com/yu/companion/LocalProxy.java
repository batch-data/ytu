package com.yu.companion;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.Locale;
import android.util.Log;

/**
 * Tiny HTTP CONNECT proxy bound to 127.0.0.1 that forces IPv4 for the WebView.
 * Mi Box S networks advertise 6to4 IPv6 which Discord rejects; IPv4 works.
 */
public class LocalProxy {
    static final int PORT = 8899;
    volatile boolean running;
    ServerSocket server;

    void start() {
        running = true;
        Thread t = new Thread(new Runnable() {
            @Override public void run() { acceptLoop(); }
        }, "yu-proxy");
        t.setDaemon(true);
        t.start();
    }

    void stop() {
        running = false;
        try { if (server != null) server.close(); } catch (Exception ignored) { }
    }

    void acceptLoop() {
        try {
            server = new ServerSocket(PORT, 50, InetAddress.getByName("127.0.0.1"));
            server.setReuseAddress(true);
            while (running) {
                final Socket client = server.accept();
                Thread t = new Thread(new Runnable() {
                    @Override public void run() { handle(client); }
                });
                t.setDaemon(true);
                t.start();
            }
        } catch (Exception ignored) { }
    }

    static String readHeaderLine(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') break;
            if (c != '\r') bos.write(c);
        }
        if (c == -1 && bos.size() == 0) return null;
        return bos.toString("UTF-8");
    }

    void handle(Socket client) {
        Socket upstream = null;
        try {
            client.setSoTimeout(15000);
            InputStream in = client.getInputStream();
            OutputStream out = client.getOutputStream();
            String first = readHeaderLine(in);
            if (first == null) { client.close(); return; }
            String line;
            while ((line = readHeaderLine(in)) != null && !line.isEmpty()) { }
            String[] parts = first.split(" ");
            if (parts.length < 2) { client.close(); return; }
            String method = parts[0].toUpperCase(Locale.ROOT);
            String target = parts[1];
            if (!"CONNECT".equals(method)) {
                try {
                    out.write("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".getBytes("UTF-8"));
                } catch (Exception ignored) { }
                client.close();
                return;
            }
            Log.i("YUProxy", "CONNECT " + target);
            int colon = target.lastIndexOf(':');
            String host = colon > 0 ? target.substring(0, colon) : target;
            int port = colon > 0 ? Integer.parseInt(target.substring(colon + 1)) : 443;
            InetAddress chosen = null;
            InetAddress[] all = InetAddress.getAllByName(host);
            for (InetAddress a : all) {
                if (a instanceof Inet4Address) { chosen = a; break; }
            }
            if (chosen == null && all.length > 0) chosen = all[0];
            if (chosen == null) { client.close(); return; }
            upstream = new Socket();
            upstream.connect(new InetSocketAddress(chosen, port), 12000);
            out.write("HTTP/1.1 200 Connection Established\r\n\r\n".getBytes("UTF-8"));
            out.flush();
            final Socket up = upstream;
            final Socket cl = client;
            Thread back = new Thread(new Runnable() {
                @Override public void run() { pipe(up, cl); }
            });
            back.setDaemon(true);
            back.start();
            pipe(cl, up);
        } catch (Exception ignored) {
            try { if (upstream != null) upstream.close(); } catch (Exception e2) { }
            try { client.close(); } catch (Exception e2) { }
        }
    }

    static void pipe(Socket from, Socket to) {
        try {
            InputStream in = from.getInputStream();
            OutputStream out = to.getOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                out.flush();
            }
        } catch (Exception ignored) {
        } finally {
            try { from.close(); } catch (Exception ignored) { }
            try { to.close(); } catch (Exception ignored) { }
        }
    }
}

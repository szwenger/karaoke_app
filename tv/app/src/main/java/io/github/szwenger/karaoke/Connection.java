package io.github.szwenger.karaoke;

import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONException;
import org.json.JSONObject;

/** Finds the server, remembers it and stays connected to it. Calls the listener on the main thread. */
final class Connection {
    interface Listener {
        void onConnected(String baseUrl);
        void onMessage(JSONObject message);
        /** lost: there was a connection a moment ago. */
        void onDisconnected(boolean lost);
    }

    private static final int RETRY_MS = 2000;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final OkHttpClient http = new OkHttpClient.Builder()
        .connectTimeout(4, TimeUnit.SECONDS).readTimeout(0, TimeUnit.SECONDS).pingInterval(10, TimeUnit.SECONDS).build();
    private final ServerFinder finder = new ServerFinder(http);
    private final SharedPreferences prefs;
    private final Listener listener;
    private final String id;
    private WebSocket socket;
    private boolean connected, resume;
    private int session; // raised on every start and stop, so late answers from before are ignored

    Connection(SharedPreferences prefs, Listener listener) {
        this.prefs = prefs;
        this.listener = listener;
        String saved = prefs.getString("id", null);
        id = saved != null ? saved : UUID.randomUUID().toString();
        if (saved == null) prefs.edit().putString("id", id).apply();
    }

    /** A person opened the app, so this TV takes over from any other. */
    void start() {
        stop();
        resume = false;
        connect(session);
    }

    void stop() {
        session++;
        connected = false;
        ui.removeCallbacksAndMessages(null);
        if (socket != null) socket.close(1000, null);
        socket = null;
    }

    void send(JSONObject message) {
        if (connected) socket.send(message.toString());
    }

    /** Takes playback back from another TV. */
    void takeOver() {
        send(json("type", "hello", "id", id, "resume", false));
    }

    /** Uses an address somebody typed in. wrong runs if no karaoke server answers there. */
    void useAddress(String typed, Runnable wrong) {
        String host = typed.trim().replaceFirst("^https?://", "").replaceFirst("/.*$", "");
        String address = host.contains(":") ? host : host + ":" + ServerFinder.PORT;
        int mine = session;
        new Thread(() -> {
            boolean ok = finder.isServer(address);
            ui.post(() -> {
                if (mine != session) return;
                if (!ok) { wrong.run(); return; }
                prefs.edit().putString("server", address).apply();
                start();
            });
        }).start();
    }

    private void connect(int mine) {
        new Thread(() -> {
            String address = prefs.getString("server", null);
            if (address == null || !finder.isServer(address)) address = finder.search();
            String found = address;
            ui.post(() -> {
                if (mine != session) return;
                if (found == null) { listener.onDisconnected(false); retry(mine); } else open(mine, found);
            });
        }).start();
    }

    private void retry(int mine) {
        ui.postDelayed(() -> { if (mine == session) connect(mine); }, RETRY_MS);
    }

    private void open(int mine, String address) {
        socket = http.newWebSocket(new Request.Builder().url("http://" + address + "/tv").build(), new WebSocketListener() {
            @Override public void onOpen(WebSocket ws, Response response) {
                ui.post(() -> {
                    if (mine != session || ws != socket) return;
                    connected = true;
                    prefs.edit().putString("server", address).apply();
                    listener.onConnected("http://" + address);
                    send(json("type", "hello", "id", id, "resume", resume));
                    resume = true; // from now on it only reconnects by itself
                });
            }
            @Override public void onMessage(WebSocket ws, String text) {
                JSONObject message;
                try { message = new JSONObject(text); } catch (JSONException e) { return; }
                ui.post(() -> { if (mine == session && ws == socket) listener.onMessage(message); });
            }
            @Override public void onClosing(WebSocket ws, int code, String reason) { ws.close(1000, null); gone(ws); }
            @Override public void onFailure(WebSocket ws, Throwable t, Response response) { gone(ws); }

            private void gone(WebSocket ws) {
                ui.post(() -> {
                    if (mine != session || ws != socket) return;
                    boolean lost = connected;
                    connected = false;
                    socket = null;
                    listener.onDisconnected(lost);
                    retry(mine);
                });
            }
        });
    }

    static JSONObject json(Object... pairs) {
        JSONObject o = new JSONObject();
        try {
            for (int i = 0; i < pairs.length; i += 2) o.put((String) pairs[i], pairs[i + 1]);
        } catch (JSONException e) {
            throw new IllegalArgumentException(e); // only for NaN or infinite numbers
        }
        return o;
    }
}

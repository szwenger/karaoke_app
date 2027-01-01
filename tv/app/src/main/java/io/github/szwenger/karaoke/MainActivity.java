package io.github.szwenger.karaoke;

import static io.github.szwenger.karaoke.Connection.json;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.exoplayer.DecoderCounters;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import java.io.IOException;
import java.util.Scanner;
import org.json.JSONObject;

/**
 * Plays what the karaoke server says. The messages are described in src/tvPlayer.js.
 * Bottom to top: video, a black cover, a web view with the server's screens.
 */
public class MainActivity extends Activity implements Player.Listener, Connection.Listener {
    private static final String TAG = "Karaoke";
    private static final long STUCK_MS = 20_000;
    private static final int MAX_NETWORK_RETRIES = 10;
    private static final int BUFFER_BYTES = 32 * 1024 * 1024; // the 3rd generation stick has about 230 MB left

    /** The screens that come from the app itself, because they also have to work without the server. */
    private enum Own { NO_SERVER, ADDRESS, OTHER_TV }

    private final Handler ui = new Handler(Looper.getMainLooper());
    private FrameLayout root;
    private SurfaceView video;
    private View cover;
    private WebView web;
    private ExoPlayer player;
    private Connection connection;
    private String baseUrl = "";
    private String play; // the server's id for what is loaded, null for nothing
    private boolean song, reportedPlaying, paused;
    private int networkRetries;
    private long bufferingSince;
    private Own own; // the one showing, null for none

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        video = new SurfaceView(this);
        root.addView(video, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        cover = new View(this);
        cover.setBackgroundColor(Color.BLACK);
        root.addView(cover, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        connection = new Connection(getSharedPreferences("karaoke", MODE_PRIVATE), this);
    }

    // The player and the connection only exist while the app is on screen, so nothing can
    // play in the background. The server remembers the place in the song.
    @Override protected void onStart() {
        super.onStart();
        player = new ExoPlayer.Builder(this)
            .setLoadControl(new DefaultLoadControl.Builder().setTargetBufferBytes(BUFFER_BYTES).setPrioritizeTimeOverSizeThresholds(false).build())
            .build();
        player.setVideoSurfaceView(video);
        player.addListener(this);
        ui.post(everySecond);
        connection.start();
    }

    @Override protected void onStop() {
        reportPosition();
        connection.stop();
        ui.removeCallbacksAndMessages(null);
        unload();
        player.release();
        player = null;
        showScreen(null);
        super.onStop();
    }

    // ---- server ----

    @Override public void onConnected(String url) {
        Log.i(TAG, "connected to " + url);
        baseUrl = url;
    }

    @Override public void onDisconnected(boolean lost) {
        Log.i(TAG, lost ? "connection lost" : "no server found");
        // After a short dropout the server sends everything again, so the song just stands still.
        if (lost) player.setPlayWhenReady(false);
        else { unload(); if (own != Own.ADDRESS) showOwn(Own.NO_SERVER, ""); }
    }

    @Override public void onMessage(JSONObject m) {
        switch (m.optString("type")) {
            case "can-play":
                connection.send(json("type", "can-play", "ask", m.optInt("ask"),
                    "video", Decoders.canPlayVideo(m.optJSONObject("video")), "audio", Decoders.canPlayAudio(m.optJSONObject("audio"))));
                break;
            case "load": load(m); break;
            case "set": apply(m); break;
            case "stop": unload(); break;
            case "replaced": unload(); showOwn(Own.OTHER_TV, ""); break;
            case "screen": showScreen(m.isNull("url") ? null : baseUrl + m.optString("url")); break;
            default: Log.i(TAG, "ignored " + m.optString("type"));
        }
    }

    // ---- playing ----

    private void load(JSONObject m) {
        unload();
        play = m.optString("play");
        song = !m.optBoolean("loop");
        player.setRepeatMode(song ? Player.REPEAT_MODE_OFF : Player.REPEAT_MODE_ONE);
        Log.i(TAG, "load " + m.optString("url") + " at " + m.optDouble("start", 0));
        player.setMediaItem(MediaItem.fromUri(baseUrl + m.optString("url")), Math.round(m.optDouble("start", 0) * 1000));
        apply(m);
        player.prepare();
    }

    private void unload() {
        DecoderCounters frames = player.getVideoDecoderCounters();
        if (song && frames != null) {
            frames.ensureUpdated();
            Log.i(TAG, "stopped at " + position() + ", frames shown " + frames.renderedOutputBufferCount + ", dropped " + frames.droppedBufferCount);
        }
        play = null;
        song = false;
        reportedPlaying = false;
        networkRetries = 0;
        bufferingSince = 0;
        cover.setVisibility(View.VISIBLE); // otherwise the last picture stays
        player.stop();
        player.clearMediaItems();
    }

    private void apply(JSONObject m) {
        paused = m.optBoolean("pause");
        player.setPlayWhenReady(!paused);
        player.setVolume((float) m.optDouble("volume", 100) / 100f);
        player.setPlaybackParameters(new PlaybackParameters((float) m.optDouble("speed", 1), (float) m.optDouble("pitch", 1)));
    }

    private double position() {
        return player.getCurrentPosition() / 1000.0;
    }

    private void reportPosition() {
        if (song && reportedPlaying) connection.send(json("type", "position", "play", play, "position", position()));
    }

    private void reportPlaying() {
        networkRetries = 0;
        if (reportedPlaying) return;
        reportedPlaying = true;
        connection.send(json("type", "playing", "play", play));
    }

    private void fail(String reason) {
        if (play == null) return;
        Log.w(TAG, "failed at " + position() + ": " + reason);
        connection.send(json("type", "failed", "play", play, "position", position(), "reason", reason));
        bufferingSince = 0;
    }

    @Override public void onRenderedFirstFrame() {
        if (play == null) return;
        cover.setVisibility(View.GONE);
        reportPlaying();
    }

    @Override public void onPlaybackStateChanged(int state) {
        bufferingSince = state == Player.STATE_BUFFERING ? SystemClock.elapsedRealtime() : 0;
        if (play == null) return;
        if (state == Player.STATE_READY && !player.getCurrentTracks().isTypeSelected(C.TRACK_TYPE_VIDEO)) reportPlaying(); // sound only
        if (state == Player.STATE_ENDED) connection.send(json("type", "ended", "play", play));
    }

    @Override public void onPlayerError(PlaybackException e) {
        boolean network = e.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED
            || e.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT
            || e.errorCode == PlaybackException.ERROR_CODE_IO_UNSPECIFIED;
        if (!network || networkRetries++ >= MAX_NETWORK_RETRIES) { fail(e.getErrorCodeName() + " " + e.getCause()); return; }
        // The song itself is fine. Continues where it stopped.
        String mine = play;
        ui.postDelayed(() -> { if (mine != null && mine.equals(play)) player.prepare(); }, 1000);
    }

    @Override public void onVideoSizeChanged(VideoSize size) {
        if (size.width == 0 || size.height == 0) return;
        float ratio = size.width * size.pixelWidthHeightRatio / size.height;
        int width = Math.min(root.getWidth(), Math.round(root.getHeight() * ratio));
        video.setLayoutParams(new FrameLayout.LayoutParams(width, Math.round(width / ratio), Gravity.CENTER));
    }

    private final Runnable everySecond = new Runnable() {
        @Override public void run() {
            if (player.isPlaying()) reportPosition();
            if (bufferingSince > 0 && SystemClock.elapsedRealtime() - bufferingSince > STUCK_MS) fail("stuck loading");
            ui.postDelayed(this, 1000);
        }
    };

    // ---- screens ----

    private void showScreen(String url) {
        own = null;
        if (url != null) { openWeb(false).loadUrl(url); return; }
        if (web == null) return;
        root.removeView(web); // gives its memory back while a song plays
        web.destroy();
        web = null;
    }

    private WebView openWeb(boolean focus) {
        if (web == null) {
            web = new WebView(this);
            web.setBackgroundColor(Color.TRANSPARENT);
            web.getSettings().setUseWideViewPort(true); // the screens are 1920 wide, whatever the TV's density
            web.getSettings().setLoadWithOverviewMode(true);
            web.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    Uri uri = request.getUrl();
                    if (own == Own.ADDRESS && "karaoke".equals(uri.getScheme())) useAddress(uri.getQueryParameter("address"));
                    return true; // no screen leads anywhere else
                }
            });
            root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        }
        web.setFocusable(focus);
        web.setFocusableInTouchMode(focus);
        if (focus) web.requestFocus();
        return web;
    }

    /** typed: only for ADDRESS, what was entered when it turned out wrong. */
    private void showOwn(Own screen, String typed) {
        if (own == screen && typed.isEmpty()) return;
        own = screen;
        String body;
        if (screen == Own.NO_SERVER) {
            body = "<h1>Can't find the karaoke server</h1><p>Trying again by itself.</p><p><b>If this stays here:</b><br>"
                + "1. Check that the karaoke server is switched on.<br>2. Check that this TV is on your home Wi-Fi.</p><span class='btn on'>Enter address</span>";
        } else if (screen == Own.OTHER_TV) {
            body = "<h1>Playing on another TV</h1><p>The karaoke server plays on one TV at a time.</p><span class='btn on'>Play here instead</span>";
        } else {
            body = "<h1>Enter the server's address</h1><p>It is in the address bar when you open the karaoke page on a phone,<br>for example 192.168.0.50:3000</p>"
                + "<form action='karaoke://server'><input name='address' autofocus autocomplete='off' autocapitalize='off' inputmode='url' value=\"" + TextUtils.htmlEncode(typed) + "\">"
                + (typed.isEmpty() ? "" : "<p><b>There is no karaoke server at this address.</b></p>") + "<button class='btn'>Connect</button></form>";
        }
        openWeb(screen == Own.ADDRESS).loadDataWithBaseURL("file:///android_asset/", asset("screen.html").replace("{{body}}", body), "text/html", "utf-8", null);
    }

    private void useAddress(String typed) {
        if (typed == null || typed.trim().isEmpty()) return;
        connection.useAddress(typed, () -> { if (own == Own.ADDRESS) showOwn(Own.ADDRESS, typed); });
    }

    private String asset(String name) {
        try (Scanner in = new Scanner(getAssets().open(name), "UTF-8").useDelimiter("\\A")) {
            return in.next();
        } catch (IOException e) {
            throw new IllegalStateException(e); // part of the app, always there
        }
    }

    // ---- remote ----

    @Override public boolean onKeyDown(int code, KeyEvent event) {
        switch (code) {
            case KeyEvent.KEYCODE_DPAD_CENTER: case KeyEvent.KEYCODE_ENTER: case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                if (own == Own.ADDRESS) return super.onKeyDown(code, event); // the web view's
                if (own != null && event.getRepeatCount() > 0) return true;
                if (own == Own.NO_SERVER) { showOwn(Own.ADDRESS, ""); return true; }
                if (own == Own.OTHER_TV) { connection.takeOver(); return true; }
                // The server answers with "set", so phones and TV always agree.
                if (song && event.getRepeatCount() == 0) connection.send(json("type", "pause", "paused", !paused));
                return true;
            default: return super.onKeyDown(code, event);
        }
    }

    @Override public void onBackPressed() {
        if (own == Own.ADDRESS) showOwn(Own.NO_SERVER, "");
        else super.onBackPressed();
    }
}

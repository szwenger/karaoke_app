package io.github.szwenger.karaoke;

import static io.github.szwenger.karaoke.Connection.json;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.webkit.WebView;
import android.widget.FrameLayout;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import org.json.JSONObject;

/**
 * Plays what the karaoke server says. The messages are described in src/tvPlayer.js.
 * Bottom to top: video, a black cover, a web view with the server's screens.
 */
public class MainActivity extends Activity implements Player.Listener, Connection.Listener {
    private static final String TAG = "Karaoke";
    private static final String NO_SERVER = "file:///android_asset/no-server.html";
    private static final long STUCK_MS = 20_000;
    private static final int MAX_NETWORK_RETRIES = 10;
    private static final int BUFFER_BYTES = 32 * 1024 * 1024; // the 3rd generation stick has about 230 MB left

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
        else { unload(); showScreen(NO_SERVER); }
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
        player.setMediaItem(MediaItem.fromUri(baseUrl + m.optString("url")), Math.round(m.optDouble("start", 0) * 1000));
        apply(m);
        player.prepare();
    }

    private void unload() {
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
        if (url == null) {
            if (web == null) return;
            root.removeView(web); // gives its memory back while a song plays
            web.destroy();
            web = null;
            return;
        }
        if (web == null) {
            web = new WebView(this);
            web.setBackgroundColor(Color.TRANSPARENT);
            web.setFocusable(false);
            web.getSettings().setUseWideViewPort(true); // the screens are 1920 wide, whatever the TV's density
            web.getSettings().setLoadWithOverviewMode(true);
            root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        }
        web.loadUrl(url);
    }

    // ---- remote ----

    @Override public boolean onKeyDown(int code, KeyEvent event) {
        switch (code) {
            case KeyEvent.KEYCODE_DPAD_CENTER: case KeyEvent.KEYCODE_ENTER: case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                // The server answers with "set", so phones and TV always agree.
                if (song && event.getRepeatCount() == 0) connection.send(json("type", "pause", "paused", !paused));
                return true;
            default: return super.onKeyDown(code, event);
        }
    }
}

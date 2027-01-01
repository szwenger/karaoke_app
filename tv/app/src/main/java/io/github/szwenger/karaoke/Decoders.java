package io.github.szwenger.karaoke;

import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import org.json.JSONObject;

/** Which tracks this TV can play. The server converts the others. */
final class Decoders {
    private Decoders() {}

    static boolean canPlayVideo(JSONObject v) {
        if (v == null) return true; // the song has no picture
        MediaFormat f = MediaFormat.createVideoFormat(v.optString("mime"), v.optInt("width"), v.optInt("height"));
        if (v.optInt("fps") > 0) f.setInteger(MediaFormat.KEY_FRAME_RATE, v.optInt("fps"));
        if (v.optInt("profile") > 0) f.setInteger(MediaFormat.KEY_PROFILE, v.optInt("profile"));
        return supported(v.optString("mime"), f, true);
    }

    static boolean canPlayAudio(JSONObject a) {
        if (a == null) return true;
        return supported(a.optString("mime"), MediaFormat.createAudioFormat(a.optString("mime"), a.optInt("rate"), a.optInt("channels")), false);
    }

    private static boolean supported(String mime, MediaFormat format, boolean hardwareOnly) {
        for (MediaCodecInfo codec : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
            String name = codec.getName();
            if (codec.isEncoder() || name.endsWith(".secure")) continue;
            // Decoding video in software is too slow on a stick.
            if (hardwareOnly && (name.startsWith("OMX.google.") || name.startsWith("c2.android."))) continue;
            for (String type : codec.getSupportedTypes()) {
                if (!type.equalsIgnoreCase(mime)) continue;
                try {
                    if (codec.getCapabilitiesForType(type).isFormatSupported(format)) return true;
                } catch (RuntimeException e) {
                    // Some decoders fail on formats they don't know: same as unsupported.
                }
            }
        }
        return false;
    }
}

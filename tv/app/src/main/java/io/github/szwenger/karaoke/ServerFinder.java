package io.github.szwenger.karaoke;

import java.io.IOException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONObject;

/**
 * Finds the karaoke server by asking every address in the home network. Broadcasts would be
 * faster, but don't reach a server in a container.
 */
final class ServerFinder {
    static final int PORT = 3000;
    private final OkHttpClient http;

    ServerFinder(OkHttpClient http) {
        this.http = http.newBuilder().connectTimeout(700, TimeUnit.MILLISECONDS).callTimeout(2, TimeUnit.SECONDS).build();
    }

    /** True if a karaoke server that plays on TVs answers at "address:port". */
    boolean isServer(String address) {
        try (Response r = http.newCall(new Request.Builder().url("http://" + address + "/tv/info").build()).execute()) {
            return r.isSuccessful() && r.body() != null && new JSONObject(r.body().string()).optBoolean("karaokeTv");
        } catch (Exception e) {
            return false;
        }
    }

    /** "address:port" of the first one that answers, or null. Takes a few seconds. */
    String search() {
        AtomicReference<String> found = new AtomicReference<>();
        ExecutorService pool = Executors.newFixedThreadPool(64);
        for (String host : neighbours()) {
            pool.execute(() -> {
                String address = host + ":" + PORT;
                if (found.get() == null && isOpen(host) && isServer(address)) found.compareAndSet(null, address);
            });
        }
        pool.shutdown();
        try {
            while (found.get() == null && !pool.awaitTermination(100, TimeUnit.MILLISECONDS)) { /* keep waiting */ }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        pool.shutdownNow();
        return found.get();
    }

    /** Much cheaper than a whole request, which takes a stick 12 seconds for all addresses. */
    private static boolean isOpen(String host) {
        try (Socket s = new Socket()) {
            s.connect(new InetSocketAddress(host, PORT), 700);
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    /** The 254 addresses around this TV's own, which is the whole network in nearly every home. */
    private static List<String> neighbours() {
        List<String> hosts = new ArrayList<>();
        try {
            for (NetworkInterface net : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!net.isUp() || net.isLoopback()) continue;
                for (InterfaceAddress a : net.getInterfaceAddresses()) {
                    InetAddress ip = a.getAddress();
                    if (!(ip instanceof Inet4Address) || !ip.isSiteLocalAddress()) continue;
                    String own = ip.getHostAddress();
                    String prefix = own.substring(0, own.lastIndexOf('.') + 1);
                    for (int i = 1; i < 255; i++) if (!own.equals(prefix + i)) hosts.add(prefix + i);
                }
            }
        } catch (java.net.SocketException e) {
            // No network yet. The next search tries again.
        }
        return hosts;
    }
}

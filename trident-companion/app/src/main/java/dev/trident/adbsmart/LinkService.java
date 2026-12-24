package dev.trident.adbsmart;

import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.net.*;
import android.net.nsd.*;
import android.net.wifi.WifiManager;
import android.os.*;
import android.provider.Settings;
import android.util.Log;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public final class LinkService extends Service {
    private static final String TAG = "TridentAdbLink";
    private static final String CHANNEL = "adb_link";
    private static final int HTTP_PORT = 18765;
    private static final int TERMUX_CONTROL_PORT = 18766;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private volatile String endpoint = "";
    private volatile String status = "Starting";
    private volatile String lastServiceName = "";
    private volatile int lastPort = 0;
    private volatile boolean debugEnabled = false;
    private volatile boolean canChangeSettings = false;
    private volatile boolean shuttingDown = false;
    private volatile boolean discoveryRunning = false;
    private volatile boolean endpointReachable = false;
    private volatile boolean termuxReconnectPending = false;
    private final AtomicBoolean termuxReconnectDispatched = new AtomicBoolean(false);
    private NsdManager nsd;
    private WifiManager.MulticastLock multicastLock;
    private final Object goalWakeLockMonitor = new Object();
    private PowerManager.WakeLock goalWakeLock;
    private NsdManager.DiscoveryListener discoveryListener;
    private final Map<String, NsdManager.ServiceInfoCallback> trackedServiceCallbacks =
            Collections.synchronizedMap(new HashMap<String, NsdManager.ServiceInfoCallback>());
    private final ExecutorService nsdExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "trident-nsd-callback");
        thread.setDaemon(true);
        return thread;
    });
    private final Set<String> resolving = Collections.synchronizedSet(new HashSet<String>());
    private ServerSocket httpSocket;
    private Thread httpThread;
    private final ThreadPoolExecutor httpWorkers = new ThreadPoolExecutor(
            6, 6, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<Runnable>(32),
            new ThreadFactory() {
                private int sequence = 0;
                @Override public Thread newThread(Runnable task) {
                    Thread thread = new Thread(task, "trident-http-worker-" + (++sequence));
                    thread.setDaemon(true);
                    return thread;
                }
            }, new ThreadPoolExecutor.AbortPolicy());

    private final Runnable maintenance = new Runnable() {
        @Override public void run() {
            if (shuttingDown) return;
            try {
                if (!readWirelessDebugging()) {
                    if (canChangeSettings) {
                        enableWirelessDebugging();
                    } else {
                        clearEndpointState();
                        setStatus("Wireless debugging is off; open Developer options");
                    }
                } else if (endpoint.isEmpty() || !isEndpointReachable(endpoint)) {
                    clearEndpointState();
                    if (discoveryRunning && discoveryListener != null) {
                        try { nsd.stopServiceDiscovery(discoveryListener); } catch (Exception ignored) {}
                        discoveryRunning = false;
                    }
                    startDiscovery();
                } else {
                    setEndpointState(endpoint, true);
                    setStatus("Wireless debugging ready: " + endpoint);
                    if (!BridgeState.adbClientConnected) {
                        termuxReconnectPending = true;
                        termuxReconnectDispatched.set(false);
                        dispatchTermuxAdbReconnect();
                    }
                }
            } catch (Exception e) {
                setStatus("Link maintenance error: " + e.getClass().getSimpleName());
                Log.w(TAG, status, e);
            }
            probeTermuxControlListener();
            handler.postDelayed(this, 60000);
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        BridgeState.linkServiceRunning = true;
        setStatus("Starting Trident link service");
        clearEndpointState();
        startAsForeground();
        startHttpServer();
        nsd = (NsdManager) getSystemService(NSD_SERVICE);
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
            if (wm != null) {
                multicastLock = wm.createMulticastLock("TridentAdbLink");
                multicastLock.setReferenceCounted(false);
                multicastLock.acquire();
            }
        } catch (Exception e) { Log.w(TAG, "Multicast lock unavailable", e); }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        startAsForeground();
        boolean fastReconnect = intent != null && intent.getBooleanExtra("fast_reconnect", false);
        boolean forceCycle = intent != null && intent.getBooleanExtra("force_cycle", false);
        canChangeSettings = checkSelfPermission("android.permission.WRITE_SECURE_SETTINGS") == PackageManager.PERMISSION_GRANTED;
        // Arm the Termux reconnect before endpoint discovery. The discovery callback
        // can then dispatch immediately instead of waiting for the 60-second maintenance tick.
        if (!BridgeState.adbClientConnected) {
            termuxReconnectPending = true;
            termuxReconnectDispatched.set(false);
        }
        if (fastReconnect) {
            beginFastReconnect();
        } else if (forceCycle && canChangeSettings && readWirelessDebugging()) {
            refreshWirelessDebugging();
        } else if (!readWirelessDebugging()) {
            if (canChangeSettings) enableWirelessDebugging();
            else {
                setStatus("Wireless debugging is off; WRITE_SECURE_SETTINGS is not granted");
                restartDiscovery();
            }
        } else {
            setStatus("Wireless debugging is on; discovering ADB endpoint");
            restartDiscovery();
        }
        handler.removeCallbacks(maintenance);
        probeTermuxControlListener();
        handler.postDelayed(maintenance, 60000);
        return START_STICKY;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    private JSONObject setGoalWakeLock(boolean enabled) throws Exception {
        synchronized (goalWakeLockMonitor) {
            if (enabled) {
                if (goalWakeLock == null) {
                    PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
                    if (power == null) throw new IllegalStateException("Power manager is unavailable");
                    goalWakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Trident:PCMGoal");
                    goalWakeLock.setReferenceCounted(false);
                }
                // Lease expires automatically if PCM disappears. PCM renews
                // this every minute during a live goal.
                if (goalWakeLock.isHeld()) goalWakeLock.release();
                goalWakeLock.acquire(3 * 60 * 1000L);
            } else if (goalWakeLock != null && goalWakeLock.isHeld()) {
                goalWakeLock.release();
            }
            if (!enabled && goalWakeLock != null && !goalWakeLock.isHeld()) goalWakeLock = null;
            return new JSONObject()
                    .put("ok", true)
                    .put("enabled", enabled)
                    .put("held", goalWakeLock != null && goalWakeLock.isHeld())
                    .put("type", "PARTIAL_WAKE_LOCK");
        }
    }

    private void releaseGoalWakeLock() {
        synchronized (goalWakeLockMonitor) {
            try {
                if (goalWakeLock != null && goalWakeLock.isHeld()) goalWakeLock.release();
            } catch (Exception error) {
                Log.w(TAG, "Could not release goal CPU wake lock", error);
            }
            goalWakeLock = null;
        }
    }

    private void beginFastReconnect() {
        termuxReconnectPending = true;
        termuxReconnectDispatched.set(false);
        BridgeState.adbClientConnected = false;
        BridgeState.adbClientEndpoint = "";
        BridgeState.adbClientMessage = "Connecting Termux ADB client";
        if (!readWirelessDebugging()) {
            if (canChangeSettings) {
                setStatus("Enabling Wireless debugging");
                enableWirelessDebugging();
            } else {
                termuxReconnectPending = false;
                BridgeState.adbClientMessage =
                        "FAILED: Wireless debugging is off and secure-settings access is missing";
                setStatus("Wireless debugging is off; enable it in Developer options");
            }
            return;
        }

        // Keep a working TLS listener alive. A regular reconnect should not turn
        // Wireless debugging off and on, which rotates the port and adds seconds.
        if (!endpoint.isEmpty() && isEndpointReachable(endpoint)) {
            setEndpointState(endpoint, true);
            setStatus("Ready: " + endpoint);
            dispatchTermuxAdbReconnect();
            return;
        }

        setStatus("Discovering the paired ADB TLS endpoint");
        restartDiscovery();
    }

    private void dispatchTermuxAdbReconnect() {
        if (!termuxReconnectPending || !endpointReachable || endpoint.isEmpty()) return;
        final String controlToken = ControlTokenStore.read(this);
        if (controlToken.isEmpty()) {
            setStatus("Termux token not configured; run the Termux installer");
            return;
        }
        if (!termuxReconnectDispatched.compareAndSet(false, true)) return;

        final String requestedEndpoint = endpoint;
        BridgeState.adbClientConnected = false;
        BridgeState.adbClientEndpoint = "";
        BridgeState.adbClientMessage = "Connecting to " + requestedEndpoint;
        setStatus("Connecting ADB client: " + requestedEndpoint);

        Thread worker = new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                URL url = new URL("http://127.0.0.1:" + TERMUX_CONTROL_PORT + "/reconnect");
                connection = (HttpURLConnection) url.openConnection();
                connection.setRequestMethod("POST");
                connection.setConnectTimeout(500);
                connection.setReadTimeout(16000);
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                connection.setRequestProperty("X-Trident-Token", controlToken);

                byte[] body = new JSONObject().put("endpoint", requestedEndpoint)
                        .toString().getBytes(StandardCharsets.UTF_8);
                connection.setFixedLengthStreamingMode(body.length);
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(body);
                    output.flush();
                }

                int httpCode = connection.getResponseCode();
                InputStream responseStream = httpCode >= 200 && httpCode < 300
                        ? connection.getInputStream() : connection.getErrorStream();
                StringBuilder responseText = new StringBuilder();
                if (responseStream != null) {
                    try (BufferedReader reader = new BufferedReader(
                            new InputStreamReader(responseStream, StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = reader.readLine()) != null) responseText.append(line);
                    }
                }
                JSONObject result = new JSONObject(responseText.toString());
                boolean connected = httpCode >= 200 && httpCode < 300
                        && result.optBoolean("connected", false);
                if (!connected) {
                    String reason = result.optString("message",
                            "Termux ADB listener returned HTTP " + httpCode);
                    throw new IOException(reason);
                }

                String connectedEndpoint = result.optString("endpoint", requestedEndpoint);
                BridgeState.adbClientConnected = true;
                BridgeState.adbClientEndpoint = connectedEndpoint;
                BridgeState.adbClientMessage = "Connected";
                BridgeState.termuxListenerReachable = true;
                BridgeState.termuxListenerMessage = "Listener responding";
                termuxReconnectPending = false;
                termuxReconnectDispatched.set(false);
                setStatus("Ready: " + requestedEndpoint);
                Log.i(TAG, "Termux ADB client connected at " + connectedEndpoint);
            } catch (Exception error) {
                String reason = error instanceof java.net.ConnectException
                        ? "Termux reconnect listener is not running"
                        : (error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage());
                BridgeState.adbClientConnected = false;
                BridgeState.adbClientEndpoint = "";
                BridgeState.adbClientMessage = "FAILED: " + reason;
                BridgeState.termuxListenerReachable = false;
                BridgeState.termuxListenerMessage = reason;
                termuxReconnectPending = false;
                termuxReconnectDispatched.set(false);
                setStatus("ADB reconnect failed: " + reason);
                Log.e(TAG, status, error);
            } finally {
                if (connection != null) connection.disconnect();
            }
        }, "trident-termux-adb-reconnect");
        worker.setDaemon(true);
        worker.start();
        Log.i(TAG, "Dispatched fast reconnect to local Termux listener for " + requestedEndpoint);
    }

    private void startAsForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL,
                    "Trident phone-control link", NotificationManager.IMPORTANCE_LOW));
        }
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(this, CHANNEL);
        int notificationIcon = getResources().getIdentifier(
                "ic_stat_trident", "drawable", getPackageName());
        if (notificationIcon == 0) notificationIcon = android.R.drawable.stat_sys_data_bluetooth;
        Notification notification = builder.setContentTitle("Trident Hybrid ADB")
                .setContentText("Wireless debugging link and local control bridge are running")
                .setSmallIcon(notificationIcon)
                .setOngoing(true).setContentIntent(pi).build();
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(1, notification, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
            } else startForeground(1, notification);
        } catch (Exception e) {
            Log.e(TAG, "Cannot start foreground link service", e);
            startForeground(1, notification);
        }
    }

    private boolean readWirelessDebugging() {
        canChangeSettings = checkSelfPermission("android.permission.WRITE_SECURE_SETTINGS") == PackageManager.PERMISSION_GRANTED;
        try {
            debugEnabled = Settings.Global.getInt(getContentResolver(), "adb_wifi_enabled", 0) == 1;
        } catch (Exception e) {
            debugEnabled = false;
        }
        return debugEnabled;
    }

    private void setStatus(String value) {
        status = value == null ? "" : value;
        BridgeState.linkStatus = status;
    }

    private void setEndpointState(String value, boolean reachable) {
        endpoint = value == null ? "" : value;
        endpointReachable = reachable && !endpoint.isEmpty();
        BridgeState.adbEndpoint = endpoint;
        BridgeState.endpointReachable = endpointReachable;
    }

    private void clearEndpointState() {
        setEndpointState("", false);
        lastPort = 0;
    }

    private void stopDiscoveryIfRunning() {
        NsdManager.DiscoveryListener activeListener = discoveryListener;
        if (nsd != null) {
            synchronized (trackedServiceCallbacks) {
                for (NsdManager.ServiceInfoCallback callback : trackedServiceCallbacks.values()) {
                    try { nsd.unregisterServiceInfoCallback(callback); }
                    catch (Exception e) { Log.w(TAG, "Could not unregister ADB service-info callback", e); }
                }
                trackedServiceCallbacks.clear();
            }
            if (discoveryRunning && activeListener != null) {
                try { nsd.stopServiceDiscovery(activeListener); } catch (Exception ignored) {}
            }
        }
        if (discoveryListener == activeListener) discoveryListener = null;
        discoveryRunning = false;
    }

    private void enableWirelessDebugging() {
        if (!canChangeSettings) return;
        clearEndpointState();
        stopDiscoveryIfRunning();
        try {
            Settings.Global.putInt(getContentResolver(), "adb_wifi_enabled", 1);
            debugEnabled = readWirelessDebugging();
            setStatus(debugEnabled ? "Wireless debugging enabled; discovering endpoint"
                    : "Android did not enable Wireless debugging");
            if (debugEnabled) handler.postDelayed(this::restartDiscovery, 350);
            Log.i(TAG, status);
        } catch (Exception e) {
            setStatus("Cannot enable Wireless debugging: " + e.getClass().getSimpleName());
            Log.e(TAG, status, e);
        }
    }

    private void refreshWirelessDebugging() {
        clearEndpointState();
        stopDiscoveryIfRunning();
        setStatus("Refreshing Wireless debugging endpoint");
        try {
            Settings.Global.putInt(getContentResolver(), "adb_wifi_enabled", 0);
            debugEnabled = readWirelessDebugging();
            handler.postDelayed(() -> {
                try {
                    Settings.Global.putInt(getContentResolver(), "adb_wifi_enabled", 1);
                    debugEnabled = readWirelessDebugging();
                    if (!debugEnabled) {
                        setStatus("Android did not re-enable Wireless debugging");
                        Log.e(TAG, status);
                        return;
                    }
                } catch (Exception e) {
                    setStatus("Could not re-enable Wireless debugging");
                    Log.e(TAG, status, e);
                    return;
                }
                handler.postDelayed(this::restartDiscovery, 2200);
            }, 1600);
        } catch (Exception e) {
            setStatus("Could not refresh Wireless debugging: " + e.getClass().getSimpleName());
            Log.e(TAG, status, e);
        }
    }

    private void restartDiscovery() {
        if (shuttingDown || nsd == null) {
            setStatus("Android Network Service Discovery unavailable");
            return;
        }
        clearEndpointState();
        stopDiscoveryIfRunning();
        handler.postDelayed(this::startDiscovery, 300);
    }

    private boolean supportsServiceInfoCallbacks() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return false;
        try {
            // Android 13 extension 7 introduced the per-service continuous info callback.
            Class<?> extensions = Class.forName("android.os.ext.SdkExtensions");
            java.lang.reflect.Method method = extensions.getMethod("getExtensionVersion", int.class);
            Object version = method.invoke(null, Build.VERSION_CODES.TIRAMISU);
            return version instanceof Integer && ((Integer) version) >= 7;
        } catch (Exception unavailable) {
            return false;
        }
    }

    private boolean supportsHostAddressList() {
        return supportsServiceInfoCallbacks();
    }

    private void startDiscovery() {
        // Use the widely supported DNS-SD listener to ensure ADB TLS services are found
        // on all supported devices. The newer per-service callback is layered on below.
        startLegacyDiscovery();
    }

    private void registerContinuousService(NsdServiceInfo found) {
        if (found == null || nsd == null || shuttingDown) return;
        if (!supportsServiceInfoCallbacks()) {
            resolve(found);
            return;
        }
        final String key = found.getServiceName() == null ? found.toString() : found.getServiceName();
        synchronized (trackedServiceCallbacks) {
            if (trackedServiceCallbacks.containsKey(key)) return;
        }
        NsdManager.ServiceInfoCallback callback = new NsdManager.ServiceInfoCallback() {
            @Override public void onServiceUpdated(NsdServiceInfo info) {
                handleResolvedService(info, key);
            }
            @Override public void onServiceLost() {
                unregisterContinuousServiceByKey(key, true);
            }
            @Override public void onServiceInfoCallbackRegistrationFailed(int errorCode) {
                unregisterContinuousServiceByKey(key, false);
                Log.w(TAG, "ADB continuous service update registration failed: " + errorCode);
            }
            @Override public void onServiceInfoCallbackUnregistered() {
                trackedServiceCallbacks.remove(key);
            }
        };
        synchronized (trackedServiceCallbacks) { trackedServiceCallbacks.put(key, callback); }
        try {
            nsd.registerServiceInfoCallback(found, nsdExecutor, callback);
            // Resolve immediately so the first ADB endpoint is available without waiting
            // for a later service-info change; the callback keeps subsequent changes current.
            resolve(found);
        } catch (Exception | LinkageError e) {
            unregisterContinuousServiceByKey(key, false);
            Log.w(TAG, "Continuous ADB tracking unavailable; using one-shot resolution", e);
            resolve(found);
        }
    }

    private void unregisterContinuousService(NsdServiceInfo service, boolean restartWhenCurrent) {
        if (service == null) return;
        String key = service.getServiceName() == null ? service.toString() : service.getServiceName();
        unregisterContinuousServiceByKey(key, restartWhenCurrent);
    }

    private void unregisterContinuousServiceByKey(String key, boolean restartWhenCurrent) {
        NsdManager.ServiceInfoCallback callback = trackedServiceCallbacks.remove(key);
        if (callback != null && nsd != null) {
            try { nsd.unregisterServiceInfoCallback(callback); } catch (Exception ignored) {}
        }
        if (restartWhenCurrent && key.equals(lastServiceName) && !endpoint.isEmpty()) {
            clearEndpointState();
            setStatus("ADB service disappeared; rediscovering");
            handler.postDelayed(LinkService.this::restartDiscovery, 350);
        }
    }

    private void startLegacyDiscovery() {
        if (shuttingDown || nsd == null || discoveryRunning) return;
        NsdManager.DiscoveryListener listener = new NsdManager.DiscoveryListener() {
            @Override public void onDiscoveryStarted(String type) {
                if (discoveryListener != this) return;
                discoveryRunning = true;
                setStatus("Scanning for paired ADB TLS service");
            }
            @Override public void onServiceFound(NsdServiceInfo service) {
                if (discoveryListener != this) return;
                String type = service.getServiceType() == null ? "" : service.getServiceType();
                if (type.contains("_adb-tls-connect._tcp")) resolve(service);
            }
            @Override public void onServiceLost(NsdServiceInfo service) {
                if (discoveryListener != this) return;
                if (service.getServiceName() != null && service.getServiceName().equals(lastServiceName)
                        && (lastPort == 0 || service.getPort() == lastPort)) {
                    clearEndpointState();
                    setStatus("ADB service disappeared; rediscovering");
                    handler.postDelayed(LinkService.this::restartDiscovery, 300);
                }
            }
            @Override public void onDiscoveryStopped(String type) {
                if (discoveryListener == this) discoveryRunning = false;
            }
            @Override public void onStartDiscoveryFailed(String type, int code) {
                if (discoveryListener != this) return;
                discoveryRunning = false;
                discoveryListener = null;
                setStatus("Service discovery failed (" + code + ")");
                try { nsd.stopServiceDiscovery(this); } catch (Exception ignored) {}
                handler.postDelayed(LinkService.this::startDiscovery, 4000);
            }
            @Override public void onStopDiscoveryFailed(String type, int code) {
                if (discoveryListener != this) return;
                discoveryRunning = false;
                discoveryListener = null;
                try { nsd.stopServiceDiscovery(this); } catch (Exception ignored) {}
                handler.postDelayed(LinkService.this::startDiscovery, 2000);
            }
        };
        discoveryListener = listener;
        try { nsd.discoverServices("_adb-tls-connect._tcp", NsdManager.PROTOCOL_DNS_SD, listener); }
        catch (Exception e) {
            discoveryRunning = false;
            if (discoveryListener == listener) discoveryListener = null;
            setStatus("Cannot start discovery: " + e.getClass().getSimpleName());
            Log.e(TAG, status, e);
            handler.postDelayed(this::startDiscovery, 5000);
        }
    }

    @SuppressWarnings("deprecation")
    private void resolve(NsdServiceInfo found) {
        final String key = found.getServiceName() == null ? found.toString() : found.getServiceName();
        if (!resolving.add(key)) return;
        try {
            nsd.resolveService(found, new NsdManager.ResolveListener() {
                @Override public void onResolveFailed(NsdServiceInfo info, int error) {
                    resolving.remove(key);
                    Log.w(TAG, "ADB NSD resolve failed: " + error);
                }
                @Override public void onServiceResolved(NsdServiceInfo info) {
                    resolving.remove(key);
                    handleResolvedService(info, key);
                }
            });
        } catch (Exception e) {
            resolving.remove(key);
            Log.w(TAG, "Resolve request failed", e);
        }
    }

    private void handleResolvedService(NsdServiceInfo info, String key) {
        try {
            List<InetAddress> hosts;
            if (supportsHostAddressList()) {
                hosts = info.getHostAddresses();
            } else {
                hosts = Collections.singletonList(legacyHost(info));
            }
            int port = info.getPort();
            for (InetAddress discovered : hosts) {
                InetAddress host = preferReachableLocalHost(discovered);
                if (host == null || port <= 0 || !isThisPhone(host)) continue;
                String address = clean(host.getHostAddress());
                String adbHost = address.indexOf(':') >= 0 ? "[" + address + "]" : address;
                String candidate = adbHost + ":" + port;
                if (!isEndpointReachable(candidate)) {
                    Log.w(TAG, "Discovered ADB endpoint is not accepting TCP: " + candidate);
                    continue;
                }
                lastPort = port;
                lastServiceName = info.getServiceName() == null ? key : info.getServiceName();
                setEndpointState(candidate, true);
                setStatus("Ready: " + candidate);
                Log.i(TAG, status);
                dispatchTermuxAdbReconnect();
                return;
            }
        } catch (Exception e) {
            Log.w(TAG, "Cannot validate resolved ADB service", e);
        }
    }

    @SuppressWarnings("deprecation")
    private InetAddress legacyHost(NsdServiceInfo info) {
        return info.getHost();
    }

    private boolean isEndpointReachable(String value) {
        try {
            String host = value;
            int colon = value.lastIndexOf(':');
            if (colon <= 0) return false;
            host = value.substring(0, colon);
            if (host.startsWith("[") && host.endsWith("]")) host = host.substring(1, host.length() - 1);
            int port = Integer.parseInt(value.substring(colon + 1));
            Socket socket = new Socket();
            try {
                socket.connect(new InetSocketAddress(host, port), 850);
                return true;
            } finally { try { socket.close(); } catch (Exception ignored) {} }
        } catch (Exception e) { return false; }
    }

    private InetAddress preferReachableLocalHost(InetAddress discovered) {
        if (discovered == null || !discovered.isLoopbackAddress()) return discovered;
        InetAddress best = null;
        int bestScore = Integer.MAX_VALUE;
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            while (interfaces != null && interfaces.hasMoreElements()) {
                NetworkInterface ni = interfaces.nextElement();
                String name = ni.getName() == null ? "" : ni.getName().toLowerCase(Locale.ROOT);
                Enumeration<InetAddress> addresses = ni.getInetAddresses();
                while (addresses.hasMoreElements()) {
                    InetAddress candidate = addresses.nextElement();
                    if (candidate.isLoopbackAddress() || candidate.isAnyLocalAddress()
                            || candidate.isMulticastAddress() || candidate.isLinkLocalAddress()) continue;
                    int score = 100;
                    if (name.startsWith("wlan") || name.startsWith("wifi")) score -= 60;
                    if (candidate instanceof Inet4Address) score -= 20;
                    if (candidate.isSiteLocalAddress()) score -= 10;
                    if (score < bestScore) { best = candidate; bestScore = score; }
                }
            }
        } catch (Exception e) { Log.w(TAG, "Cannot choose a routable local ADB address", e); }
        return best != null ? best : discovered;
    }

    private boolean isThisPhone(InetAddress host) {
        if (host.isLoopbackAddress()) return true;
        String wanted = clean(host.getHostAddress());
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            while (interfaces != null && interfaces.hasMoreElements()) {
                Enumeration<InetAddress> addresses = interfaces.nextElement().getInetAddresses();
                while (addresses.hasMoreElements()) {
                    String local = clean(addresses.nextElement().getHostAddress());
                    if (wanted.equals(local) || (wanted.startsWith("::ffff:") && wanted.substring(7).equals(local))) return true;
                }
            }
        } catch (Exception e) { Log.w(TAG, "Cannot list local IP addresses", e); }
        return false;
    }

    private String clean(String value) {
        if (value == null) return "";
        int percent = value.indexOf('%');
        return percent < 0 ? value : value.substring(0, percent);
    }

    private void startHttpServer() {
        if (httpThread != null && httpThread.isAlive()) return;
        Thread worker = new Thread(() -> {
            ServerSocket server = null;
            try {
                server = new ServerSocket();
                server.setReuseAddress(true);
                server.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), HTTP_PORT), 12);
                httpSocket = server;
                BridgeState.localBridgeListening = true;
                while (!shuttingDown) {
                    try {
                        Socket client = server.accept();
                        try {
                            httpWorkers.execute(() -> handleHttp(client));
                        } catch (RejectedExecutionException overloaded) {
                            Log.w(TAG, "Local bridge is busy; rejecting an excess connection");
                            try { client.close(); } catch (IOException ignored) { }
                        }
                    } catch (SocketException e) {
                        if (!shuttingDown) Log.w(TAG, "Local bridge socket interrupted", e);
                    } catch (Exception e) {
                        if (!shuttingDown) Log.w(TAG, "Local bridge HTTP error", e);
                    }
                }
            } catch (Exception e) {
                setStatus("Local bridge port unavailable");
                Log.e(TAG, status, e);
            } finally {
                BridgeState.localBridgeListening = false;
                if (httpSocket == server) httpSocket = null;
                if (httpThread == Thread.currentThread()) httpThread = null;
                if (!shuttingDown) {
                    handler.postDelayed(() -> {
                        if (!shuttingDown && (httpThread == null || !httpThread.isAlive())) startHttpServer();
                    }, 3000);
                }
                if (server != null) {
                    try { server.close(); } catch (Exception ignored) {}
                }
            }
        }, "trident-local-http");
        worker.setDaemon(true);
        httpThread = worker;
        worker.start();
    }

    private void handleHttp(Socket client) {
        try (Socket socket = client) {
            socket.setSoTimeout(2500);
            InputStream in = new BufferedInputStream(socket.getInputStream());
            OutputStream out = socket.getOutputStream();
            String request = readLine(in);
            if (request == null) return;
            String[] parts = request.trim().split("\\s+", 3);
            if (parts.length < 2) {
                writeHttpResponse(out, 400, "application/json; charset=utf-8",
                        new JSONObject().put("ok", false).put("error", "BAD_REQUEST").toString());
                return;
            }
            String method = parts[0].toUpperCase(Locale.ROOT);
            Uri requestUri = Uri.parse("http://127.0.0.1" + parts[1]);
            String path = requestUri.getPath();

            int length = 0;
            String line;
            while ((line = readLine(in)) != null && line.length() > 0) {
                int separator = line.indexOf(':');
                if (separator > 0 && "content-length".equalsIgnoreCase(line.substring(0, separator).trim())) {
                    try {
                        length = Integer.parseInt(line.substring(separator + 1).trim());
                        if (length < 0) throw new NumberFormatException("negative length");
                    } catch (NumberFormatException invalid) {
                        writeHttpResponse(out, 400, "application/json; charset=utf-8",
                                new JSONObject().put("ok", false).put("error", "INVALID_CONTENT_LENGTH").toString());
                        return;
                    }
                    if (length > 65536) {
                        writeHttpResponse(out, 413, "application/json; charset=utf-8",
                                new JSONObject().put("ok", false).put("error", "BODY_TOO_LARGE").toString());
                        return;
                    }
                }
            }
            byte[] bodyBytes = new byte[length];
            int received = 0;
            while (received < length) {
                int n = in.read(bodyBytes, received, length - received);
                if (n < 0) break;
                received += n;
            }
            if (received != length) {
                writeHttpResponse(out, 400, "application/json; charset=utf-8",
                        new JSONObject().put("ok", false).put("error", "TRUNCATED_BODY").toString());
                return;
            }
            String body = new String(bodyBytes, 0, received, StandardCharsets.UTF_8);
            int code = 200;
            String contentType = "application/json; charset=utf-8";
            String response;
            byte[] binaryResponse = null;
            boolean knownPath = "/endpoint".equals(path) || "/status".equals(path) || "/health".equals(path)
                    || "/agent/ready".equals(path)
                    || "/accessibility/tree".equals(path) || "/accessibility/tree/fast".equals(path)
                    || "/accessibility/screenshot".equals(path) || "/accessibility/observation".equals(path)
                    || "/accessibility/action".equals(path)
                    || "/accessibility/events".equals(path) || "/goal/wake-lock".equals(path)
                    || "/apps/resolve".equals(path) || "/apps/launch".equals(path)
                    || "/adb-client-status".equals(path) || "/notifications".equals(path);
            boolean methodAllowed = ("GET".equals(method) && ("/endpoint".equals(path)
                    || "/status".equals(path) || "/health".equals(path) || "/agent/ready".equals(path)
                    || "/accessibility/tree".equals(path) || "/accessibility/tree/fast".equals(path)
                    || "/accessibility/screenshot".equals(path) || "/accessibility/observation".equals(path)
                    || "/accessibility/events".equals(path)
                    || "/goal/wake-lock".equals(path) || "/notifications".equals(path)))
                    || ("POST".equals(method) && ("/apps/resolve".equals(path) || "/apps/launch".equals(path)
                    || "/accessibility/action".equals(path) || "/adb-client-status".equals(path)));
            if (knownPath && !methodAllowed) {
                code = 405;
                response = new JSONObject().put("ok", false).put("error", "METHOD_NOT_ALLOWED").toString();
            } else if (!knownPath) {
                code = 404;
                response = new JSONObject().put("ok", false).put("error", "NOT_FOUND").toString();
            } else {
                try {
                    if ("/endpoint".equals(path)) {
                        contentType = "text/plain; charset=utf-8";
                        response = endpoint.isEmpty() ? "WAIT\n" : endpoint + "\n";
                    } else if ("/status".equals(path) || "/health".equals(path)) {
                        response = buildStatus().toString();
                    } else if ("/agent/ready".equals(path)) {
                        boolean accessibilityConnected = BridgeState.accessibilityService != null;
                        response = new JSONObject()
                                .put("ok", true)
                                .put("serviceRunning", BridgeState.linkServiceRunning)
                                .put("localBridgeListening", BridgeState.localBridgeListening)
                                .put("accessibilityConnected", accessibilityConnected)
                                .put("ready", BridgeState.linkServiceRunning
                                        && BridgeState.localBridgeListening && accessibilityConnected)
                                .toString();
                    } else if ("/accessibility/observation".equals(path)) {
                        AccessibilityBridgeService service = BridgeState.accessibilityService;
                        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                            code = 404;
                            response = new JSONObject().put("ok", false)
                                    .put("error", "TRIDENT_OBSERVATION_UNSUPPORTED")
                                    .put("message", "Paired Accessibility screenshots require Android 11 or newer; use the UI tree and ADB screenshot fallback.")
                                    .toString();
                        } else if (service == null) {
                            code = 503;
                            response = new JSONObject().put("ok", false).put("error", "ACCESSIBILITY_NOT_ENABLED").toString();
                        } else {
                            response = service.observation().toString();
                        }
                    } else if ("/notifications".equals(path)) {
                        response = NotificationBridgeService.snapshot(this).toString();
                    } else if ("/goal/wake-lock".equals(path)) {
                        boolean enabled = "true".equalsIgnoreCase(requestUri.getQueryParameter("enabled"))
                                || "1".equals(requestUri.getQueryParameter("enabled"));
                        response = setGoalWakeLock(enabled).toString();
                    } else if ("/accessibility/events".equals(path)) {
                        AccessibilityBridgeService service = BridgeState.accessibilityService;
                        if (service == null) {
                            code = 503;
                            response = new JSONObject().put("ok", false).put("error", "ACCESSIBILITY_NOT_ENABLED").toString();
                        } else {
                            long after = Math.max(0L, requestUri.getQueryParameter("after") == null
                                    ? 0L : Long.parseLong(requestUri.getQueryParameter("after")));
                            String requestedEpoch = requestUri.getQueryParameter("eventEpoch");
                            boolean epochChanged = requestedEpoch != null
                                    && !BridgeState.accessibilityEventEpoch.equals(requestedEpoch);
                            if (epochChanged) after = 0L;
                            int waitMs = epochChanged ? 0 : Math.max(0, Math.min(2200,
                                    requestUri.getQueryParameter("waitMs") == null
                                            ? 0 : Integer.parseInt(requestUri.getQueryParameter("waitMs"))));
                            int limit = Math.max(1, Math.min(32, requestUri.getQueryParameter("limit") == null
                                    ? 24 : Integer.parseInt(requestUri.getQueryParameter("limit"))));
                            response = service.eventsSince(after, waitMs, limit).toString();
                        }
                    } else if ("/adb-client-status".equals(path)) {
                        JSONObject report = new JSONObject(body);
                        boolean connected = report.optBoolean("connected", false);
                        String clientEndpoint = report.optString("endpoint", "");
                        String message = report.optString("message",
                                connected ? "Connected" : "ADB client did not connect");
                        BridgeState.adbClientConnected = connected;
                        BridgeState.adbClientEndpoint = connected ? clientEndpoint : "";
                        BridgeState.adbClientMessage = connected ? message : "FAILED: " + message;
                        termuxReconnectPending = false;
                        termuxReconnectDispatched.set(false);
                        if (connected) {
                            setStatus("Ready: " + endpoint);
                            Log.i(TAG, "Termux ADB client connected at " + clientEndpoint);
                        } else {
                            setStatus("ADB client reconnect failed: " + message);
                            Log.w(TAG, status);
                        }
                        response = new JSONObject().put("ok", true)
                                .put("connected", connected).put("endpoint", clientEndpoint).toString();
                    } else if ("/apps/resolve".equals(path) || "/apps/launch".equals(path)) {
                        JSONObject appRequest = new JSONObject(body);
                        Intent appIntent = buildRegisteredAppIntent(appRequest);
                        android.content.pm.ResolveInfo resolvedActivity = appIntent == null ? null
                                : getPackageManager().resolveActivity(appIntent, PackageManager.MATCH_DEFAULT_ONLY);
                        if (appIntent == null || resolvedActivity == null || resolvedActivity.activityInfo == null) {
                            response = new JSONObject().put("ok", true).put("available", false)
                                    .put("reason", "registered_intent_or_launchable_app_not_found").toString();
                        } else {
                            String resolvedPackage = appIntent.getComponent() != null
                                    ? appIntent.getComponent().getPackageName() : resolvedActivity.activityInfo.packageName;
                            if ("/apps/resolve".equals(path)) {
                                response = new JSONObject().put("ok", true).put("available", true)
                                        .put("action", appRequest.optString("action", ""))
                                        .put("packageName", resolvedPackage).toString();
                            } else {
                                appIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                                startActivity(appIntent);
                                response = new JSONObject().put("ok", true).put("launched", true)
                                        .put("action", appRequest.optString("action", ""))
                                        .put("packageName", resolvedPackage).toString();
                            }
                        }
                    } else if ("/accessibility/screenshot".equals(path)) {
                        AccessibilityBridgeService service = BridgeState.accessibilityService;
                        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                            code = 404;
                            response = new JSONObject().put("ok", false)
                                    .put("error", "TRIDENT_SCREENSHOT_UNSUPPORTED")
                                    .put("message", "Accessibility screenshot capture requires Android 11 or newer.")
                                    .toString();
                        } else if (service == null) {
                            code = 503;
                            response = new JSONObject().put("ok", false).put("error", "ACCESSIBILITY_NOT_ENABLED").toString();
                        } else {
                            binaryResponse = service.captureScreenshotJpeg(1024, 82);
                            contentType = "image/jpeg";
                            response = "";
                        }
                    } else if ("/accessibility/tree".equals(path) || "/accessibility/tree/fast".equals(path)) {
                        AccessibilityBridgeService service = BridgeState.accessibilityService;
                        if (service == null) {
                            code = 503;
                            response = new JSONObject().put("ok", false).put("error", "ACCESSIBILITY_NOT_ENABLED").toString();
                        } else response = service.snapshot("/accessibility/tree/fast".equals(path)).toString();
                    } else {
                        AccessibilityBridgeService service = BridgeState.accessibilityService;
                        if (service == null) {
                            code = 503;
                            response = new JSONObject().put("ok", false).put("error", "ACCESSIBILITY_NOT_ENABLED").toString();
                        } else {
                            JSONObject actionRequest = null;
                            try {
                                actionRequest = new JSONObject(body);
                                JSONObject actionResult;
                                synchronized (service) {
                                    long accessibilityEventBefore = BridgeState.lastAccessibilityEventSequence;
                                    actionResult = service.performBridgeAction(actionRequest);
                                    if (actionResult.optBoolean("ok", false)) {
                                        try { service.awaitUiSettled(accessibilityEventBefore, 400); }
                                        catch (InterruptedException interrupted) {
                                            Thread.currentThread().interrupt();
                                        }
                                    }
                                    actionResult.put("eventEpoch", BridgeState.accessibilityEventEpoch)
                                            .put("eventSequence", BridgeState.lastAccessibilityEventSequence);
                                }
                                response = actionResult.toString();
                            } catch (Exception actionError) {
                                // The proposal is acknowledged at the bridge boundary. If native
                                // Accessibility cannot map/perform it, return feedback for PCM/GPT
                                // to inspect and rewrite instead of an HTTP-level rejection.
                                String requestedAction = actionRequest == null ? "" : actionRequest.optString("action", "");
                                boolean invalidGesture = "tap".equals(requestedAction) || "hold".equals(requestedAction)
                                        || "swipe".equals(requestedAction);
                                response = new JSONObject()
                                        .put("ok", false)
                                        .put("accepted", true)
                                        .put("performed", false)
                                        .put("needsModelRewrite", true)
                                        .put("action", requestedAction)
                                        .put("requested", actionRequest == null ? new JSONObject() : actionRequest)
                                        .put("attempts", new org.json.JSONArray().put(new JSONObject()
                                                .put("type", "dispatch_exception")
                                                .put("performed", false)
                                                .put("reason", String.valueOf(actionError.getMessage()))))
                                        .put("eventEpoch", BridgeState.accessibilityEventEpoch)
                                        .put("eventSequence", BridgeState.lastAccessibilityEventSequence)
                                        .put("error", invalidGesture ? "gesture_invalid" : actionError.getClass().getSimpleName())
                                        .put("message", "Action proposal received but not performed: "
                                                + String.valueOf(actionError.getMessage())
                                                + ". Re-observe the current screen and revise the action.")
                                        .toString();
                                Log.w(TAG, "Accessibility action deferred for model revision", actionError);
                            }
                        }
                    }
                } catch (IllegalArgumentException | org.json.JSONException e) {
                    code = 400;
                    response = new JSONObject().put("ok", false)
                            .put("error", e.getClass().getSimpleName())
                            .put("message", String.valueOf(e.getMessage())).toString();
                } catch (SecurityException e) {
                    code = 403;
                    response = new JSONObject().put("ok", false)
                            .put("error", e.getClass().getSimpleName())
                            .put("message", String.valueOf(e.getMessage())).toString();
                } catch (Exception e) {
                    code = 500;
                    response = new JSONObject().put("ok", false)
                            .put("error", e.getClass().getSimpleName())
                            .put("message", String.valueOf(e.getMessage())).toString();
                    Log.e(TAG, "Local bridge request failed: " + method + " " + path, e);
                }
            }
            if (binaryResponse != null) {
                try {
                    writeHttpResponse(out, code, contentType, binaryResponse);
                } finally {
                    Arrays.fill(binaryResponse, (byte) 0);
                }
            } else {
                writeHttpResponse(out, code, contentType, response);
            }
        } catch (Exception e) {
            Log.w(TAG, "Could not complete local bridge HTTP request", e);
        }
    }

    private String normalizeAppLabel(String value) {
        if (value == null) return "";
        return value.trim().replaceAll("\\s+", " ").toLowerCase(java.util.Locale.ROOT);
    }

    private Intent buildRegisteredAppIntent(JSONObject request) {
        String packageName = request == null ? "" : request.optString("packageName", "").trim();
        String action = request == null ? "" : request.optString("action", "").trim();
        String appName = request == null ? "" : request.optString("appName", "").trim();
        if (!packageName.isEmpty() && action.isEmpty() && appName.isEmpty()) {
            if (!packageName.matches("[A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)+")) return null;
            return getPackageManager().getLaunchIntentForPackage(packageName);
        }
        if (packageName.isEmpty() && action.isEmpty() && !appName.isEmpty()) {
            if (appName.length() > 80) return null;
            PackageManager pm = getPackageManager();
            String wanted = normalizeAppLabel(appName);
            String matchedPackage = null;

            // Resolve from installed launchable applications first. Some apps (including
            // Grok) put the real name on the ApplicationInfo while their launcher
            // ActivityInfo label is intentionally empty. getApplicationLabel() is the
            // authoritative package-level label API for this case.
            List<android.content.pm.ApplicationInfo> installed = pm.getInstalledApplications(PackageManager.GET_META_DATA);
            for (android.content.pm.ApplicationInfo application : installed) {
                if (application == null || application.packageName == null) continue;
                Intent launch = pm.getLaunchIntentForPackage(application.packageName);
                if (launch == null) continue;
                CharSequence label = pm.getApplicationLabel(application);
                String applicationName = normalizeAppLabel(label == null ? "" : label.toString());
                String packageLabel = normalizeAppLabel(application.packageName);
                if (wanted.equals(applicationName) || wanted.equals(packageLabel)) {
                    if (matchedPackage != null && !matchedPackage.equals(application.packageName)) return null;
                    matchedPackage = application.packageName;
                }
            }
            if (matchedPackage != null) return pm.getLaunchIntentForPackage(matchedPackage);

            // Fallback for apps that expose an activity-specific launcher label that
            // differs from their application label.
            Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            List<android.content.pm.ResolveInfo> launchers = pm.queryIntentActivities(launcher, PackageManager.MATCH_DEFAULT_ONLY);
            android.content.pm.ActivityInfo match = null;
            for (android.content.pm.ResolveInfo info : launchers) {
                if (info.activityInfo == null || info.activityInfo.applicationInfo == null) continue;
                CharSequence activityLabel = info.loadLabel(pm);
                if (activityLabel == null || activityLabel.toString().trim().isEmpty()) {
                    activityLabel = info.activityInfo.loadLabel(pm);
                }
                CharSequence applicationLabel = pm.getApplicationLabel(info.activityInfo.applicationInfo);
                String activityName = normalizeAppLabel(activityLabel == null ? "" : activityLabel.toString());
                String applicationName = normalizeAppLabel(applicationLabel == null ? "" : applicationLabel.toString());
                String packageLabel = normalizeAppLabel(info.activityInfo.packageName);
                if (wanted.equals(activityName) || wanted.equals(applicationName) || wanted.equals(packageLabel)) {
                    if (match != null && !match.packageName.equals(info.activityInfo.packageName)) return null;
                    match = info.activityInfo;
                }
            }
            return match == null ? null : pm.getLaunchIntentForPackage(match.packageName);
        }
        if (!packageName.isEmpty() || action.isEmpty() || !appName.isEmpty()) return null;
        switch (action) {
            case Settings.ACTION_SETTINGS: return new Intent(Settings.ACTION_SETTINGS);
            case Settings.ACTION_WIFI_SETTINGS: return new Intent(Settings.ACTION_WIFI_SETTINGS);
            case Settings.ACTION_BLUETOOTH_SETTINGS: return new Intent(Settings.ACTION_BLUETOOTH_SETTINGS);
            case Settings.ACTION_DISPLAY_SETTINGS: return new Intent(Settings.ACTION_DISPLAY_SETTINGS);
            case Settings.ACTION_SOUND_SETTINGS: return new Intent(Settings.ACTION_SOUND_SETTINGS);
            case Settings.ACTION_LOCATION_SOURCE_SETTINGS: return new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS);
            case "android.settings.NOTIFICATION_SETTINGS": return new Intent("android.settings.NOTIFICATION_SETTINGS");
            case Settings.ACTION_ACCESSIBILITY_SETTINGS: return new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
            case Settings.ACTION_PRIVACY_SETTINGS: return new Intent(Settings.ACTION_PRIVACY_SETTINGS);
            case Settings.ACTION_SECURITY_SETTINGS: return new Intent(Settings.ACTION_SECURITY_SETTINGS);
            default: return null;
        }
    }


    private void writeHttpResponse(OutputStream out, int code, String contentType, String response) throws IOException {
        writeHttpResponse(out, code, contentType, response.getBytes(StandardCharsets.UTF_8));
    }

    private void writeHttpResponse(OutputStream out, int code, String contentType, byte[] bytes) throws IOException {
        String reason;
        switch (code) {
            case 200: reason = "OK"; break;
            case 400: reason = "Bad Request"; break;
            case 403: reason = "Forbidden"; break;
            case 404: reason = "Not Found"; break;
            case 401: reason = "Unauthorized"; break;
            case 405: reason = "Method Not Allowed"; break;
            case 413: reason = "Payload Too Large"; break;
            case 503: reason = "Service Unavailable"; break;
            default: reason = "Internal Server Error"; break;
        }
        out.write(("HTTP/1.1 " + code + " " + reason + "\r\nContent-Type: " + contentType
                + "\r\nContent-Length: " + bytes.length
                + "\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        out.write(bytes);
        out.flush();
    }

    private String readLine(InputStream input) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        int value;
        while ((value = input.read()) != -1) {
            if (value == '\n') break;
            if (value != '\r') bytes.write(value);
            if (bytes.size() > 8192) throw new IOException("HTTP header line too large");
        }
        if (value == -1 && bytes.size() == 0) return null;
        return bytes.toString("UTF-8");
    }

    private JSONObject buildStatus() throws Exception {
        JSONObject result = new JSONObject();
        result.put("ok", true);
        result.put("serviceRunning", true);
        result.put("localBridgeListening", BridgeState.localBridgeListening);
        result.put("endpoint", endpoint);
        result.put("endpointReachable", endpointReachable && !endpoint.isEmpty());
        result.put("adbClientConnected", BridgeState.adbClientConnected);
        result.put("adbClientEndpoint", BridgeState.adbClientEndpoint);
        result.put("adbClientMessage", BridgeState.adbClientMessage);
        result.put("termuxListenerReachable", BridgeState.termuxListenerReachable);
        result.put("termuxListenerMessage", BridgeState.termuxListenerMessage);
        result.put("linkStatus", status);
        result.put("wirelessDebugging", readWirelessDebugging());
        result.put("writeSecureSettingsGranted", canChangeSettings);
        result.put("status", status);
        result.put("accessibilityConnected", BridgeState.accessibilityService != null);
        synchronized (goalWakeLockMonitor) {
            result.put("goalWakeLockHeld", goalWakeLock != null && goalWakeLock.isHeld());
        }
        result.put("permissions", new JSONObject()
                .put("accessibility", PermissionStatus.accessibility(this))
                .put("batteryOptimizationIgnored", PermissionStatus.batteryExempt(this))
                .put("wifiEnabled", PermissionStatus.wifiEnabled(this))
                .put("writeSecureSettings", canChangeSettings)
                .put("allFilesAccess", PermissionStatus.allFilesAccess(this))
                .put("notificationListener", PermissionStatus.notificationListenerEnabled(this))
                .put("notificationListenerConnected", NotificationBridgeService.isConnected()));
        result.put("runtimePermissions", new JSONObject()
                .put("notifications", Build.VERSION.SDK_INT < 33
                        || PermissionStatus.hasPermission(this, "android.permission.POST_NOTIFICATIONS"))
                .put("nearbyWifiDevices", Build.VERSION.SDK_INT < 33
                        || PermissionStatus.hasPermission(this, "android.permission.NEARBY_WIFI_DEVICES"))
                .put("locationForLegacyDiscovery", Build.VERSION.SDK_INT >= 33
                        || PermissionStatus.hasPermission(this, "android.permission.ACCESS_FINE_LOCATION")));
        return result;
    }

    private final AtomicBoolean termuxProbeInFlight = new AtomicBoolean(false);

    private void probeTermuxControlListener() {
        if (!termuxProbeInFlight.compareAndSet(false, true)) return;
        Thread worker = new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL("http://127.0.0.1:" + TERMUX_CONTROL_PORT + "/health").openConnection();
                connection.setRequestMethod("GET");
                connection.setConnectTimeout(400);
                connection.setReadTimeout(400);
                int code = connection.getResponseCode();
                boolean ready = code >= 200 && code < 300;
                BridgeState.termuxListenerReachable = ready;
                BridgeState.termuxListenerMessage = ready ? "Listener responding" : "Listener HTTP " + code;
            } catch (Exception error) {
                BridgeState.termuxListenerReachable = false;
                BridgeState.termuxListenerMessage = error instanceof java.net.ConnectException
                        ? "Listener not running" : error.getClass().getSimpleName();
            } finally {
                if (connection != null) connection.disconnect();
                termuxProbeInFlight.set(false);
            }
        }, "trident-termux-listener-probe");
        worker.setDaemon(true);
        worker.start();
    }

    private void scheduleRecoveryAlarm(long delayMs) {
        try {
            AlarmManager alarms = (AlarmManager) getSystemService(ALARM_SERVICE);
            if (alarms == null) return;
            Intent restart = new Intent(this, ServiceRestartReceiver.class);
            PendingIntent pending = PendingIntent.getBroadcast(this, 778, restart,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            long when = System.currentTimeMillis() + Math.max(2500, delayMs);
            if (Build.VERSION.SDK_INT >= 31 && alarms.canScheduleExactAlarms()) {
                alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, when, pending);
                Log.i(TAG, "Scheduled exact service recovery alarm");
            } else {
                alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, when, pending);
                Log.i(TAG, "Scheduled inexact service recovery alarm; grant Alarms & reminders for exact background restart");
            }
        } catch (Exception e) {
            Log.w(TAG, "Could not schedule service recovery alarm", e);
        }
    }

    @Override public void onTaskRemoved(Intent rootIntent) {
        scheduleRecoveryAlarm(3000);
        super.onTaskRemoved(rootIntent);
    }

    @Override public void onDestroy() {
        // Android normally restarts START_STICKY services after process reclamation.
        // This alarm also recovers a service removed from the task by the OS.
        scheduleRecoveryAlarm(5000);
        shuttingDown = true;
        BridgeState.linkServiceRunning = false;
        BridgeState.localBridgeListening = false;
        clearEndpointState();
        setStatus("Link service stopped");
        handler.removeCallbacksAndMessages(null);
        httpWorkers.shutdownNow();
        stopDiscoveryIfRunning();
        nsdExecutor.shutdownNow();
        try { if (httpSocket != null) httpSocket.close(); } catch (Exception ignored) {}
        try { if (multicastLock != null && multicastLock.isHeld()) multicastLock.release(); } catch (Exception ignored) {}
        stopForeground(Service.STOP_FOREGROUND_REMOVE);
        releaseGoalWakeLock();
        super.onDestroy();
    }
}

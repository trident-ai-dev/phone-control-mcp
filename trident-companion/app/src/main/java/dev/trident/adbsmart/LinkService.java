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
    private static final String TERMUX_CONTROL_TOKEN = LocalBuildConfig.TERMUX_CONTROL_TOKEN;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private HandlerThread phoneMindThread;
    private Handler phoneMindHandler;
    private final AtomicBoolean phoneMindTrainingScheduled = new AtomicBoolean(false);
    private final Runnable phoneMindTraining = new Runnable() {
        @Override public void run() {
            if (shuttingDown) return;
            PhoneMind mind = BridgeState.phoneMind;
            if (mind != null && mind.isAutoTrainingEnabled() && mind.hasPendingTraining()
                    && isPhoneMindTrainingSafe()
                    && phoneMindTrainingScheduled.compareAndSet(false, true)) {
                try {
                    Log.i(TAG, "Starting quiet PhoneMind training batch");
                    JSONObject result = mind.train();
                    Log.i(TAG, "PhoneMind training batch: trained=" + result.optBoolean("trained")
                            + ", reason=" + result.optString("reason", "promoted_or_no_reason"));
                } catch (Exception error) {
                    Log.w(TAG, "PhoneMind background training paused", error);
                } finally {
                    phoneMindTrainingScheduled.set(false);
                }
            }
            if (phoneMindHandler != null) phoneMindHandler.postDelayed(this, 10 * 60 * 1000L);
        }
    };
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
            2, 4, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<Runnable>(32),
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
                }
            } catch (Exception e) {
                setStatus("Link maintenance error: " + e.getClass().getSimpleName());
                Log.w(TAG, status, e);
            }
            handler.postDelayed(this, 15000);
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        BridgeState.linkServiceRunning = true;
        BridgeState.phoneMind = PhoneMind.get(this);
        phoneMindThread = new HandlerThread("trident-phonemind-trainer");
        phoneMindThread.start();
        phoneMindHandler = new Handler(phoneMindThread.getLooper());
        phoneMindHandler.postDelayed(phoneMindTraining, 45000);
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
        handler.postDelayed(maintenance, 15000);
        return START_STICKY;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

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
        if (!termuxReconnectPending || !endpointReachable || endpoint.isEmpty()
                || !termuxReconnectDispatched.compareAndSet(false, true)) return;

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
                connection.setRequestProperty("X-Trident-Token", TERMUX_CONTROL_TOKEN);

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
            String path = parts[1];
            int query = path.indexOf('?');
            if (query >= 0) path = path.substring(0, query);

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
                    || "/accessibility/screenshot".equals(path) || "/accessibility/action".equals(path)
                    || "/apps/resolve".equals(path) || "/apps/launch".equals(path)
                    || "/phonemind/status".equals(path) || "/phonemind/learning/start".equals(path)
                    || "/phonemind/learning/transition".equals(path)
                    || "/phonemind/learning/feedback".equals(path) || "/phonemind/learning/review".equals(path)
                    || "/phonemind/learning/correct".equals(path) || "/phonemind/train".equals(path)
                    || "/phonemind/decide".equals(path) || "/phonemind/auto".equals(path)
                    || "/phonemind/selftest".equals(path) || "/adb-client-status".equals(path)
                    ;
            boolean methodAllowed = ("GET".equals(method) && ("/endpoint".equals(path)
                    || "/status".equals(path) || "/health".equals(path) || "/agent/ready".equals(path)
                    || "/accessibility/tree".equals(path) || "/accessibility/tree/fast".equals(path)
                    || "/accessibility/screenshot".equals(path) || "/phonemind/status".equals(path) || "/phonemind/learning/review".equals(path)))
                    || ("POST".equals(method) && ("/apps/resolve".equals(path) || "/apps/launch".equals(path)
                    || "/accessibility/action".equals(path)
                    || "/phonemind/learning/start".equals(path) || "/phonemind/learning/transition".equals(path)
                    || "/phonemind/learning/feedback".equals(path)
                    || "/phonemind/learning/correct".equals(path) || "/phonemind/train".equals(path) || "/phonemind/decide".equals(path)
                    || "/phonemind/auto".equals(path) || "/phonemind/selftest".equals(path)
                    || "/adb-client-status".equals(path)));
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
                        if (service == null) {
                            code = 503;
                            response = new JSONObject().put("ok", false).put("error", "ACCESSIBILITY_NOT_ENABLED").toString();
                        } else {
                            binaryResponse = service.captureScreenshotJpeg(512, 72);
                            contentType = "image/jpeg";
                            response = "";
                        }
                    } else if ("/accessibility/tree".equals(path) || "/accessibility/tree/fast".equals(path)) {
                        AccessibilityBridgeService service = BridgeState.accessibilityService;
                        if (service == null) {
                            code = 503;
                            response = new JSONObject().put("ok", false).put("error", "ACCESSIBILITY_NOT_ENABLED").toString();
                        } else response = service.snapshot("/accessibility/tree/fast".equals(path)).toString();
                    } else if ("/phonemind/status".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        if (mind == null) {
                            response = new JSONObject().put("ok", false)
                                    .put("error", "PHONEMIND_NOT_INITIALIZED").toString();
                        } else {
                            JSONObject mindStatus = mind.status();
                            mindStatus.put("trainingScheduled", phoneMindTrainingScheduled.get());
                            response = mindStatus.toString();
                        }
                    } else if ("/phonemind/learning/start".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        if (mind == null) throw new IllegalStateException("PhoneMind is not initialized");
                        response = mind.startTask(new JSONObject(body)).toString();
                    } else if ("/phonemind/learning/transition".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        if (mind == null) throw new IllegalStateException("PhoneMind is not initialized");
                        JSONObject transition = new JSONObject(body);
                        response = mind.recordTransition(
                                transition.optJSONObject("before"),
                                transition.optJSONObject("action"),
                                transition.optJSONObject("after"),
                                transition.optBoolean("actionAccepted", false)).toString();
                    } else if ("/phonemind/learning/feedback".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        if (mind == null) throw new IllegalStateException("PhoneMind is not initialized");
                        JSONObject result = mind.finishTask(new JSONObject(body));
                        response = result.toString();
                        if (mind.hasPendingTraining() && phoneMindHandler != null) {
                            phoneMindHandler.removeCallbacks(phoneMindTraining);
                            phoneMindHandler.postDelayed(phoneMindTraining, 45000);
                        }
                    } else if ("/phonemind/learning/review".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        if (mind == null) throw new IllegalStateException("PhoneMind is not initialized");
                        response = mind.reviewTasks().toString();
                    } else if ("/phonemind/learning/correct".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        if (mind == null) throw new IllegalStateException("PhoneMind is not initialized");
                        JSONObject result = mind.correctTask(new JSONObject(body));
                        response = result.toString();
                        if (mind.hasPendingTraining() && phoneMindHandler != null) {
                            phoneMindHandler.removeCallbacks(phoneMindTraining);
                            phoneMindHandler.postDelayed(phoneMindTraining, 45000);
                        }
                    } else if ("/phonemind/train".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        if (mind == null) throw new IllegalStateException("PhoneMind is not initialized");
                        if (mind.isTrainingInProgress() || !phoneMindTrainingScheduled.compareAndSet(false, true)) {
                            response = new JSONObject().put("ok", true).put("started", false)
                                    .put("trainingInProgress", mind.isTrainingInProgress())
                                    .put("trainingScheduled", phoneMindTrainingScheduled.get())
                                    .put("message", "A PhoneMind training batch is already running or queued").toString();
                        } else if (phoneMindHandler == null) {
                            phoneMindTrainingScheduled.set(false);
                            throw new IllegalStateException("PhoneMind background worker is unavailable");
                        } else {
                            boolean queued = phoneMindHandler.post(() -> {
                                try {
                                    JSONObject trainingResult = mind.train();
                                    Log.i(TAG, "Manual PhoneMind training completed: " + trainingResult);
                                } catch (Exception error) {
                                    Log.w(TAG, "Manual PhoneMind training failed", error);
                                } finally {
                                    phoneMindTrainingScheduled.set(false);
                                }
                            });
                            if (!queued) {
                                phoneMindTrainingScheduled.set(false);
                                throw new IllegalStateException("PhoneMind worker rejected the training job");
                            }
                            response = new JSONObject().put("ok", true).put("started", true)
                                    .put("trainingScheduled", true)
                                    .put("trainingInProgress", false)
                                    .put("message", "PhoneMind training was queued on Trident's background worker").toString();
                        }
                    } else if ("/phonemind/auto".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        if (mind == null) throw new IllegalStateException("PhoneMind is not initialized");
                        JSONObject requestBody = new JSONObject(body);
                        mind.setAutoTrainingEnabled(requestBody.optBoolean("enabled", true));
                        response = mind.status().toString();
                    } else if ("/phonemind/selftest".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        if (mind == null) throw new IllegalStateException("PhoneMind is not initialized");
                        response = mind.deepSelfTest(getApplicationContext()).toString();
                    } else if ("/phonemind/decide".equals(path)) {
                        PhoneMind mind = BridgeState.phoneMind;
                        AccessibilityBridgeService service = BridgeState.accessibilityService;
                        if (mind == null) throw new IllegalStateException("PhoneMind is not initialized");
                        if (service == null) {
                            code = 503;
                            response = new JSONObject().put("ok", false).put("error", "ACCESSIBILITY_NOT_ENABLED").toString();
                        } else {
                            JSONObject requestBody = new JSONObject(body);
                            response = mind.decide(requestBody.optString("goal", ""), service.snapshot()).toString();
                        }
                    } else {
                        AccessibilityBridgeService service = BridgeState.accessibilityService;
                        if (service == null) {
                            code = 503;
                            response = new JSONObject().put("ok", false).put("error", "ACCESSIBILITY_NOT_ENABLED").toString();
                        } else {
                            PhoneMind mind = BridgeState.phoneMind;
                            JSONObject actionRequest = new JSONObject(body);
                            // PhoneAgent already owns the verified before/after trees. When it
                            // defers recording, skip duplicate main-thread snapshots; the action
                            // endpoint still invalidates and settles the next screen for every caller.
                            boolean inlineLearning = mind != null && mind.isLearningActive()
                                    && actionRequest.optBoolean("recordLearning", true);
                            JSONObject before = inlineLearning ? service.snapshot() : null;
                            long accessibilityEventBefore = BridgeState.lastAccessibilityEventSequence;
                            try {
                                JSONObject actionResult = service.performBridgeAction(actionRequest);
                                // Invalidate proactively, then wait for event quieting before returning
                                // the next tree, even when no event arrives or inline learning is skipped.
                                if (actionResult.optBoolean("ok", false)) {
                                    service.invalidateFastSnapshotCache();
                                    try { service.awaitUiSettled(accessibilityEventBefore, 450); }
                                    catch (InterruptedException interrupted) {
                                        Thread.currentThread().interrupt();
                                    }
                                }
                                if (before != null) {
                                    JSONObject after = null;
                                    try { after = service.snapshot(); } catch (Exception ignored) { }
                                    JSONObject learning = mind.recordTransition(before, actionRequest, after,
                                            actionResult.optBoolean("ok", false));
                                    actionResult.put("learning", learning);
                                }
                                response = actionResult.toString();
                            } catch (Exception actionError) {
                                if (before != null) {
                                    try { mind.recordTransition(before, actionRequest, null, false); } catch (Exception ignored) { }
                                }
                                throw actionError;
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
            Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            List<android.content.pm.ResolveInfo> launchers = getPackageManager().queryIntentActivities(launcher, PackageManager.MATCH_DEFAULT_ONLY);
            android.content.pm.ActivityInfo match = null;
            for (android.content.pm.ResolveInfo info : launchers) {
                if (info.activityInfo == null || info.activityInfo.applicationInfo == null) continue;
                CharSequence label = info.loadLabel(getPackageManager());
                if (label != null && appName.equalsIgnoreCase(label.toString().trim())) {
                    if (match != null && !match.packageName.equals(info.activityInfo.packageName)) return null;
                    match = info.activityInfo;
                }
            }
            return match == null ? null : getPackageManager().getLaunchIntentForPackage(match.packageName);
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
        result.put("linkStatus", status);
        result.put("wirelessDebugging", readWirelessDebugging());
        result.put("writeSecureSettingsGranted", canChangeSettings);
        result.put("status", status);
        result.put("accessibilityConnected", BridgeState.accessibilityService != null);
        result.put("notificationListenerConnected", BridgeState.notificationListenerConnected);
        PhoneMind mind = BridgeState.phoneMind;
        if (mind != null) {
            try {
                JSONObject mindStatus = mind.status();
                mindStatus.put("trainingScheduled", phoneMindTrainingScheduled.get());
                result.put("phoneMind", mindStatus);
            }
            catch (Exception error) { result.put("phoneMind", new JSONObject().put("ok", false)); }
        }
        result.put("notificationsSeen", BridgeState.notificationsSeen);
        result.put("lastNotificationEventAt", BridgeState.lastNotificationEventAt);
        result.put("permissions", new JSONObject()
                .put("accessibility", PermissionStatus.accessibility(this))
                .put("notificationAccess", PermissionStatus.notifications(this))
                .put("deviceAdmin", PermissionStatus.deviceAdmin(this))
                .put("overlay", PermissionStatus.overlay(this))
                .put("allFiles", PermissionStatus.allFiles(this))
                .put("writeSettings", PermissionStatus.writeSettings(this))
                .put("installPackages", PermissionStatus.installPackages(this))
                .put("usageAccess", PermissionStatus.usageAccess(this))
                .put("exactAlarms", PermissionStatus.exactAlarms(this))
                .put("batteryOptimizationIgnored", PermissionStatus.batteryExempt(this))
                .put("manageMedia", PermissionStatus.mediaManagement(this))
                .put("wifiEnabled", PermissionStatus.wifiEnabled(this))
                .put("pipSupported", PermissionStatus.pipSupported(this)));
        result.put("runtimePermissions", new JSONObject()
                .put("notifications", PermissionStatus.hasPermission(this, "android.permission.POST_NOTIFICATIONS"))
                .put("nearbyWifiDevices", PermissionStatus.hasPermission(this, "android.permission.NEARBY_WIFI_DEVICES"))
                .put("fineLocation", PermissionStatus.hasPermission(this, "android.permission.ACCESS_FINE_LOCATION"))
                .put("coarseLocation", PermissionStatus.hasPermission(this, "android.permission.ACCESS_COARSE_LOCATION"))
                .put("camera", PermissionStatus.cameraPermission(this))
                .put("cameraFlashAvailable", PermissionStatus.cameraFlashAvailable(this))
                .put("bluetoothConnect", PermissionStatus.hasPermission(this, "android.permission.BLUETOOTH_CONNECT"))
                .put("bluetoothScan", PermissionStatus.hasPermission(this, "android.permission.BLUETOOTH_SCAN"))
                .put("bluetoothHardware", PermissionStatus.bluetoothHardware(this))
                .put("accounts", PermissionStatus.accountsPermission(this))
                .put("nfcPermission", PermissionStatus.hasPermission(this, "android.permission.NFC"))
                .put("nfcHardware", PermissionStatus.nfcHardware(this))
                .put("biometricHardware", PermissionStatus.biometricAvailable(this)));
        result.put("backgroundDataStatus", PermissionStatus.backgroundDataStatus(this));
        return result;
    }

    private boolean isPhoneMindTrainingSafe() {
        try {
            PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
            if (power == null || power.isInteractive()) return false;
            BatteryManager battery = (BatteryManager) getSystemService(BATTERY_SERVICE);
            if (battery == null) return false;
            int batteryState = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_STATUS);
            if (batteryState != BatteryManager.BATTERY_STATUS_CHARGING
                    && batteryState != BatteryManager.BATTERY_STATUS_FULL) return false;
            if (Build.VERSION.SDK_INT >= 29) {
                int thermal = power.getCurrentThermalStatus();
                if (thermal > PowerManager.THERMAL_STATUS_LIGHT) return false;
            }
            return true;
        } catch (Exception ignored) {
            return false;
        }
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
        if (phoneMindHandler != null) phoneMindHandler.removeCallbacksAndMessages(null);
        if (phoneMindThread != null) {
            if (Build.VERSION.SDK_INT >= 18) phoneMindThread.quitSafely();
            else phoneMindThread.quit();
        }
        if (BridgeState.phoneMind != null) BridgeState.phoneMind = null;
        httpWorkers.shutdownNow();
        stopDiscoveryIfRunning();
        nsdExecutor.shutdownNow();
        try { if (httpSocket != null) httpSocket.close(); } catch (Exception ignored) {}
        try { if (multicastLock != null && multicastLock.isHeld()) multicastLock.release(); } catch (Exception ignored) {}
        stopForeground(Service.STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}

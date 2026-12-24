package dev.trident.adbsmart;

public final class BridgeState {
    private BridgeState() {}
    public static volatile AccessibilityBridgeService accessibilityService = null;
    public static volatile boolean linkServiceRunning = false;
    public static volatile boolean localBridgeListening = false;
    public static volatile String adbEndpoint = "";
    public static volatile String linkStatus = "Starting";
    public static volatile boolean endpointReachable = false;
    public static volatile boolean adbClientConnected = false;
    public static volatile boolean termuxListenerReachable = false;
    public static volatile String termuxListenerMessage = "Not checked";
    public static volatile String adbClientEndpoint = "";
    public static volatile String adbClientMessage = "";
    public static final String accessibilityEventEpoch = java.util.UUID.randomUUID().toString();
    public static volatile long lastAccessibilityEventSequence = 0;
}

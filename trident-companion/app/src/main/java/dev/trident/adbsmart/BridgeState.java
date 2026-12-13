package dev.trident.adbsmart;

public final class BridgeState {
    private BridgeState() {}
    public static volatile AccessibilityBridgeService accessibilityService = null;
    public static volatile PhoneMind phoneMind = null;
    public static volatile boolean linkServiceRunning = false;
    public static volatile boolean localBridgeListening = false;
    public static volatile String adbEndpoint = "";
    public static volatile String linkStatus = "Starting";
    public static volatile boolean endpointReachable = false;
    public static volatile boolean adbClientConnected = false;
    public static volatile String adbClientEndpoint = "";
    public static volatile String adbClientMessage = "";
    public static volatile boolean notificationListenerConnected = false;
    public static volatile long notificationsSeen = 0;
    public static volatile long lastNotificationEventAt = 0;
    public static volatile String lastAccessibilityPackage = "";
    public static volatile int lastAccessibilityEventType = 0;
    public static volatile long lastAccessibilityEventAt = 0;
    public static volatile long lastAccessibilityEventSequence = 0;
}

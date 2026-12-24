package dev.trident.adbsmart;

import android.content.Context;
import android.content.ComponentName;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.view.accessibility.AccessibilityManager;
import java.util.List;
import android.content.pm.PackageManager;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.PowerManager;
import android.os.Environment;
import android.provider.Settings;

public final class PermissionStatus {
    private PermissionStatus() {}

    public static boolean accessibility(Context c) {
        AccessibilityManager manager = (AccessibilityManager) c.getSystemService(Context.ACCESSIBILITY_SERVICE);
        if (manager == null) return false;
        List<AccessibilityServiceInfo> services = manager.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK);
        for (AccessibilityServiceInfo info : services) {
            ComponentName component = ComponentName.unflattenFromString(info.getId());
            if (component != null && component.getPackageName().equals(c.getPackageName())
                    && component.getClassName().equals(AccessibilityBridgeService.class.getName())) return true;
            if (info.getId() != null && info.getId().contains("AccessibilityBridgeService")) return true;
        }
        return false;
    }

    public static boolean pipSupported(Context c) {
        return Build.VERSION.SDK_INT >= 26
                && c.getPackageManager().hasSystemFeature("android.software.picture_in_picture");
    }

    public static boolean batteryExempt(Context c) {
        if (Build.VERSION.SDK_INT < 23) return true;
        PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(c.getPackageName());
    }

    public static boolean wifiEnabled(Context c) {
        WifiManager wm = (WifiManager) c.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        try { return wm != null && wm.isWifiEnabled(); }
        catch (Exception e) { return false; }
    }

    public static boolean hasPermission(Context c, String permission) {
        return c.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean allFilesAccess(Context c) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && Environment.isExternalStorageManager();
    }

    public static boolean notificationListenerEnabled(Context c) {
        String enabled = Settings.Secure.getString(c.getContentResolver(), "enabled_notification_listeners");
        if (enabled == null || enabled.isEmpty()) return false;
        ComponentName component = new ComponentName(c, NotificationBridgeService.class);
        for (String entry : enabled.split(":")) {
            ComponentName parsed = ComponentName.unflattenFromString(entry);
            if (component.equals(parsed)) return true;
        }
        return false;
    }
}

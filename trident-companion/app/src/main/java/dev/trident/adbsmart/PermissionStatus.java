package dev.trident.adbsmart;

import android.app.AlarmManager;
import android.app.AppOpsManager;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.app.NotificationManager;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.view.accessibility.AccessibilityManager;
import java.util.List;

public final class PermissionStatus {
    private PermissionStatus() {}

    public static boolean accessibility(Context c) {
        AccessibilityManager manager = (AccessibilityManager) c.getSystemService(Context.ACCESSIBILITY_SERVICE);
        if (manager == null) return false;
        List<AccessibilityServiceInfo> services = manager.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK);
        String expected = c.getPackageName() + "/.AccessibilityBridgeService";
        for (AccessibilityServiceInfo info : services) {
            ComponentName component = ComponentName.unflattenFromString(info.getId());
            if (component != null && component.getPackageName().equals(c.getPackageName())
                    && component.getClassName().equals(AccessibilityBridgeService.class.getName())) return true;
            if (info.getId() != null && (info.getId().equals(expected)
                    || info.getId().contains("AccessibilityBridgeService"))) return true;
        }
        return false;
    }

    public static boolean notifications(Context c) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return false;
        if (Build.VERSION.SDK_INT >= 27) {
            return nm.isNotificationListenerAccessGranted(new ComponentName(c, NotificationBridgeService.class));
        }
        return false;
    }

    public static boolean deviceAdmin(Context c) {
        DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
        return dpm != null && dpm.isAdminActive(new ComponentName(c, TridentAdminReceiver.class));
    }

    public static boolean usageAccess(Context c) {
        AppOpsManager appOps = (AppOpsManager) c.getSystemService(Context.APP_OPS_SERVICE);
        if (appOps == null) return false;
        int mode = checkUsageStatsOp(appOps, c);
        return mode == AppOpsManager.MODE_ALLOWED;
    }

    @SuppressWarnings("deprecation")
    private static int checkUsageStatsOp(AppOpsManager appOps, Context c) {
        if (Build.VERSION.SDK_INT >= 36) {
            return appOps.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS,
                    android.os.Process.myUid(), c.getPackageName());
        }
        return appOps.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS,
                android.os.Process.myUid(), c.getPackageName());
    }

    public static boolean overlay(Context c) {
        return Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(c);
    }
    public static boolean allFiles(Context c) {
        return Build.VERSION.SDK_INT < 30 || Environment.isExternalStorageManager();
    }
    public static boolean writeSettings(Context c) {
        return Build.VERSION.SDK_INT < 23 || Settings.System.canWrite(c);
    }
    public static boolean installPackages(Context c) {
        return Build.VERSION.SDK_INT < 26 || c.getPackageManager().canRequestPackageInstalls();
    }
    public static boolean exactAlarms(Context c) {
        if (Build.VERSION.SDK_INT < 31) return true;
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        return am != null && am.canScheduleExactAlarms();
    }
    public static boolean batteryExempt(Context c) {
        if (Build.VERSION.SDK_INT < 23) return true;
        PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(c.getPackageName());
    }
    public static boolean mediaManagement(Context c) {
        return Build.VERSION.SDK_INT < 31 || MediaStore.canManageMedia(c);
    }
    public static int backgroundDataStatus(Context c) {
        ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
        return cm == null ? -1 : cm.getRestrictBackgroundStatus();
    }
    public static boolean wifiEnabled(Context c) {
        WifiManager wm = (WifiManager) c.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        try { return wm != null && wm.isWifiEnabled(); }
        catch (Exception e) { return false; }
    }
    public static boolean hasPermission(Context c, String permission) {
        return c.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }
    public static boolean bluetoothHardware(Context c) {
        return c.getPackageManager().hasSystemFeature(PackageManager.FEATURE_BLUETOOTH);
    }
    public static boolean nfcHardware(Context c) {
        return c.getPackageManager().hasSystemFeature(PackageManager.FEATURE_NFC);
    }
    public static boolean bluetoothPermissions(Context c) {
        return Build.VERSION.SDK_INT < 31
                || (hasPermission(c, "android.permission.BLUETOOTH_CONNECT")
                && hasPermission(c, "android.permission.BLUETOOTH_SCAN"));
    }
    public static boolean accountsPermission(Context c) {
        return hasPermission(c, "android.permission.GET_ACCOUNTS");
    }
    public static boolean cameraFlashAvailable(Context c) {
        return c.getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH);
    }
    public static boolean cameraPermission(Context c) {
        return hasPermission(c, "android.permission.CAMERA");
    }
    public static boolean biometricAvailable(Context c) {
        return c.getPackageManager().hasSystemFeature(PackageManager.FEATURE_FINGERPRINT)
                || c.getPackageManager().hasSystemFeature("android.hardware.biometrics.face");
    }
    public static boolean pipSupported(Context c) {
        return Build.VERSION.SDK_INT >= 26
                && c.getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
    }
}

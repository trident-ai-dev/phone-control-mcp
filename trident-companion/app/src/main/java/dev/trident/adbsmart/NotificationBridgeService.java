package dev.trident.adbsmart;

import android.app.Notification;
import android.content.Context;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/** Exposes the current Android notification shade state to the local Trident bridge. */
public final class NotificationBridgeService extends NotificationListenerService {
    private static final int MAX_ACTIVE_NOTIFICATIONS = 200;
    private static final Map<String, JSONObject> ACTIVE = new ConcurrentHashMap<>();
    private static volatile boolean connected = false;

    @Override public void onListenerConnected() {
        super.onListenerConnected();
        connected = true;
        try {
            StatusBarNotification[] active = getActiveNotifications();
            if (active != null) for (StatusBarNotification item : active) cache(item);
        } catch (Exception ignored) { }
    }

    @Override public void onNotificationPosted(StatusBarNotification notification) {
        cache(notification);
    }

    @Override public void onNotificationRemoved(StatusBarNotification notification) {
        if (notification != null) ACTIVE.remove(notification.getKey());
    }

    @Override public void onListenerDisconnected() {
        connected = false;
        ACTIVE.clear();
        super.onListenerDisconnected();
        try { requestRebind(new android.content.ComponentName(this, NotificationBridgeService.class)); }
        catch (Exception ignored) { }
    }

    @Override public void onDestroy() {
        connected = false;
        ACTIVE.clear();
        super.onDestroy();
    }

    public static boolean isConnected() { return connected; }

    public static JSONObject snapshot(Context context) throws Exception {
        ArrayList<JSONObject> items = new ArrayList<>(ACTIVE.values());
        Collections.sort(items, new Comparator<JSONObject>() {
            @Override public int compare(JSONObject left, JSONObject right) {
                return Long.compare(right.optLong("postedAt"), left.optLong("postedAt"));
            }
        });
        JSONArray notifications = new JSONArray();
        for (int i = 0; i < items.size() && i < MAX_ACTIVE_NOTIFICATIONS; i++) {
            notifications.put(items.get(i));
        }
        boolean enabled = PermissionStatus.notificationListenerEnabled(context);
        return new JSONObject().put("ok", true)
                .put("enabled", enabled)
                .put("connected", connected)
                .put("count", notifications.length())
                .put("notifications", notifications);
    }

    private static void cache(StatusBarNotification sbn) {
        if (sbn == null) return;
        Notification notification = sbn.getNotification();
        Bundle extras = notification == null ? null : notification.extras;
        JSONObject item = new JSONObject();
        try {
            item.put("key", sbn.getKey());
            item.put("packageName", sbn.getPackageName());
            item.put("id", sbn.getId());
            item.put("postedAt", sbn.getPostTime());
            item.put("title", extraText(extras, Notification.EXTRA_TITLE, 512));
            item.put("text", extraText(extras, Notification.EXTRA_TEXT, 2048));
            item.put("bigText", extraText(extras, Notification.EXTRA_BIG_TEXT, 4096));
            item.put("subText", extraText(extras, Notification.EXTRA_SUB_TEXT, 512));
            item.put("summaryText", extraText(extras, Notification.EXTRA_SUMMARY_TEXT, 1024));
            item.put("category", notification == null ? "" : safe(notification.category, 80));
            item.put("groupKey", safe(sbn.getGroupKey(), 256));
            item.put("ongoing", sbn.isOngoing());
            item.put("clearable", sbn.isClearable());
            ACTIVE.put(sbn.getKey(), item);
            trimIfNeeded();
        } catch (Exception ignored) { }
    }

    private static void trimIfNeeded() {
        if (ACTIVE.size() <= MAX_ACTIVE_NOTIFICATIONS) return;
        String oldestKey = null;
        long oldestTime = Long.MAX_VALUE;
        for (Map.Entry<String, JSONObject> entry : ACTIVE.entrySet()) {
            long time = entry.getValue().optLong("postedAt");
            if (time < oldestTime) { oldestTime = time; oldestKey = entry.getKey(); }
        }
        if (oldestKey != null) ACTIVE.remove(oldestKey);
    }

    private static String extraText(Bundle extras, String key, int maxLength) {
        if (extras == null || key == null) return "";
        Object value = extras.get(key);
        return value instanceof CharSequence ? safe((CharSequence) value, maxLength) : "";
    }

    private static String safe(CharSequence value, int maxLength) {
        if (value == null) return "";
        String result = value.toString();
        return result.length() > maxLength ? result.substring(0, maxLength) : result;
    }
}

package dev.trident.adbsmart;

import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

public final class NotificationBridgeService extends NotificationListenerService {
    @Override public void onListenerConnected() {
        super.onListenerConnected();
        BridgeState.notificationListenerConnected = true;
    }
    @Override public void onListenerDisconnected() {
        BridgeState.notificationListenerConnected = false;
        super.onListenerDisconnected();
    }
    @Override public void onNotificationPosted(StatusBarNotification sbn) {
        BridgeState.notificationsSeen++;
        BridgeState.lastNotificationEventAt = System.currentTimeMillis();
        // The companion only tracks listener health and event counts.
        // It deliberately does not copy notification titles, text, or payloads.
    }
    @Override public void onNotificationRemoved(StatusBarNotification sbn) {
        BridgeState.lastNotificationEventAt = System.currentTimeMillis();
    }
    @Override public void onDestroy() {
        BridgeState.notificationListenerConnected = false;
        super.onDestroy();
    }
}

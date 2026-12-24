package dev.trident.adbsmart;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

public final class ControlTokenReceiver extends BroadcastReceiver {
    public static final String ACTION_SET_CONTROL_TOKEN = "dev.trident.adbsmart.SET_CONTROL_TOKEN";
    public static final String EXTRA_CONTROL_TOKEN = "control_token";
    private static final String TAG = "TridentTokenSetup";

    @Override public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_SET_CONTROL_TOKEN.equals(intent.getAction())) return;
        String token = intent.getStringExtra(EXTRA_CONTROL_TOKEN);
        if (!ControlTokenStore.isValidToken(token)) {
            Log.w(TAG, "Rejected an invalid Termux pairing token");
            return;
        }
        if (ControlTokenStore.store(context, token)) {
            Log.i(TAG, "Termux pairing token stored in app-private preferences");
        } else {
            Log.e(TAG, "Could not persist the Termux pairing token");
        }
    }
}

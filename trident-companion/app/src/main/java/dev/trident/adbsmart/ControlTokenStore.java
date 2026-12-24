package dev.trident.adbsmart;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.regex.Pattern;

final class ControlTokenStore {
    private static final String PREFS = "trident_bridge_credentials";
    private static final String KEY = "termux_control_token";
    private static final Pattern TOKEN_PATTERN = Pattern.compile("[A-Za-z0-9_-]{32,128}");

    private ControlTokenStore() {}

    static boolean isValidToken(String token) {
        return token != null && TOKEN_PATTERN.matcher(token).matches();
    }

    static String read(Context context) {
        SharedPreferences preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String token = preferences.getString(KEY, "");
        return isValidToken(token) ? token : "";
    }

    static boolean store(Context context, String token) {
        if (!isValidToken(token)) return false;
        SharedPreferences preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return preferences.edit().putString(KEY, token).commit();
    }
}

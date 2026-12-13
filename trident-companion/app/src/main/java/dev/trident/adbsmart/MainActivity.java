package dev.trident.adbsmart;

import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.app.PictureInPictureParams;
import android.util.Rational;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

public final class MainActivity extends Activity {
    private static final int COLOR_BACKGROUND = Color.rgb(7, 7, 7);
    private static final int COLOR_SURFACE = Color.rgb(17, 16, 14);
    private static final int COLOR_SURFACE_ALT = Color.rgb(25, 21, 16);
    private static final int COLOR_GOLD = Color.rgb(195, 154, 80);
    private static final int COLOR_GOLD_BRIGHT = Color.rgb(231, 202, 138);
    private static final int COLOR_TEXT = Color.rgb(243, 239, 231);
    private static final int COLOR_TEXT_SECONDARY = Color.rgb(196, 189, 176);
    private static final int COLOR_TEXT_MUTED = Color.rgb(143, 135, 121);
    private static final int COLOR_BORDER = Color.rgb(57, 46, 30);
    private TextView status;
    private TextView phoneMindStatus;
    private Button reconnectButton;
    private Button phoneMindTrainButton;
    private Button phoneMindAutoButton;
    private LinearLayout list;
    private final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final ExecutorService phoneMindStatusExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "phonemind-ui-status");
        thread.setDaemon(true);
        return thread;
    });
    private final AtomicBoolean phoneMindStatusInFlight = new AtomicBoolean(false);
    private volatile boolean activityDestroyed = false;
    private boolean reconnectInFlight = false;
    private long reconnectStartedAt = 0L;
    private String reconnectNotice = "";

    private final Runnable clearReconnectNotice = () -> {
        reconnectNotice = "";
        if (status != null && !activityDestroyed) status.setText(buildStatusText());
    };

    private final Runnable reconnectMonitor = new Runnable() {
        @Override public void run() {
            if (!reconnectInFlight || activityDestroyed) return;
            long elapsed = android.os.SystemClock.elapsedRealtime() - reconnectStartedAt;
            boolean linkReady = BridgeState.linkServiceRunning && BridgeState.localBridgeListening
                    && BridgeState.endpointReachable && !BridgeState.adbEndpoint.isEmpty()
                    && BridgeState.linkStatus != null && BridgeState.linkStatus.startsWith("Ready:");
            if (linkReady && BridgeState.adbClientConnected) {
                String connectedTo = BridgeState.adbClientEndpoint.isEmpty()
                        ? BridgeState.adbEndpoint : BridgeState.adbClientEndpoint;
                finishReconnect(true, "ADB connected: " + connectedTo);
                return;
            }
            String clientMessage = BridgeState.adbClientMessage == null ? "" : BridgeState.adbClientMessage;
            if (clientMessage.startsWith("FAILED:")) {
                finishReconnect(false, clientMessage.substring("FAILED:".length()).trim());
                return;
            }
            if (elapsed >= 15000L) {
                String detail = !clientMessage.isEmpty() ? clientMessage
                        : (BridgeState.linkStatus == null || BridgeState.linkStatus.trim().isEmpty()
                        ? "No ADB endpoint was discovered" : BridgeState.linkStatus);
                finishReconnect(false, "Reconnect failed: " + detail);
                return;
            }
            if (status != null) status.setText(buildStatusText());
            handler.postDelayed(this, 150L);
        }
    };

    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            if (status != null) status.setText(buildStatusText());
            refreshPhoneMindPanel();
            handler.postDelayed(this, 2500);
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        applyWindowTheme();
        configureSoftInputMode();
        buildUi();
        startLinkService();
        requestBaselineRuntimePermissions();
    }

    @SuppressWarnings("deprecation")
    private void configureSoftInputMode() {
        int mode = WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN;
        if (Build.VERSION.SDK_INT < 30) mode |= WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE;
        getWindow().setSoftInputMode(mode);
    }

    @SuppressWarnings("deprecation")
    private void applyWindowTheme() {
        android.view.Window window = getWindow();
        if (Build.VERSION.SDK_INT >= 30) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                window.setDecorFitsSystemWindows(false);
            }
            // Dark status/navigation icon appearance is supplied by TridentTheme.
            // Do not fetch the WindowInsetsController before the DecorView is attached.
        } else {
            window.getDecorView().setSystemUiVisibility(0);
        }
        if (Build.VERSION.SDK_INT >= 29 && Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        scroll.setBackgroundColor(COLOR_BACKGROUND);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setPadding(0, dp(18), 0, dp(18));
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets system = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(system.left, system.top, system.right,
                        Math.max(system.bottom, ime.bottom));
            } else applyLegacyInsets(view, insets, 0);
            return insets;
        });

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(20), dp(6), dp(20), dp(12));
        root.setBackgroundColor(COLOR_BACKGROUND);

        TextView eyebrow = styledText("PERSONAL DEVICE CONTROL", 10, COLOR_GOLD, true);
        eyebrow.setLetterSpacing(0.19f);
        eyebrow.setPadding(dp(1), 0, 0, dp(7));
        root.addView(eyebrow, matchWrap());

        LinearLayout brandRow = horizontalRow();
        TextView brand = styledText("TRIDENT", 31, COLOR_GOLD_BRIGHT, true);
        brand.setLetterSpacing(0.12f);
        brand.setIncludeFontPadding(false);
        brandRow.addView(brand, new LinearLayout.LayoutParams(0,
                LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        brandRow.addView(pill("VERSION " + installedVersionName(), COLOR_GOLD_BRIGHT,
                Color.rgb(35, 27, 15), COLOR_BORDER));
        root.addView(brandRow, matchWrap());

        TextView tagline = styledText("WIRELESS ADB  /  ACCESSIBILITY  /  SMART LINK", 10,
                COLOR_TEXT_MUTED, true);
        tagline.setLetterSpacing(0.075f);
        tagline.setPadding(dp(1), dp(3), 0, dp(17));
        root.addView(tagline, matchWrap());

        LinearLayout hero = new LinearLayout(this);
        hero.setOrientation(LinearLayout.VERTICAL);
        hero.setPadding(dp(18), dp(17), dp(18), dp(17));
        hero.setBackground(heroBackground());
        LinearLayout.LayoutParams heroParams = matchWrap();
        heroParams.bottomMargin = dp(19);
        root.addView(hero, heroParams);

        LinearLayout heroTop = horizontalRow();
        heroTop.addView(pill("●  LIVE LINK", Color.rgb(126, 207, 156),
                Color.rgb(17, 36, 27), Color.rgb(39, 75, 53)));
        View topSpacer = new View(this);
        heroTop.addView(topSpacer, new LinearLayout.LayoutParams(0, 1, 1));
        TextView androidLabel = styledText("ANDROID " + Build.VERSION.RELEASE, 10, COLOR_TEXT_MUTED, true);
        androidLabel.setLetterSpacing(0.08f);
        heroTop.addView(androidLabel);
        hero.addView(heroTop, matchWrap());

        TextView heroTitle = styledText("Your phone.\nYour command.", 25, COLOR_TEXT, true);
        heroTitle.setLineSpacing(dp(1), 1.02f);
        heroTitle.setPadding(0, dp(14), 0, dp(4));
        hero.addView(heroTitle, matchWrap());

        TextView heroCopy = styledText("A direct, intelligent connection to your device.", 12,
                COLOR_TEXT_SECONDARY, false);
        heroCopy.setPadding(0, 0, 0, dp(15));
        hero.addView(heroCopy, matchWrap());

        View separator = new View(this);
        separator.setBackgroundColor(Color.rgb(77, 61, 35));
        LinearLayout.LayoutParams separatorParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(1));
        separatorParams.bottomMargin = dp(12);
        hero.addView(separator, separatorParams);

        status = styledText("", 11, COLOR_GOLD_BRIGHT, true);
        status.setLetterSpacing(0.015f);
        status.setLineSpacing(dp(5), 1.0f);
        status.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        hero.addView(status, matchWrap());

        TextView quickHeading = styledText("QUICK ACTIONS", 10, COLOR_GOLD, true);
        quickHeading.setLetterSpacing(0.16f);
        quickHeading.setPadding(dp(1), dp(1), 0, dp(9));
        root.addView(quickHeading, matchWrap());

        LinearLayout actionsTop = horizontalRow();
        reconnectButton = actionButton("↻   Reconnect", true);
        reconnectButton.setOnClickListener(v -> reconnectLink());
        actionsTop.addView(reconnectButton, weightedActionParams());
        Button wireless = actionButton("Wireless debug", false);
        wireless.setOnClickListener(v -> openSettings(new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)));
        LinearLayout.LayoutParams wirelessParams = weightedActionParams();
        wirelessParams.leftMargin = dp(8);
        actionsTop.addView(wireless, wirelessParams);
        root.addView(actionsTop, matchWrap());

        LinearLayout actionsBottom = horizontalRow();
        Button runtime = actionButton("Grant permissions", false);
        runtime.setOnClickListener(v -> requestBaselineRuntimePermissions());
        actionsBottom.addView(runtime, weightedActionParams());
        Button pip = actionButton("Compact view", false);
        pip.setOnClickListener(v -> enterCompactMode());
        LinearLayout.LayoutParams pipParams = weightedActionParams();
        pipParams.leftMargin = dp(8);
        actionsBottom.addView(pip, pipParams);
        LinearLayout.LayoutParams actionBottomParams = matchWrap();
        actionBottomParams.topMargin = dp(8);
        actionBottomParams.bottomMargin = dp(23);
        root.addView(actionsBottom, actionBottomParams);

        addPhoneMindPanel(root);

        TextView dashboardEyebrow = styledText("DEVICE CONFIGURATION", 10, COLOR_GOLD, true);
        dashboardEyebrow.setLetterSpacing(0.16f);
        dashboardEyebrow.setPadding(dp(1), 0, 0, dp(5));
        root.addView(dashboardEyebrow, matchWrap());

        TextView dashboardTitle = styledText("Access & permissions", 22, COLOR_TEXT, true);
        dashboardTitle.setPadding(0, 0, 0, dp(3));
        root.addView(dashboardTitle, matchWrap());

        TextView dashboardCopy = styledText("Manage the capabilities that keep Trident connected.",
                12, COLOR_TEXT_MUTED, false);
        dashboardCopy.setPadding(0, 0, 0, dp(8));
        root.addView(dashboardCopy, matchWrap());

        list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        root.addView(list, matchWrap());
        rebuildPermissions();

        View footerRule = new View(this);
        footerRule.setBackgroundColor(Color.rgb(48, 41, 29));
        LinearLayout.LayoutParams footerRuleParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(1));
        footerRuleParams.topMargin = dp(10);
        root.addView(footerRule, footerRuleParams);
        TextView footer = styledText("SPECIAL ACCESS IS MANAGED BY ANDROID SETTINGS.  DEVICE ADMINISTRATOR IS OPTIONAL AND REQUESTS SCREEN-LOCK ONLY.",
                10, COLOR_TEXT_MUTED, false);
        footer.setLetterSpacing(0.025f);
        footer.setLineSpacing(dp(3), 1.0f);
        footer.setPadding(0, dp(13), 0, dp(26));
        root.addView(footer, matchWrap());

        scroll.addView(root);
        setContentView(scroll);
        scroll.requestApplyInsets();
    }

    private void addPhoneMindPanel(LinearLayout root) {
        TextView eyebrow = styledText("LOCAL NEURAL INTELLIGENCE", 10, COLOR_GOLD, true);
        eyebrow.setLetterSpacing(0.16f);
        eyebrow.setPadding(dp(1), 0, 0, dp(7));
        root.addView(eyebrow, matchWrap());

        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(16), dp(15), dp(16), dp(15));
        panel.setBackground(roundedSurface(COLOR_SURFACE, COLOR_BORDER, 18));
        LinearLayout.LayoutParams panelParams = matchWrap();
        panelParams.bottomMargin = dp(18);
        root.addView(panel, panelParams);

        LinearLayout header = horizontalRow();
        TextView title = styledText("PhoneMind", 20, COLOR_GOLD_BRIGHT, true);
        header.addView(title, new LinearLayout.LayoutParams(0,
                LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        header.addView(pill("ON-DEVICE", Color.rgb(126, 207, 156),
                Color.rgb(17, 36, 27), Color.rgb(39, 75, 53)));
        panel.addView(header, matchWrap());

        TextView description = styledText(
                "A small neural action policy running inside Trident. It learns from confirmed phone-control tasks; no downloaded model and no cloud inference.",
                12, COLOR_TEXT_SECONDARY, false);
        description.setGravity(Gravity.TOP | Gravity.START);
        description.setLineSpacing(dp(2), 1.0f);
        description.setPadding(0, dp(7), 0, dp(9));
        panel.addView(description, matchWrap());

        phoneMindStatus = styledText("Initialising local model…", 11, COLOR_GOLD_BRIGHT, true);
        phoneMindStatus.setGravity(Gravity.TOP | Gravity.START);
        phoneMindStatus.setLineSpacing(dp(4), 1.0f);
        phoneMindStatus.setPadding(0, 0, 0, dp(11));
        panel.addView(phoneMindStatus, matchWrap());

        LinearLayout actions = horizontalRow();
        phoneMindTrainButton = actionButton("Train now", true);
        phoneMindTrainButton.setOnClickListener(v -> runPhoneMindTraining());
        actions.addView(phoneMindTrainButton, weightedActionParams());

        phoneMindAutoButton = actionButton("Pause auto-train", false);
        phoneMindAutoButton.setOnClickListener(v -> togglePhoneMindAutoTraining());
        LinearLayout.LayoutParams autoParams = weightedActionParams();
        autoParams.leftMargin = dp(8);
        actions.addView(phoneMindAutoButton, autoParams);
        panel.addView(actions, matchWrap());
    }

    private void refreshPhoneMindPanel() {
        if (phoneMindStatus == null || activityDestroyed
                || !phoneMindStatusInFlight.compareAndSet(false, true)) return;
        try {
            phoneMindStatusExecutor.execute(() -> {
                JSONObject data = null;
                String errorText = null;
                try {
                    data = PhoneMind.get(getApplicationContext()).status();
                } catch (Exception error) {
                    errorText = "PhoneMind unavailable: " + error.getClass().getSimpleName();
                }
                final JSONObject result = data;
                final String failure = errorText;
                runOnUiThread(() -> {
                    phoneMindStatusInFlight.set(false);
                    if (activityDestroyed || phoneMindStatus == null) return;
                    if (result == null) {
                        phoneMindStatus.setText(failure == null ? "PhoneMind unavailable" : failure);
                        return;
                    }
                    boolean trained = result.optBoolean("trained");
                    boolean training = result.optBoolean("trainingInProgress");
                    String state = training ? "TRAINING IN PROGRESS"
                            : trained ? "TRAINED  ·  v" + result.optInt("modelVersion")
                            : "LEARNING FROM ZERO";
                    phoneMindStatus.setText(state
                            + "\nParameters: " + result.optInt("parameterCount")
                            + "  ·  Checkpoint: " + result.optLong("modelBytes") + " bytes"
                            + "\nQueued tasks: " + result.optInt("pendingTasks")
                            + "  ·  Verified examples: " + result.optInt("pendingTransitions")
                            + "\nLearned examples: " + result.optInt("trainedExamples")
                            + "  ·  " + result.optString("lastTrainingStatus"));
                    if (phoneMindTrainButton != null) {
                        phoneMindTrainButton.setEnabled(!training);
                        phoneMindTrainButton.setText(training ? "Training…" : "Train now");
                    }
                    if (phoneMindAutoButton != null) {
                        phoneMindAutoButton.setText(result.optBoolean("autoTrainingEnabled")
                                ? "Pause auto-train" : "Enable auto-train");
                    }
                });
            });
        } catch (RejectedExecutionException shuttingDown) {
            phoneMindStatusInFlight.set(false);
        }
    }

    private void runPhoneMindTraining() {
        if (phoneMindTrainButton != null) {
            phoneMindTrainButton.setEnabled(false);
            phoneMindTrainButton.setText("Training…");
        }
        new Thread(() -> {
            String result;
            try {
                JSONObject trained = PhoneMind.get(getApplicationContext()).train();
                result = trained.optBoolean("trained")
                        ? "Checkpoint v" + trained.optInt("modelVersion") + " promoted"
                        : trained.optString("reason", "No checkpoint promoted");
            } catch (Exception error) {
                result = "Training error: " + error.getClass().getSimpleName();
            }
            final String message = result;
            runOnUiThread(() -> {
                if (activityDestroyed) return;
                if (phoneMindTrainButton != null) {
                    phoneMindTrainButton.setEnabled(true);
                    phoneMindTrainButton.setText("Train now");
                }
                refreshPhoneMindPanel();
                android.widget.Toast.makeText(MainActivity.this, message,
                        android.widget.Toast.LENGTH_LONG).show();
            });
        }, "phonemind-manual-train").start();
    }

    private void togglePhoneMindAutoTraining() {
        if (phoneMindAutoButton != null) phoneMindAutoButton.setEnabled(false);
        try {
            phoneMindStatusExecutor.execute(() -> {
                String failure = null;
                try {
                    PhoneMind mind = PhoneMind.get(getApplicationContext());
                    mind.setAutoTrainingEnabled(!mind.isAutoTrainingEnabled());
                } catch (Exception error) {
                    failure = "Could not change training setting";
                }
                final String message = failure;
                runOnUiThread(() -> {
                    if (activityDestroyed) return;
                    if (phoneMindAutoButton != null) phoneMindAutoButton.setEnabled(true);
                    if (message != null) {
                        android.widget.Toast.makeText(MainActivity.this, message,
                                android.widget.Toast.LENGTH_SHORT).show();
                    }
                    refreshPhoneMindPanel();
                });
            });
        } catch (RejectedExecutionException shuttingDown) {
            if (phoneMindAutoButton != null) phoneMindAutoButton.setEnabled(true);
        }
    }

    private LinearLayout horizontalRow() {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        return row;
    }

    private LinearLayout.LayoutParams weightedActionParams() {
        return new LinearLayout.LayoutParams(0, dp(49), 1);
    }

    private TextView styledText(String value, float size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        view.setTypeface(Typeface.create("sans-serif", bold ? Typeface.BOLD : Typeface.NORMAL));
        view.setGravity(Gravity.CENTER_VERTICAL);
        return view;
    }

    private TextView pill(String label, int foreground, int background, int stroke) {
        TextView view = styledText(label, 9, foreground, true);
        view.setLetterSpacing(0.06f);
        view.setPadding(dp(10), dp(6), dp(10), dp(6));
        view.setBackground(roundedSurface(background, stroke, 30));
        return view;
    }

    private GradientDrawable heroBackground() {
        GradientDrawable drawable = new GradientDrawable(GradientDrawable.Orientation.TL_BR,
                new int[]{Color.rgb(37, 29, 17), Color.rgb(19, 16, 12), Color.rgb(13, 13, 13)});
        drawable.setCornerRadius(dp(22));
        drawable.setStroke(dp(1), Color.rgb(91, 69, 35));
        return drawable;
    }

    private Button actionButton(String label, boolean primary) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setTransformationMethod(null);
        button.setTextSize(12);
        button.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        button.setMinHeight(0);
        button.setMinimumHeight(dp(49));
        button.setPadding(dp(7), 0, dp(7), 0);
        if (primary) {
            GradientDrawable fill = new GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,
                    new int[]{Color.rgb(226, 194, 125), Color.rgb(175, 127, 55)});
            fill.setCornerRadius(dp(13));
            button.setTextColor(Color.rgb(28, 21, 12));
            button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33FFFFFF), fill, null));
        } else {
            button.setTextColor(COLOR_GOLD_BRIGHT);
            button.setBackground(new RippleDrawable(
                    ColorStateList.valueOf(Color.argb(38, 220, 184, 117)),
                    roundedSurface(Color.rgb(24, 21, 17), Color.rgb(89, 69, 39), 13), null));
        }
        return button;
    }

    private void rebuildPermissions() {
        if (list == null) return;
        list.removeAllViews();
        addSectionLabel("CONNECTION & CONTROL");
        addPermission("Wireless debugging auto-enable",
                "Uses the existing WRITE_SECURE_SETTINGS grant to turn Wireless debugging on and rediscover its dynamic TLS port.",
                hasSecureSettings() ? "AVAILABLE" : "NEEDS ADB GRANT",
                this::startLinkService);
        addPermission("Accessibility service",
                "Reads the current UI hierarchy and performs element actions and gestures after you enable it.",
                PermissionStatus.accessibility(this) ? "GRANTED" : "NOT ENABLED",
                () -> openSettings(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        addPermission("Notification listener",
                "Optional listener service. Current implementation records only listener health and event counts, not notification contents.",
                PermissionStatus.notifications(this) ? "GRANTED" : "NOT ENABLED",
                () -> openSettings(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)));
        addPermission("Device administrator",
                "Optional screen-lock administrator only. Android asks you to approve this policy; Trident does not request password reset or device wipe privileges.",
                PermissionStatus.deviceAdmin(this) ? "ACTIVE" : "NOT ACTIVE",
                this::requestDeviceAdmin);
        addSectionLabel("SYSTEM ACCESS");
        addPermission("Display over other apps",
                "Allows a future compact control overlay.",
                PermissionStatus.overlay(this) ? "GRANTED" : "NOT GRANTED",
                () -> openPackageSetting(Settings.ACTION_MANAGE_OVERLAY_PERMISSION));
        addPermission("All files access",
                "Optional broad storage access. Screenshot capture remains RAM-only and does not require this access.",
                PermissionStatus.allFiles(this) ? "GRANTED" : "NOT GRANTED",
                () -> openPackageSetting(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION));
        addPermission("Modify system settings",
                "Special access for supported system settings changes.",
                PermissionStatus.writeSettings(this) ? "GRANTED" : "NOT GRANTED",
                () -> openPackageSetting(Settings.ACTION_MANAGE_WRITE_SETTINGS));
        addPermission("Install unknown apps",
                "Allows this app to request installation of a locally supplied APK; Android still displays its installer confirmation.",
                PermissionStatus.installPackages(this) ? "GRANTED" : "NOT GRANTED",
                () -> openPackageSetting(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES));
        addPermission("Usage access",
                "Allows app-usage state and foreground-application context.",
                PermissionStatus.usageAccess(this) ? "GRANTED" : "NOT GRANTED",
                () -> openSettings(new Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)));
        addPermission("Alarms & reminders",
                "Optional exact-alarm access for scheduled background maintenance.",
                PermissionStatus.exactAlarms(this) ? "GRANTED / NOT REQUIRED" : "NOT GRANTED",
                () -> openPackageSetting(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM));
        addPermission("Battery optimization",
                "Requests exemption so the long-running ADB link service is less likely to be stopped by Doze.",
                PermissionStatus.batteryExempt(this) ? "UNRESTRICTED" : "OPTIMIZED",
                this::requestBatteryExemption);
        addPermission("Unrestricted background data",
                "Opens Android's per-app background-data exception page.",
                backgroundDataText(),
                () -> openPackageSetting("android.settings.IGNORE_BACKGROUND_DATA_RESTRICTIONS_SETTINGS"));
        addPermission("Media management",
                "Optional MANAGE_MEDIA special access. Not needed for transient screenshot capture.",
                PermissionStatus.mediaManagement(this) ? "GRANTED / NOT REQUIRED" : "NOT GRANTED",
                () -> openPackageSetting(Settings.ACTION_REQUEST_MANAGE_MEDIA));
        addSectionLabel("NETWORK & HARDWARE");
        addPermission("Wi-Fi controls",
                "Android 10+ restricts direct third-party Wi-Fi toggling. Use system settings; Trident can manage the Wireless debugging toggle with its existing secure-settings grant.",
                PermissionStatus.wifiEnabled(this) ? "WI-FI ON" : "WI-FI OFF",
                () -> openSettings(new Intent(Settings.ACTION_WIFI_SETTINGS)));
        addPermission("Picture-in-picture",
                "PiP is an activity capability, not a special permission. The main dashboard supports compact status mode.",
                PermissionStatus.pipSupported(this) ? "SUPPORTED" : "NOT SUPPORTED BY SYSTEM",
                this::enterCompactMode);
        addPermission("Bluetooth access",
                "Optional Bluetooth discovery and connection permissions for future phone/peripheral control.",
                PermissionStatus.bluetoothHardware(this)
                        ? (PermissionStatus.bluetoothPermissions(this) ? "GRANTED" : "PERMISSION REQUIRED")
                        : "NO BLUETOOTH HARDWARE",
                this::requestBaselineRuntimePermissions);
        addPermission("NFC capability",
                "NFC permission is granted at install time. Hardware availability is checked separately.",
                PermissionStatus.nfcHardware(this)
                        ? (PermissionStatus.hasPermission(this, "android.permission.NFC") ? "PERMISSION GRANTED · HARDWARE AVAILABLE" : "PERMISSION NOT GRANTED")
                        : "NO NFC HARDWARE FOUND",
                () -> openSettings(new Intent(Settings.ACTION_NFC_SETTINGS)));
        addSectionLabel("DEVICE CAPABILITIES");
        addPermission("Registered accounts access",
                "Optional Android account-list access, requested only through the normal runtime permission prompt.",
                PermissionStatus.accountsPermission(this) ? "GRANTED" : "NOT GRANTED",
                this::requestBaselineRuntimePermissions);
        addPermission("Camera / flashlight access",
                "Runtime camera permission required by Android's flashlight API. Availability depends on the phone's camera flash hardware.",
                PermissionStatus.cameraFlashAvailable(this)
                        ? (PermissionStatus.cameraPermission(this) ? "GRANTED" : "PERMISSION REQUIRED")
                        : "NO CAMERA FLASH HARDWARE",
                this::requestBaselineRuntimePermissions);
        addPermission("Biometric hardware",
                "Biometric prompt is user-confirmed per operation; hardware availability is detected.",
                PermissionStatus.biometricAvailable(this) ? "HARDWARE AVAILABLE" : "NO BIOMETRIC FEATURE FOUND",
                () -> openSettings(new Intent(Settings.ACTION_SECURITY_SETTINGS)));
        addPermission("Background startup",
                "Boot and app-update receivers are registered. OEM auto-start settings may still need to be enabled manually.",
                "RECEIVER REGISTERED",
                () -> openSettings(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + getPackageName()))));
        addPermission("Notifications permission",
                "Allows the persistent foreground-service notification to be shown normally.",
                PermissionStatus.hasPermission(this, "android.permission.POST_NOTIFICATIONS") ? "GRANTED" : "NOT GRANTED",
                this::requestBaselineRuntimePermissions);
        addPermission("Nearby Wi-Fi devices",
                "Runtime permission used by modern Android Wi-Fi service discovery.",
                PermissionStatus.hasPermission(this, "android.permission.NEARBY_WIFI_DEVICES") ? "GRANTED" : "NOT GRANTED",
                this::requestBaselineRuntimePermissions);
    }

    @SuppressWarnings("deprecation")
    private void applyLegacyInsets(View view, WindowInsets insets, int basePadding) {
        view.setPadding(basePadding + insets.getSystemWindowInsetLeft(),
                basePadding + insets.getSystemWindowInsetTop(),
                basePadding + insets.getSystemWindowInsetRight(),
                basePadding + insets.getSystemWindowInsetBottom());
    }

    private void addSectionLabel(String text) {
        LinearLayout heading = horizontalRow();
        TextView label = styledText(text, 10, COLOR_GOLD, true);
        label.setLetterSpacing(0.12f);
        heading.addView(label);
        View rule = new View(this);
        rule.setBackgroundColor(Color.rgb(62, 51, 34));
        LinearLayout.LayoutParams ruleParams = new LinearLayout.LayoutParams(0, dp(1), 1);
        ruleParams.leftMargin = dp(11);
        heading.addView(rule, ruleParams);
        LinearLayout.LayoutParams params = matchWrap();
        params.topMargin = dp(12);
        params.bottomMargin = dp(8);
        list.addView(heading, params);
    }

    private GradientDrawable roundedSurface(int fill, int stroke, int radiusDp) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fill);
        drawable.setCornerRadius(dp(radiusDp));
        if (stroke != Color.TRANSPARENT) drawable.setStroke(dp(1), stroke);
        return drawable;
    }

    private void addPermission(String title, String description, String state, Runnable open) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(14), dp(12), dp(12), dp(11));
        card.setBackground(roundedSurface(Color.rgb(17, 16, 14), Color.rgb(48, 41, 30), 16));
        LinearLayout.LayoutParams cardParams = matchWrap();
        cardParams.bottomMargin = dp(8);
        list.addView(card, cardParams);

        LinearLayout titleRow = horizontalRow();
        TextView name = styledText(title, 14, COLOR_GOLD_BRIGHT, true);
        titleRow.addView(name, new LinearLayout.LayoutParams(0,
                LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        int stateColor = permissionStateColor(state);
        boolean available = stateColor == Color.rgb(105, 211, 154);
        titleRow.addView(pill(state, stateColor,
                available ? Color.rgb(17, 37, 27) : Color.rgb(37, 29, 17),
                available ? Color.rgb(40, 76, 54) : Color.rgb(84, 64, 36)));
        card.addView(titleRow, matchWrap());

        TextView detail = styledText(description, 12, COLOR_TEXT_SECONDARY, false);
        detail.setGravity(Gravity.TOP | Gravity.START);
        detail.setLineSpacing(dp(2), 1.0f);
        detail.setPadding(0, dp(7), 0, dp(8));
        card.addView(detail, matchWrap());

        LinearLayout actionRow = horizontalRow();
        TextView hint = styledText("MANAGE ACCESS", 9, COLOR_TEXT_MUTED, true);
        hint.setLetterSpacing(0.11f);
        actionRow.addView(hint, new LinearLayout.LayoutParams(0,
                LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        Button button = actionButton("Open  ›", false);
        button.setTextSize(11);
        button.setMinimumHeight(dp(36));
        button.setMinHeight(0);
        button.setPadding(dp(13), 0, dp(13), 0);
        button.setOnClickListener(v -> open.run());
        actionRow.addView(button, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, dp(36)));
        card.addView(actionRow, matchWrap());
    }

    private int permissionStateColor(String state) {
        String value = state == null ? "" : state.trim().toUpperCase(java.util.Locale.ROOT);
        if (value.equals("GRANTED") || value.startsWith("GRANTED /")
                || value.equals("ACTIVE") || value.equals("AVAILABLE")
                || value.endsWith(" ON") || value.equals("SUPPORTED")
                || value.equals("UNRESTRICTED") || value.equals("RECEIVER REGISTERED")
                || value.equals("NOT RESTRICTED") || value.equals("WHITELISTED")
                || value.equals("HARDWARE AVAILABLE")
                || value.equals("PERMISSION GRANTED · HARDWARE AVAILABLE")) {
            return Color.rgb(105, 211, 154);
        }
        if (value.startsWith("NOT ") || value.startsWith("PERMISSION REQUIRED")
                || value.startsWith("NEEDS ") || value.equals("RESTRICTED")
                || value.equals("OPTIMIZED") || value.equals("UNKNOWN")) {
            return COLOR_GOLD;
        }
        if (value.startsWith("NO ")) return COLOR_TEXT_MUTED;
        return COLOR_TEXT_SECONDARY;
    }

    private String installedVersionName() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception ignored) {
            return "VERSION";
        }
    }

    private String buildStatusText() {
        boolean debug = false;
        try { debug = Settings.Global.getInt(getContentResolver(), "adb_wifi_enabled", 0) == 1; }
        catch (Exception ignored) {}
        String endpoint = BridgeState.endpointReachable && !BridgeState.adbEndpoint.isEmpty()
                ? BridgeState.adbEndpoint : "Searching for endpoint";
        return (BridgeState.linkServiceRunning && BridgeState.localBridgeListening ? "●  LINK READY" : "○  CONNECTING")
                + "     /     " + (debug ? "WIRELESS ADB ON" : "WIRELESS ADB OFF")
                + "\nADB  " + endpoint
                + "\nTERMUX ADB  " + (BridgeState.adbClientConnected ? "CONNECTED"
                        : (BridgeState.adbClientMessage.isEmpty() ? "NOT CHECKED" : BridgeState.adbClientMessage))
                + "\nACCESSIBILITY " + (PermissionStatus.accessibility(this) ? "ON" : "OFF")
                + "  ·  NOTIFY " + (PermissionStatus.notifications(this) ? "ON" : "OFF")
                + (reconnectNotice.isEmpty() ? "" : "\n" + reconnectNotice);
    }

    private String backgroundDataText() {
        android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        if (cm == null) return "UNKNOWN";
        int state = cm.getRestrictBackgroundStatus();
        if (state == android.net.ConnectivityManager.RESTRICT_BACKGROUND_STATUS_DISABLED) return "NOT RESTRICTED";
        if (state == android.net.ConnectivityManager.RESTRICT_BACKGROUND_STATUS_WHITELISTED) return "WHITELISTED";
        return "RESTRICTED";
    }

    private boolean hasSecureSettings() {
        return checkSelfPermission("android.permission.WRITE_SECURE_SETTINGS") == PackageManager.PERMISSION_GRANTED;
    }

    private void requestBaselineRuntimePermissions() {
        if (Build.VERSION.SDK_INT < 23) return;
        ArrayList<String> needed = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            needed.add("android.permission.POST_NOTIFICATIONS");
        }
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.NEARBY_WIFI_DEVICES") != PackageManager.PERMISSION_GRANTED) {
            needed.add("android.permission.NEARBY_WIFI_DEVICES");
        }
        if (Build.VERSION.SDK_INT >= 31) {
            if (checkSelfPermission("android.permission.BLUETOOTH_CONNECT") != PackageManager.PERMISSION_GRANTED) {
                needed.add("android.permission.BLUETOOTH_CONNECT");
            }
            if (checkSelfPermission("android.permission.BLUETOOTH_SCAN") != PackageManager.PERMISSION_GRANTED) {
                needed.add("android.permission.BLUETOOTH_SCAN");
            }
        }
        if (checkSelfPermission("android.permission.GET_ACCOUNTS") != PackageManager.PERMISSION_GRANTED) {
            needed.add("android.permission.GET_ACCOUNTS");
        }
        if (checkSelfPermission("android.permission.CAMERA") != PackageManager.PERMISSION_GRANTED) {
            needed.add("android.permission.CAMERA");
        }
        if (checkSelfPermission("android.permission.ACCESS_FINE_LOCATION") != PackageManager.PERMISSION_GRANTED) {
            needed.add("android.permission.ACCESS_FINE_LOCATION");
        }
        if (!needed.isEmpty()) requestPermissions(needed.toArray(new String[0]), 701);
    }

    private void requestDeviceAdmin() {
        ComponentName receiver = new ComponentName(this, TridentAdminReceiver.class);
        Intent intent = new Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN);
        intent.putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, receiver);
        intent.putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                "Optional Trident administrator access. Only the force-lock policy is requested.");
        try { startActivity(intent); }
        catch (Exception e) { openSettings(new Intent(Settings.ACTION_SECURITY_SETTINGS)); }
    }

    private void requestBatteryExemption() {
        if (Build.VERSION.SDK_INT >= 23) {
            try {
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                intent.setData(Uri.parse("package:" + getPackageName()));
                startActivity(intent);
                return;
            } catch (Exception ignored) {}
        }
        openSettings(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
    }

    private void openPackageSetting(String action) {
        Intent intent = new Intent(action);
        intent.setData(Uri.parse("package:" + getPackageName()));
        openSettings(intent);
    }

    private void openSettings(Intent intent) {
        try { startActivity(intent); }
        catch (Exception first) {
            try {
                startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) {}
        }
    }

    private void enterCompactMode() {
        if (Build.VERSION.SDK_INT >= 26 && PermissionStatus.pipSupported(this)) {
            try {
                PictureInPictureParams params = new PictureInPictureParams.Builder()
                        .setAspectRatio(new Rational(16, 9)).build();
                enterPictureInPictureMode(params);
            } catch (Exception ignored) {}
        }
    }

    private void startLinkService() {
        try {
            Intent intent = new Intent(this, LinkService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent);
            else startService(intent);
        } catch (Exception e) {
            if (status != null) status.setText("Could not start Trident: " + e.getClass().getSimpleName());
        }
    }

    private void reconnectLink() {
        if (reconnectInFlight || activityDestroyed) return;
        reconnectInFlight = true;
        reconnectStartedAt = android.os.SystemClock.elapsedRealtime();
        reconnectNotice = "RECONNECTING  ·  Finding the endpoint and connecting the Termux ADB client";
        BridgeState.adbClientConnected = false;
        BridgeState.adbClientEndpoint = "";
        BridgeState.adbClientMessage = "Connecting Termux ADB client";
        handler.removeCallbacks(clearReconnectNotice);
        handler.removeCallbacks(reconnectMonitor);
        if (reconnectButton != null) {
            reconnectButton.setEnabled(false);
            reconnectButton.setText("↻   Reconnecting…");
        }
        if (status != null) status.setText(buildStatusText());
        try {
            Intent intent = new Intent(this, LinkService.class);
            // Keep Wireless debugging enabled and ask LinkService to reconnect the
            // actual Termux ADB client once the paired TLS endpoint is verified.
            intent.putExtra("fast_reconnect", true);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent);
            else startService(intent);
            handler.postDelayed(reconnectMonitor, 500L);
        } catch (Exception e) {
            finishReconnect(false, "Reconnect could not start: " + e.getClass().getSimpleName());
        }
    }

    private void finishReconnect(boolean success, String message) {
        reconnectInFlight = false;
        reconnectNotice = (success ? "✓  " : "!  ") + message;
        if (reconnectButton != null) {
            reconnectButton.setEnabled(true);
            reconnectButton.setText("↻   Reconnect");
        }
        if (status != null) status.setText(buildStatusText());
        handler.removeCallbacks(clearReconnectNotice);
        handler.postDelayed(clearReconnectNotice, success ? 4500L : 9000L);
    }

    private Button button(String label) {
        return actionButton(label, false);
    }

    private int dp(int value) {
        return (int) (value * getResources().getDisplayMetrics().density + 0.5f);
    }

    private LinearLayout.LayoutParams matchWrap() {
        return new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
    }

    @Override protected void onResume() {
        super.onResume();
        rebuildPermissions();
        handler.removeCallbacks(refresh);
        handler.post(refresh);
    }

    @Override protected void onDestroy() {
        activityDestroyed = true;
        handler.removeCallbacksAndMessages(null);
        reconnectInFlight = false;
        phoneMindStatusExecutor.shutdownNow();
        super.onDestroy();
    }

    @Override protected void onPause() {
        handler.removeCallbacks(refresh);
        super.onPause();
    }

}

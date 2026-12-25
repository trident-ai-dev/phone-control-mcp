package dev.trident.adbsmart;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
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
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.ArrayList;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

public final class MainActivity extends Activity {
    private static final String GOAL_PREFS = "trident_goal_state";
    private static final String GOAL_ACTIVE_ID = "active_goal_id";
    private static final String GOAL_LAST_RESULT = "last_goal_result";
    private static final String GOAL_REASONING_EFFORT = "reasoning_effort";
    private static final String GOAL_CONTENT_MODE = "content_mode";
    private static final String VISION_SETUP_PROMPTED = "vision_setup_prompted";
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
    private Button reconnectButton;
    private LinearLayout list;
    private EditText goalInput;
    private TextView goalStatus;
    private Button goalRunButton;
    private Button goalStopButton;
    private Button goalReasoningButton;
    private Button goalContentModeButton;
    private TextView goalModeHint;
    private TextView visionStatus;
    private String goalReasoningEffort = "max";
    private String goalContentMode = "auto";
    private final ExecutorService goalExecutor = Executors.newSingleThreadExecutor();
    private volatile String activeGoalId = "";
    private SharedPreferences goalPreferences;
    private volatile boolean goalRequestBusy = false;
    private volatile boolean goalPollInFlight = false;
    private final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
    private volatile boolean activityDestroyed = false;
    private boolean reconnectInFlight = false;
    private boolean cachedAccessibilityEnabled = false;
    private boolean initialResumePending = true;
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
            if (elapsed >= 30000L) {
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
            handler.postDelayed(this, 6000);
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        goalPreferences = getSharedPreferences(GOAL_PREFS, MODE_PRIVATE);
        activeGoalId = goalPreferences.getString(GOAL_ACTIVE_ID, "");
        String savedEffort = goalPreferences.getString(GOAL_REASONING_EFFORT, "max");
        if (effortIndex(savedEffort) >= 0) goalReasoningEffort = savedEffort;
        String savedContentMode = goalPreferences.getString(GOAL_CONTENT_MODE, "auto");
        if (contentModeIndex(savedContentMode) >= 0) goalContentMode = savedContentMode;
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

        // One goal entry point for the autonomous PCM agent. Trident only submits
        // the goal and displays progress; all model reasoning and phone execution
        // remain inside the Termux PCM process.
        LinearLayout goalCard = new LinearLayout(this);
        goalCard.setOrientation(LinearLayout.VERTICAL);
        goalCard.setPadding(dp(15), dp(14), dp(15), dp(14));
        goalCard.setBackground(roundedSurface(COLOR_SURFACE, COLOR_BORDER, 17));
        LinearLayout.LayoutParams goalCardParams = matchWrap();
        goalCardParams.bottomMargin = dp(22);
        root.addView(goalCard, goalCardParams);

        TextView goalEyebrow = styledText("AUTONOMOUS GOAL", 10, COLOR_GOLD, true);
        goalEyebrow.setLetterSpacing(0.15f);
        goalCard.addView(goalEyebrow, matchWrap());

        TextView goalCopy = styledText("Describe what you want your phone to do. PCM handles the task and reports the result.", 11,
                COLOR_TEXT_SECONDARY, false);
        goalCopy.setPadding(0, dp(5), 0, dp(10));
        goalCard.addView(goalCopy, matchWrap());

        goalInput = new EditText(this);
        goalInput.setTextColor(COLOR_TEXT);
        goalInput.setHintTextColor(COLOR_TEXT_MUTED);
        goalInput.setHint("Example: Open Chrome and find the official AKTU website");
        goalInput.setTextSize(13);
        goalInput.setGravity(Gravity.TOP | Gravity.START);
        goalInput.setMinLines(2);
        goalInput.setMaxLines(4);
        goalInput.setPadding(dp(12), dp(11), dp(12), dp(11));
        goalInput.setInputType(android.text.InputType.TYPE_CLASS_TEXT
                | android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | android.text.InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        goalInput.setBackground(roundedSurface(COLOR_SURFACE_ALT, COLOR_BORDER, 12));
        goalCard.addView(goalInput, matchWrap());

        LinearLayout goalModeRow = horizontalRow();
        goalReasoningButton = actionButton("THINKING · " + goalReasoningEffort.toUpperCase(java.util.Locale.ROOT), false);
        goalReasoningButton.setTextSize(10);
        goalReasoningButton.setOnClickListener(v -> showReasoningEffortDialog());
        goalModeRow.addView(goalReasoningButton, weightedActionParams());
        goalContentModeButton = actionButton("OUTPUT · " + goalContentMode.toUpperCase(java.util.Locale.ROOT), false);
        goalContentModeButton.setTextSize(10);
        goalContentModeButton.setOnClickListener(v -> showContentModeDialog());
        LinearLayout.LayoutParams contentModeParams = weightedActionParams();
        contentModeParams.leftMargin = dp(8);
        goalModeRow.addView(goalContentModeButton, contentModeParams);
        LinearLayout.LayoutParams goalModeParams = matchWrap();
        goalModeParams.topMargin = dp(8);
        goalCard.addView(goalModeRow, goalModeParams);

        goalModeHint = styledText("", 10, COLOR_TEXT_MUTED, false);
        goalModeHint.setPadding(dp(2), dp(6), dp(2), 0);
        goalModeHint.setLineSpacing(dp(2), 1.0f);
        goalCard.addView(goalModeHint, matchWrap());
        updateGoalModeUi();

        LinearLayout goalButtons = horizontalRow();
        goalRunButton = actionButton("▶   Run goal", true);
        goalRunButton.setOnClickListener(v -> submitGoal());
        goalButtons.addView(goalRunButton, weightedActionParams());
        goalStopButton = actionButton("■   Stop", false);
        goalStopButton.setEnabled(false);
        LinearLayout.LayoutParams goalStopParams = weightedActionParams();
        goalStopParams.leftMargin = dp(8);
        goalButtons.addView(goalStopButton, goalStopParams);
        goalStopButton.setOnClickListener(v -> cancelGoal());
        LinearLayout.LayoutParams goalButtonsParams = matchWrap();
        goalButtonsParams.topMargin = dp(9);
        goalCard.addView(goalButtons, goalButtonsParams);

        goalStatus = styledText("READY  ·  Waiting for a goal", 10, COLOR_TEXT_MUTED, true);
        goalStatus.setLineSpacing(dp(3), 1.0f);
        goalStatus.setPadding(dp(2), dp(9), dp(2), 0);
        String previousGoalResult = goalPreferences == null ? "" : goalPreferences.getString(GOAL_LAST_RESULT, "");
        if (!previousGoalResult.isEmpty()) goalStatus.setText(previousGoalResult);
        goalCard.addView(goalStatus, matchWrap());

        LinearLayout visionCard = new LinearLayout(this);
        visionCard.setOrientation(LinearLayout.VERTICAL);
        visionCard.setPadding(dp(15), dp(14), dp(15), dp(14));
        visionCard.setBackground(roundedSurface(COLOR_SURFACE, COLOR_BORDER, 17));
        LinearLayout.LayoutParams visionCardParams = matchWrap();
        visionCardParams.bottomMargin = dp(22);
        root.addView(visionCard, visionCardParams);
        TextView visionHeading = styledText("VISION MODEL", 10, COLOR_GOLD, true);
        visionHeading.setLetterSpacing(0.15f);
        visionCard.addView(visionHeading, matchWrap());
        TextView visionCopy = styledText("Choose ChatGPT/Codex sign-in or an API key, then fetch and select a vision model.", 11,
                COLOR_TEXT_SECONDARY, false);
        visionCopy.setPadding(0, dp(5), 0, dp(8));
        visionCard.addView(visionCopy, matchWrap());
        visionStatus = styledText("CHECKING  ·  PCM VISION PROVIDER", 10, COLOR_TEXT_MUTED, true);
        visionStatus.setPadding(dp(2), 0, 0, dp(8));
        visionCard.addView(visionStatus, matchWrap());
        Button visionSetup = actionButton("Configure vision model", false);
        visionSetup.setOnClickListener(v -> showVisionSetupChoice());
        visionCard.addView(visionSetup, matchWrap());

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
        refreshVisionStatus();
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
        cachedAccessibilityEnabled = PermissionStatus.accessibility(this);
        list.removeAllViews();
        addSectionLabel("CONNECTION & CONTROL");
        addPermission("Accessibility service",
                "Primary control path. Reads the visible interface and performs only the UI actions requested by the controller.",
                cachedAccessibilityEnabled ? "ENABLED" : "NOT ENABLED",
                () -> openSettings(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        boolean wirelessEnabled = false;
        try { wirelessEnabled = Settings.Global.getInt(getContentResolver(), "adb_wifi_enabled", 0) == 1; }
        catch (Exception ignored) { }
        addPermission("Wireless debugging",
                "Android's paired Wireless debugging transport. The current state is read from Android.",
                wirelessEnabled ? "ON" : "OFF",
                () -> openSettings(new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)));
        addPermission("Secure settings access",
                "Required only when Trident must switch Wireless debugging on or off. Android does not grant this through a normal app permission prompt.",
                hasSecureSettings() ? "GRANTED" : "ADB GRANT REQUIRED",
                () -> openSettings(new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)));
        addPermission("Trident local bridge",
                "Loopback-only service used by Phone Control MCP.",
                BridgeState.localBridgeListening ? "RUNNING" : "STARTING / STOPPED",
                this::startLinkService);
        addPermission("Termux reconnect listener",
                "Local listener that runs the paired ADB reconnect helper.",
                BridgeState.termuxListenerReachable ? "RUNNING" : "NOT RUNNING",
                () -> android.widget.Toast.makeText(this,
                        BridgeState.termuxListenerReachable ? "Termux listener is responding" : "Open Termux once, then tap Reconnect",
                        android.widget.Toast.LENGTH_LONG).show());
        addSectionLabel("FILES & NOTIFICATIONS");
        addPermission("All files access",
                "Allows Trident to read and open files in shared device storage. Android manages this special access separately.",
                Build.VERSION.SDK_INT < 30 ? "ANDROID 11+ REQUIRED"
                        : (PermissionStatus.allFilesAccess(this) ? "GRANTED" : "NOT GRANTED"),
                this::openAllFilesAccessSettings);
        addPermission("Notification listener",
                "Lets Trident read currently active notifications and expose them to Phone Control MCP.",
                PermissionStatus.notificationListenerEnabled(this) ? "GRANTED" : "NOT GRANTED",
                this::openNotificationListenerSettings);

        addSectionLabel("OPTIONAL RELIABILITY ACCESS");
        addPermission("Foreground notifications",
                "Allows Android to show the persistent link-service notification.",
                PermissionStatus.hasPermission(this, "android.permission.POST_NOTIFICATIONS")
                        ? "GRANTED" : "NOT GRANTED",
                this::requestBaselineRuntimePermissions);
        addPermission("Battery optimization",
                "Allowing background activity helps Android keep the link service alive; OEM battery controls may still apply.",
                PermissionStatus.batteryExempt(this) ? "UNRESTRICTED" : "OPTIMIZED",
                this::requestBatteryExemption);
        if (Build.VERSION.SDK_INT >= 33) {
            addPermission("Nearby Wi-Fi devices",
                    "Used by Android's local Wireless debugging service discovery.",
                    PermissionStatus.hasPermission(this, "android.permission.NEARBY_WIFI_DEVICES")
                            ? "GRANTED" : "NOT GRANTED",
                    this::requestBaselineRuntimePermissions);
        } else {
            addPermission("Location for Wi-Fi discovery",
                    "Required by some older Android versions for local network service discovery.",
                    PermissionStatus.hasPermission(this, "android.permission.ACCESS_FINE_LOCATION")
                            ? "GRANTED" : "NOT GRANTED",
                    this::requestBaselineRuntimePermissions);
        }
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
                + "\nACCESSIBILITY " + (cachedAccessibilityEnabled ? "ON" : "OFF")
                + "  ·  TERMUX " + (BridgeState.termuxListenerReachable ? "ON" : "OFF")
                + (reconnectNotice.isEmpty() ? "" : "\n" + reconnectNotice);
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
        } else if (Build.VERSION.SDK_INT >= 29 && Build.VERSION.SDK_INT < 33
                && checkSelfPermission("android.permission.ACCESS_FINE_LOCATION") != PackageManager.PERMISSION_GRANTED) {
            needed.add("android.permission.ACCESS_FINE_LOCATION");
        }
        if (!needed.isEmpty()) requestPermissions(needed.toArray(new String[0]), 701);
    }

    private void openAllFilesAccessSettings() {
        if (Build.VERSION.SDK_INT >= 30) {
            Intent appAccess = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION);
            appAccess.setData(Uri.parse("package:" + getPackageName()));
            try { startActivity(appAccess); return; }
            catch (Exception ignored) { }
            openSettings(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
        } else {
            openSettings(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName())));
        }
    }

    private void openNotificationListenerSettings() {
        Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
        intent.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
        openSettings(intent);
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

    private void refreshVisionStatus() {
        if (activityDestroyed || visionStatus == null) return;
        goalExecutor.execute(() -> {
            try {
                JSONObject response = goalApiRequest("GET", "/v1/vision/status", null);
                JSONObject config = response.optJSONObject("config");
                JSONObject session = response.optJSONObject("session");
                boolean connected = "api".equals(config == null ? "" : config.optString("mode"))
                        ? response.optBoolean("configured", false)
                        : session != null && session.optBoolean("connected", false);
                String provider = config == null ? "Vision provider" : config.optString("provider", "Vision provider");
                String model = config == null ? "" : config.optString("model", "");
                boolean liveMode = config != null && config.optBoolean("liveMode", false);
                String message = connected
                        ? "READY  ·  " + provider + (model.isEmpty() ? "" : "  ·  " + model)
                                + (liveMode ? "  ·  LIVE" : "")
                        : "SETUP REQUIRED  ·  CHOOSE A VISION PROVIDER";
                handler.post(() -> {
                    if (activityDestroyed || visionStatus == null) return;
                    visionStatus.setText(message);
                    if (!connected && !goalPreferences.getBoolean(VISION_SETUP_PROMPTED, false)) {
                        goalPreferences.edit().putBoolean(VISION_SETUP_PROMPTED, true).apply();
                        showVisionSetupChoice();
                    }
                });
            } catch (Exception error) {
                handler.post(() -> {
                    if (!activityDestroyed && visionStatus != null) {
                        visionStatus.setText("PCM VISION SERVICE UNAVAILABLE  ·  " + shortGoalError(error));
                    }
                });
            }
        });
    }

    private void showVisionSetupChoice() {
        if (activityDestroyed) return;
        new android.app.AlertDialog.Builder(this)
                .setTitle("Set up screen understanding")
                .setMessage("Connect a ChatGPT/Codex account, or use an API key and choose a vision model.")
                .setPositiveButton("Sign in with Codex", (dialog, which) -> connectVisionCodex())
                .setNeutralButton("Use API key", (dialog, which) -> showApiProviderChoice())
                .setNegativeButton("Later", null)
                .show();
    }

    private void connectVisionCodex() {
        if (goalRequestBusy || activityDestroyed) return;
        goalRequestBusy = true;
        if (visionStatus != null) visionStatus.setText("CONNECTING  ·  OPENING CODEX SIGN-IN");
        goalExecutor.execute(() -> {
            try {
                JSONObject response = goalApiRequest("POST", "/v1/vision/connect", new JSONObject(), 12000);
                String message = response.optString("instructions", "Complete sign-in in Chrome, then return to Trident.");
                handler.post(() -> {
                    goalRequestBusy = false;
                    if (activityDestroyed) return;
                    if (visionStatus != null) visionStatus.setText("SIGN-IN PENDING  ·  COMPLETE IN CHROME");
                    android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_LONG).show();
                    pollVisionCodexStatus(0);
                });
            } catch (Exception error) {
                handler.post(() -> {
                    goalRequestBusy = false;
                    if (!activityDestroyed && visionStatus != null) {
                        visionStatus.setText("SIGN-IN FAILED  ·  " + shortGoalError(error));
                    }
                });
            }
        });
    }

    private void pollVisionCodexStatus(int attempt) {
        if (activityDestroyed || attempt >= 120) return;
        handler.postDelayed(() -> goalExecutor.execute(() -> {
            try {
                JSONObject response = goalApiRequest("GET", "/v1/vision/status", null);
                JSONObject session = response.optJSONObject("session");
                boolean connected = session != null && session.optBoolean("connected", false);
                if (connected) {
                    handler.post(() -> refreshVisionStatus());
                } else {
                    pollVisionCodexStatus(attempt + 1);
                }
            } catch (Exception ignored) {
                pollVisionCodexStatus(attempt + 1);
            }
        }), 2000L);
    }

    private void showApiProviderChoice() {
        String[] providers = {"Google Gemini  ·  streaming or Live", "OpenAI-compatible provider"};
        new android.app.AlertDialog.Builder(this)
                .setTitle("Choose an API provider")
                .setItems(providers, (dialog, which) -> showApiKeyForm(which == 0 ? "gemini" : "openai-compatible"))
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void showApiKeyForm(String provider) {
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(20), dp(8), dp(20), 0);
        EditText apiKey = new EditText(this);
        apiKey.setHint("API key");
        apiKey.setSingleLine(true);
        apiKey.setInputType(android.text.InputType.TYPE_CLASS_TEXT
                | android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
        form.addView(apiKey, matchWrap());
        EditText baseUrl = null;
        if ("openai-compatible".equals(provider)) {
            baseUrl = new EditText(this);
            baseUrl.setHint("Provider base URL (for example https://api.example.com/v1)");
            baseUrl.setSingleLine(true);
            baseUrl.setInputType(android.text.InputType.TYPE_CLASS_TEXT
                    | android.text.InputType.TYPE_TEXT_VARIATION_URI);
            form.addView(baseUrl, matchWrap());
        }
        final EditText selectedBaseUrl = baseUrl;
        new android.app.AlertDialog.Builder(this)
                .setTitle("Connect " + ("gemini".equals(provider) ? "Google Gemini" : "API provider"))
                .setMessage("Paste the provider API key. Fetch models next, then select the model to use.")
                .setView(form)
                .setPositiveButton("Fetch models", (dialog, which) -> {
                    String key = apiKey.getText().toString().trim();
                    String base = selectedBaseUrl == null ? "" : selectedBaseUrl.getText().toString().trim();
                    fetchVisionModels(provider, key, base);
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void fetchVisionModels(String provider, String apiKey, String baseUrl) {
        if (apiKey.isEmpty()) {
            android.widget.Toast.makeText(this, "Paste an API key first", android.widget.Toast.LENGTH_SHORT).show();
            showApiKeyForm(provider);
            return;
        }
        if (visionStatus != null) visionStatus.setText("FETCHING  ·  PROVIDER VISION MODELS");
        goalExecutor.execute(() -> {
            try {
                JSONObject request = new JSONObject().put("provider", provider).put("apiKey", apiKey);
                if (!baseUrl.isEmpty()) request.put("baseUrl", baseUrl);
                JSONObject response = goalApiRequest("POST", "/v1/vision/models", request, 15000);
                org.json.JSONArray models = response.optJSONArray("models");
                if (models == null || models.length() == 0) throw new IllegalStateException("No models were returned");
                String[] labels = new String[models.length()];
                for (int i = 0; i < models.length(); i++) {
                    JSONObject model = models.getJSONObject(i);
                    labels[i] = model.optString("displayName", model.optString("id"))
                            + (model.optBoolean("supportsLive", false) ? "  ·  Live supported" : "");
                }
                handler.post(() -> new android.app.AlertDialog.Builder(this)
                        .setTitle("Select a vision model")
                        .setItems(labels, (dialog, which) -> {
                            JSONObject selected = models.optJSONObject(which);
                            String model = selected.optString("id");
                            if ("gemini".equals(provider) && selected.optBoolean("supportsLive", false)) {
                                new android.app.AlertDialog.Builder(this)
                                        .setTitle("Choose Gemini connection mode")
                                        .setItems(new String[]{"Fast streaming", "Gemini Live realtime"},
                                                (modeDialog, mode) -> saveVisionApiConfig(provider, apiKey, baseUrl,
                                                        model, mode == 1))
                                        .setNegativeButton("Cancel", null)
                                        .show();
                            } else {
                                saveVisionApiConfig(provider, apiKey, baseUrl, model, false);
                            }
                        })
                        .setNegativeButton("Cancel", null)
                        .show());
            } catch (Exception error) {
                handler.post(() -> {
                    if (visionStatus != null) visionStatus.setText("MODEL FETCH FAILED  ·  " + shortGoalError(error));
                    new android.app.AlertDialog.Builder(this).setTitle("Could not fetch models")
                            .setMessage(shortGoalError(error)).setPositiveButton("Try again", (dialog, which) ->
                                    showApiKeyForm(provider)).setNegativeButton("Cancel", null).show();
                });
            }
        });
    }

    private void saveVisionApiConfig(String provider, String apiKey, String baseUrl, String model, boolean liveMode) {
        goalExecutor.execute(() -> {
            try {
                JSONObject config = new JSONObject().put("mode", "api").put("provider", provider)
                        .put("apiKey", apiKey).put("model", model).put("liveMode", liveMode);
                if (!baseUrl.isEmpty()) config.put("baseUrl", baseUrl);
                goalApiRequest("POST", "/v1/vision/config", config, 12000);
                handler.post(() -> {
                    if (!activityDestroyed) {
                        refreshVisionStatus();
                        android.widget.Toast.makeText(this,
                                liveMode ? "Gemini Live connected" : "Vision provider connected",
                                android.widget.Toast.LENGTH_SHORT).show();
                    }
                });
            } catch (Exception error) {
                handler.post(() -> {
                    if (!activityDestroyed && visionStatus != null) {
                        visionStatus.setText("PROVIDER SAVE FAILED  ·  " + shortGoalError(error));
                    }
                });
            }
        });
    }


    private void submitGoal() {
        if (goalRequestBusy || !activeGoalId.isEmpty() || activityDestroyed) return;
        final String goal = goalInput == null ? "" : goalInput.getText().toString().trim();
        if (goal.isEmpty()) {
            android.widget.Toast.makeText(this, "Enter a phone goal first", android.widget.Toast.LENGTH_SHORT).show();
            return;
        }
        goalRequestBusy = true;
        setGoalUi(true, "STARTING  ·  CONNECTING TO PHONE CONTROL MCP");
        goalExecutor.execute(() -> {
            try {
                JSONObject body = new JSONObject()
                        .put("goal", goal)
                        .put("maxSteps", 0)
                        .put("maxDurationMs", 0)
                        .put("reasoningEffort", goalReasoningEffort)
                        .put("contentMode", goalContentMode);
                JSONObject response = goalApiRequest("POST", "/v1/goals", body);
                final String taskId = response.optString("taskId", "");
                if (taskId.isEmpty()) throw new IllegalStateException("PCM did not return a task ID");
                activeGoalId = taskId;
                goalPreferences.edit().putString(GOAL_ACTIVE_ID, taskId).commit();
                handler.post(() -> {
                    if (activityDestroyed) return;
                    activeGoalId = taskId;
                    goalRequestBusy = false;
                    setGoalUi(true, "RUNNING  ·  PCM IS EXECUTING YOUR GOAL");
                    handler.postDelayed(this::pollGoalStatus, 700L);
                });
            } catch (Exception error) {
                handler.post(() -> {
                    goalRequestBusy = false;
                    setGoalUi(false, "COULD NOT START  ·  " + shortGoalError(error));
                });
            }
        });
    }


    private void restoreActiveGoal() {
        if (activityDestroyed || goalRequestBusy || !activeGoalId.isEmpty()) return;
        goalRequestBusy = true;
        goalExecutor.execute(() -> {
            try {
                JSONObject response = goalApiRequest("GET", "/v1/goals/active", null);
                JSONObject task = response.optJSONObject("task");
                final String taskId = task == null ? "" : task.optString("taskId", "");
                if (taskId.isEmpty()) {
                    JSONObject recent = goalApiRequest("GET", "/v1/goals/recent?limit=1", null);
                    org.json.JSONArray tasks = recent.optJSONArray("tasks");
                    JSONObject latest = tasks == null ? null : tasks.optJSONObject(0);
                    JSONObject result = latest == null ? null : latest.optJSONObject("result");
                    final String previous = result == null ? "" : result.optString("summary", "");
                    final String state = latest == null ? "" : latest.optString("status", "");
                    final String message = previous.isEmpty() ? "" :
                            (("completed".equals(state) ? "✓  " : "!  ") + previous);
                    if (!message.isEmpty()) goalPreferences.edit().putString(GOAL_LAST_RESULT, message).apply();
                    handler.post(() -> {
                        goalRequestBusy = false;
                        if (activityDestroyed || message.isEmpty()) return;
                        setGoalUi(false, message);
                    });
                    return;
                }
                goalPreferences.edit().putString(GOAL_ACTIVE_ID, taskId).commit();
                handler.post(() -> {
                    goalRequestBusy = false;
                    if (activityDestroyed) return;
                    activeGoalId = taskId;
                    setGoalUi(true, "RECONNECTED  ·  GOAL STILL RUNNING");
                    handler.postDelayed(this::pollGoalStatus, 250L);
                });
            } catch (Exception ignored) {
                handler.post(() -> goalRequestBusy = false);
            }
        });
    }

    private void pollGoalStatus() {
        if (activityDestroyed || activeGoalId.isEmpty() || goalPollInFlight) return;
        final String taskId = activeGoalId;
        goalPollInFlight = true;
        goalExecutor.execute(() -> {
            try {
                JSONObject response = goalApiRequest("GET", "/v1/goals/" + taskId, null);
                final String state = response.optString("status", "running");
                final String phase = response.optString("phase", state).toUpperCase(java.util.Locale.ROOT);
                final JSONObject result = response.optJSONObject("result");
                final boolean terminal = "completed".equals(state) || "blocked".equals(state)
                        || "cancelled".equals(state) || "failed".equals(state);
                final String summary = result == null ? "Task finished." : result.optString("summary", "Task finished.");
                final int actions = result == null ? 0 : result.optInt("actionCount", 0);
                final long elapsed = result == null ? 0L : result.optLong("elapsedMs", 0L);
                final String question = result == null ? "" : result.optString("needsUserInput", "");
                final String finalLine = summary + (question.isEmpty() ? "" : "  ·  " + question)
                        + "  ·  " + actions + " actions  ·  " + (elapsed / 1000L) + "s";
                if (terminal) {
                    String persisted = ("completed".equals(state) ? "✓  " : "!  ") + finalLine;
                    goalPreferences.edit().remove(GOAL_ACTIVE_ID).putString(GOAL_LAST_RESULT, persisted).commit();
                }
                handler.post(() -> {
                    goalPollInFlight = false;
                    if (activityDestroyed || !taskId.equals(activeGoalId)) return;
                    if (terminal) {
                        activeGoalId = "";
                        setGoalUi(false, ("completed".equals(state) ? "✓  " : "!  ") + finalLine);
                    } else {
                        String visiblePhase = "OBSERVING".equals(phase) ? "READING PHONE"
                                : "PLANNING".equals(phase) ? "DECIDING ACTION"
                                : "EXECUTING".equals(phase) ? "EXECUTING ACTIONS"
                                : "VERIFYING".equals(phase) ? "VERIFYING RESULT" : "WORKING";
                        setGoalUi(true, visiblePhase + "  ·  GOAL RUNNING");
                        handler.postDelayed(this::pollGoalStatus, 850L);
                    }
                });
            } catch (Exception error) {
                final boolean sessionMissing = error != null && error.getMessage() != null
                        && error.getMessage().contains("GOAL_NOT_FOUND");
                if (sessionMissing) {
                    goalPreferences.edit().remove(GOAL_ACTIVE_ID).commit();
                }
                handler.post(() -> {
                    goalPollInFlight = false;
                    if (activityDestroyed || !taskId.equals(activeGoalId)) return;
                    if (sessionMissing) {
                        activeGoalId = "";
                        setGoalUi(false, "!  GOAL SESSION ENDED  ·  RESULT IS NO LONGER AVAILABLE");
                    } else {
                        setGoalUi(true, "RECONNECTING TO GOAL SESSION");
                        handler.postDelayed(this::pollGoalStatus, 1500L);
                    }
                });
            }
        });
    }

    private void cancelGoal() {
        if (activeGoalId.isEmpty() || goalRequestBusy) return;
        final String taskId = activeGoalId;
        goalRequestBusy = true;
        setGoalUi(true, "STOPPING  ·  WAITING FOR PCM");
        goalExecutor.execute(() -> {
            try {
                goalApiRequest("POST", "/v1/goals/" + taskId + "/cancel", new JSONObject());
                handler.post(() -> {
                    goalRequestBusy = false;
                    if (!activityDestroyed) {
                        setGoalUi(true, "STOP REQUESTED  ·  CLEANING UP");
                        handler.postDelayed(this::pollGoalStatus, 250L);
                    }
                });
            } catch (Exception error) {
                handler.post(() -> {
                    goalRequestBusy = false;
                    if (!activityDestroyed) setGoalUi(true, "STOP REQUEST FAILED  ·  " + shortGoalError(error));
                });
            }
        });
    }

    private void setGoalUi(boolean running, String message) {
        if (goalStatus != null) goalStatus.setText(message);
        if (goalRunButton != null) {
            goalRunButton.setEnabled(!running);
            goalRunButton.setText(running ? "●   Running…" : "▶   Run goal");
        }
        if (goalStopButton != null) goalStopButton.setEnabled(running && !activeGoalId.isEmpty());
        if (goalInput != null) goalInput.setEnabled(!running);
        if (goalReasoningButton != null) goalReasoningButton.setEnabled(!running);
        if (goalContentModeButton != null) goalContentModeButton.setEnabled(!running);
    }

    private int effortIndex(String value) {
        String[] values = {"none", "low", "medium", "high", "xhigh", "max"};
        for (int i = 0; i < values.length; i++) if (values[i].equals(value)) return i;
        return -1;
    }

    private int contentModeIndex(String value) {
        String[] values = {"auto", "fast", "long"};
        for (int i = 0; i < values.length; i++) if (values[i].equals(value)) return i;
        return -1;
    }

    private void showReasoningEffortDialog() {
        String[] values = {"none", "low", "medium", "high", "xhigh", "max"};
        String[] labels = {
                "None  ·  minimum reasoning",
                "Low  ·  fast everyday automation",
                "Medium  ·  balanced planning",
                "High  ·  complex tasks",
                "XHigh  ·  deep research and long tasks",
                "Max  ·  maximum reasoning"
        };
        new android.app.AlertDialog.Builder(this)
                .setTitle("GPT-6-Luna thinking effort")
                .setSingleChoiceItems(labels, Math.max(0, effortIndex(goalReasoningEffort)), (dialog, which) -> {
                    goalReasoningEffort = values[which];
                    goalPreferences.edit().putString(GOAL_REASONING_EFFORT, goalReasoningEffort).apply();
                    updateGoalModeUi();
                    dialog.dismiss();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void showContentModeDialog() {
        String[] values = {"auto", "fast", "long"};
        String[] labels = {
                "Auto  ·  detect when detailed text is needed",
                "Fast UI  ·  compact action JSON only",
                "Long text  ·  compose a detailed prompt or message"
        };
        new android.app.AlertDialog.Builder(this)
                .setTitle("Output mode")
                .setSingleChoiceItems(labels, Math.max(0, contentModeIndex(goalContentMode)), (dialog, which) -> {
                    goalContentMode = values[which];
                    goalPreferences.edit().putString(GOAL_CONTENT_MODE, goalContentMode).apply();
                    updateGoalModeUi();
                    dialog.dismiss();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void updateGoalModeUi() {
        if (goalReasoningButton != null) {
            String label = goalReasoningEffort.equals("xhigh") ? "XHIGH" : goalReasoningEffort.toUpperCase(java.util.Locale.ROOT);
            goalReasoningButton.setText("THINKING · " + label);
        }
        if (goalContentModeButton != null) {
            String label = goalContentMode.equals("long") ? "LONG TEXT" : goalContentMode.toUpperCase(java.util.Locale.ROOT);
            goalContentModeButton.setText("OUTPUT · " + label);
        }
        if (goalModeHint != null) {
            String hint = goalContentMode.equals("fast")
                    ? "FAST UI sends compact action JSON only. No screen descriptions."
                    : goalContentMode.equals("long")
                    ? "LONG TEXT composes detailed prompts/messages inside the app's text field."
                    : "AUTO keeps screen actions compact and expands only when a detailed prompt or message is needed.";
            goalModeHint.setText(hint);
        }
    }

    private String shortGoalError(Exception error) {
        String message = error == null ? "Unknown error" : error.getMessage();
        if (message == null || message.trim().isEmpty()) message = error.getClass().getSimpleName();
        return message.replaceAll("[\\r\\n]+", " ").trim().substring(0,
                Math.min(120, message.replaceAll("[\\r\\n]+", " ").trim().length()));
    }

    private JSONObject goalApiRequest(String method, String path, JSONObject body) throws Exception {
        return goalApiRequest(method, path, body, 3500);
    }

    private JSONObject goalApiRequest(String method, String path, JSONObject body, int timeoutMs) throws Exception {
        HttpURLConnection connection = null;
        try {
            URL url = new URL("http://127.0.0.1:18767" + path);
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod(method);
            connection.setConnectTimeout(1800);
            connection.setReadTimeout(timeoutMs);
            connection.setRequestProperty("Accept", "application/json");
            String controlToken = ControlTokenStore.read(this);
            if (controlToken.isEmpty()) {
                throw new IllegalStateException("Run trident-companion/scripts/install.sh from Termux to pair this app.");
            }
            connection.setRequestProperty("X-Trident-Token", controlToken);
            connection.setRequestProperty("Cache-Control", "no-store");
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                connection.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(bytes);
                    output.flush();
                }
            }
            int code = connection.getResponseCode();
            InputStream stream = code >= 200 && code < 300
                    ? connection.getInputStream() : connection.getErrorStream();
            StringBuilder text = new StringBuilder();
            if (stream != null) {
                try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = reader.readLine()) != null) text.append(line);
                }
            }
            JSONObject response = new JSONObject(text.toString());
            if (code < 200 || code >= 300 || !response.optBoolean("ok", false)) {
                throw new IllegalStateException(response.optString("message",
                        response.optString("error", "PCM goal service returned HTTP " + code)));
            }
            return response;
        } finally {
            if (connection != null) connection.disconnect();
        }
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
        if (initialResumePending) initialResumePending = false;
        else rebuildPermissions();
        handler.removeCallbacks(refresh);
        handler.post(refresh);
        if (!activeGoalId.isEmpty()) handler.postDelayed(this::pollGoalStatus, 250L);
        else handler.postDelayed(this::restoreActiveGoal, 650L);
    }

    @Override protected void onDestroy() {
        activityDestroyed = true;
        handler.removeCallbacksAndMessages(null);
        reconnectInFlight = false;
        goalExecutor.shutdownNow();
        super.onDestroy();
    }

    @Override protected void onPause() {
        handler.removeCallbacks(refresh);
        super.onPause();
    }

}

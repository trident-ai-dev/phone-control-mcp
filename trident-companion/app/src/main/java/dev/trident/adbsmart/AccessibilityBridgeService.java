package dev.trident.adbsmart;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.graphics.Bitmap;
import android.hardware.HardwareBuffer;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

public final class AccessibilityBridgeService extends AccessibilityService {
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Object accessibilityEventMonitor = new Object();
    private final Object screenshotLock = new Object();
    private long lastScreenshotRequestAtElapsed;
    private final ExecutorService screenshotExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "trident-screenshot-encoder");
        thread.setDaemon(true);
        return thread;
    });
    private volatile JSONObject cachedFastSnapshot;
    private volatile long cachedFastSnapshotEventAt = Long.MIN_VALUE;
    private volatile long cachedFastSnapshotAt;
    private volatile String lastWindowRootDiagnostics = "not-checked";
    private final Runnable refreshFastSnapshot = () -> {
        if (BridgeState.accessibilityService != this) return;
        try { snapshot(true); }
        catch (Exception error) {
            cachedFastSnapshot = null;
            android.util.Log.d("TridentAccessibility", "Fast snapshot cache refresh skipped: " + error.getClass().getSimpleName());
        }
    };
    @Override public void onServiceConnected() {
        super.onServiceConnected();
        BridgeState.accessibilityService = this;
        try {
            android.accessibilityservice.AccessibilityServiceInfo info = getServiceInfo();
            if (info != null) {
                info.flags |= android.accessibilityservice.AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                        | android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
                        | android.accessibilityservice.AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
                setServiceInfo(info);
            }
        } catch (Exception ignored) { }
    }

    @Override public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) return;
        CharSequence pkg = event.getPackageName();
        BridgeState.lastAccessibilityPackage = pkg == null ? "" : pkg.toString();
        BridgeState.lastAccessibilityEventType = event.getEventType();
        BridgeState.lastAccessibilityEventAt = System.currentTimeMillis();
        BridgeState.lastAccessibilityEventSequence++;
        cachedFastSnapshot = null;
        cachedFastSnapshotEventAt = Long.MIN_VALUE;
        synchronized (screenshotLock) {
            screenshotLock.notifyAll();
        }
        synchronized (accessibilityEventMonitor) {
            accessibilityEventMonitor.notifyAll();
        }
        mainHandler.removeCallbacks(refreshFastSnapshot);
        mainHandler.postDelayed(refreshFastSnapshot, 75);
    }

    @Override public void onInterrupt() { }

    @Override public void onDestroy() {
        mainHandler.removeCallbacks(refreshFastSnapshot);
        cachedFastSnapshot = null;
        synchronized (screenshotLock) {
            screenshotLock.notifyAll();
        }
        screenshotExecutor.shutdownNow();
        if (BridgeState.accessibilityService == this) BridgeState.accessibilityService = null;
        super.onDestroy();
    }

    /**
     * Returns the active app's Accessibility root. On some Android 14/XOS system
     * activities (notably PermissionController's Default apps pages),
     * getRootInActiveWindow() can return null even though the active application
     * window is exposed through getWindows().
     */
    private AccessibilityNodeInfo getActiveApplicationRoot() {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root != null) return root;

        List<AccessibilityWindowInfo> windows;
        try { windows = getWindows(); }
        catch (Exception unavailable) {
            lastWindowRootDiagnostics = "getWindows=" + unavailable.getClass().getSimpleName();
            return null;
        }
        AccessibilityNodeInfo bestRoot = null;
        int bestScore = Integer.MIN_VALUE;
        StringBuilder diagnostics = new StringBuilder("windows=").append(windows == null ? -1 : windows.size());
        if (windows == null) { lastWindowRootDiagnostics = diagnostics.toString(); return null; }
        for (AccessibilityWindowInfo window : windows) {
            if (window == null) continue;
            try {
                int type = window.getType();
                boolean active = window.isActive(), focused = window.isFocused();
                if (diagnostics.length() < 1800) diagnostics.append(";w{").append(window.getId())
                        .append(",type=").append(type).append(",a=").append(active).append(",f=").append(focused);
                if (type != AccessibilityWindowInfo.TYPE_APPLICATION) {
                    if (diagnostics.length() < 1800) diagnostics.append(",skip}");
                    continue;
                }
                AccessibilityNodeInfo candidate = window.getRoot();
                if (candidate == null) {
                    if (diagnostics.length() < 1800) diagnostics.append(",root=null}");
                    continue;
                }
                if (diagnostics.length() < 1800) diagnostics.append(",pkg=").append(safe(candidate.getPackageName()))
                        .append(",children=").append(candidate.getChildCount()).append("}");
                int score = (active ? 4 : 0) + (focused ? 2 : 0);
                if (bestRoot == null || score > bestScore) {
                    if (bestRoot != null) bestRoot.recycle();
                    bestRoot = candidate;
                    bestScore = score;
                } else {
                    candidate.recycle();
                }
            } catch (Exception error) {
                if (diagnostics.length() < 1800) diagnostics.append(",err=").append(error.getClass().getSimpleName()).append("}");
            } finally {
                try { window.recycle(); } catch (Exception ignored) { }
            }
        }
        lastWindowRootDiagnostics = diagnostics.toString();
        return bestRoot;
    }

    /**
     * Captures the active display through Android's native Accessibility screenshot
     * API. The image is resized and JPEG-encoded in memory; no screenshot is written
     * to disk and the HardwareBuffer is always closed after copying its pixels.
     */
    public byte[] captureScreenshotJpeg(int maxEdge, int quality) throws Exception {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            throw new IllegalStateException("Accessibility screenshot capture requires Android 11 or newer");
        }
        final int edge = Math.max(256, Math.min(1024, maxEdge));
        final int jpegQuality = Math.max(40, Math.min(92, quality));
        synchronized (screenshotLock) {
            while (true) {
                long now = SystemClock.elapsedRealtime();
                long waitMs = lastScreenshotRequestAtElapsed == 0
                        ? 0 : 350 - (now - lastScreenshotRequestAtElapsed);
                if (waitMs <= 0) {
                    lastScreenshotRequestAtElapsed = now;
                    break;
                }
                screenshotLock.wait(waitMs);
            }
        }
        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicReference<byte[]> image = new AtomicReference<>();
        final AtomicReference<Throwable> failure = new AtomicReference<>();
        takeScreenshot(Display.DEFAULT_DISPLAY, screenshotExecutor, new TakeScreenshotCallback() {
            @Override public void onSuccess(ScreenshotResult screenshot) {
                HardwareBuffer buffer = null;
                Bitmap hardwareBitmap = null;
                Bitmap softwareBitmap = null;
                Bitmap scaledBitmap = null;
                ZeroingByteArrayOutputStream output = null;
                try {
                    buffer = screenshot.getHardwareBuffer();
                    hardwareBitmap = Bitmap.wrapHardwareBuffer(buffer, screenshot.getColorSpace());
                    if (hardwareBitmap == null) {
                        throw new IllegalStateException("Android returned an unreadable screenshot buffer");
                    }
                    softwareBitmap = hardwareBitmap.copy(Bitmap.Config.ARGB_8888, false);
                    if (softwareBitmap == null) {
                        throw new IllegalStateException("Could not copy the Android screenshot into an encodable bitmap");
                    }
                    int sourceWidth = softwareBitmap.getWidth();
                    int sourceHeight = softwareBitmap.getHeight();
                    float scale = Math.min(1.0f, (float) edge / (float) Math.max(sourceWidth, sourceHeight));
                    int targetWidth = Math.max(1, Math.round(sourceWidth * scale));
                    int targetHeight = Math.max(1, Math.round(sourceHeight * scale));
                    scaledBitmap = (targetWidth == sourceWidth && targetHeight == sourceHeight)
                            ? softwareBitmap : Bitmap.createScaledBitmap(softwareBitmap, targetWidth, targetHeight, true);
                    output = new ZeroingByteArrayOutputStream(48 * 1024);
                    if (!scaledBitmap.compress(Bitmap.CompressFormat.JPEG, jpegQuality, output)) {
                        throw new IllegalStateException("Android could not encode the screenshot as JPEG");
                    }
                    image.set(output.toByteArray());
                } catch (Throwable error) {
                    failure.set(error);
                } finally {
                    if (scaledBitmap != null && scaledBitmap != softwareBitmap) scaledBitmap.recycle();
                    if (softwareBitmap != null) softwareBitmap.recycle();
                    if (hardwareBitmap != null) hardwareBitmap.recycle();
                    if (output != null) output.erase();
                    if (buffer != null) try { buffer.close(); } catch (Exception ignored) { }
                    latch.countDown();
                }
            }

            @Override public void onFailure(int errorCode) {
                failure.set(new IllegalStateException("Android Accessibility screenshot failed (code " + errorCode + ")"));
                latch.countDown();
            }
        });
        if (!latch.await(2500, TimeUnit.MILLISECONDS)) {
            throw new java.util.concurrent.TimeoutException("Android Accessibility screenshot exceeded 2.5 seconds");
        }
        Throwable error = failure.get();
        if (error != null) {
            if (error instanceof Exception) throw (Exception) error;
            throw new IllegalStateException("Android screenshot capture failed", error);
        }
        byte[] result = image.get();
        if (result == null || result.length < 4 || result[0] != (byte) 0xff || result[1] != (byte) 0xd8) {
            if (result != null) java.util.Arrays.fill(result, (byte) 0);
            throw new IllegalStateException("Android returned an invalid JPEG screenshot");
        }
        return result;
    }

    private static final class ZeroingByteArrayOutputStream extends ByteArrayOutputStream {
        ZeroingByteArrayOutputStream(int capacity) { super(capacity); }
        void erase() {
            java.util.Arrays.fill(buf, (byte) 0);
            reset();
        }
    }

    /** Force the next fast snapshot to rebuild from the currently active window. */
    public void invalidateFastSnapshotCache() {
        cachedFastSnapshot = null;
        cachedFastSnapshotEventAt = Long.MIN_VALUE;
    }

    public JSONObject snapshot() throws Exception {
        return snapshot(false);
    }

    /**
     * Fast snapshots omit decorative, invisible and non-interactive nodes from the
     * returned JSON. Original Accessibility child-index paths are retained. A
     * short event-invalidated cache avoids repeating the same tree walk when the
     * caller requests the screen immediately after observing an event.
     */
    public JSONObject snapshot(boolean fast) throws Exception {
        long now = System.currentTimeMillis();
        if (fast) {
            JSONObject cached = cachedFastSnapshot;
            if (cached != null
                    && cachedFastSnapshotEventAt == BridgeState.lastAccessibilityEventAt
                    && now - cachedFastSnapshotAt <= 180) {
                return new JSONObject(cached.toString());
            }
        }
        JSONObject result = onMain(() -> buildSnapshot(fast));
        if (fast) {
            cachedFastSnapshot = new JSONObject(result.toString());
            cachedFastSnapshotEventAt = result.optLong("lastEventAt", BridgeState.lastAccessibilityEventAt);
            cachedFastSnapshotAt = result.optLong("capturedAt", System.currentTimeMillis());
        }
        return result;
    }

    private JSONObject buildSnapshot(boolean fast) throws Exception {
        return onMain(() -> {
            AccessibilityNodeInfo root = getActiveApplicationRoot();
            if (root == null) throw new IllegalStateException("No active accessibility window; " + lastWindowRootDiagnostics);
            int windowId = root.getWindowId();
            String rootPackage = safe(root.getPackageName(), 160);
            JSONArray nodes = new JSONArray();
            int[] count = new int[]{0};
            try { appendNode(root, new ArrayList<Integer>(), nodes, count, 0, fast); }
            finally { try { root.recycle(); } catch (Exception ignored) { } }
            JSONObject result = new JSONObject();
            result.put("ok", true);
            result.put("snapshotMode", fast ? "fast" : "full");
            result.put("capturedAt", System.currentTimeMillis());
            result.put("lastEventAt", BridgeState.lastAccessibilityEventAt);
            result.put("windowId", windowId);
            result.put("packageName", rootPackage);
            DisplayMetrics physicalDisplay = new DisplayMetrics();
            WindowManager windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
            if (windowManager != null) windowManager.getDefaultDisplay().getRealMetrics(physicalDisplay);
            else physicalDisplay.setTo(getResources().getDisplayMetrics());
            result.put("displayBounds", new JSONObject().put("left", 0).put("top", 0)
                    .put("right", physicalDisplay.widthPixels).put("bottom", physicalDisplay.heightPixels));
            result.put("nodeCount", count[0]);
            result.put("returnedNodeCount", nodes.length());
            result.put("nodes", nodes);
            result.put("lastEvent", new JSONObject()
                    .put("packageName", BridgeState.lastAccessibilityPackage)
                    .put("eventType", BridgeState.lastAccessibilityEventType)
                    .put("timestamp", BridgeState.lastAccessibilityEventAt));
            return result;
        });
    }

    private void appendNode(AccessibilityNodeInfo node, ArrayList<Integer> path,
                            JSONArray output, int[] count, int depth, boolean fast) throws Exception {
        if (node == null || depth > 32 || count[0] >= 600) return;
        count[0]++;
        JSONObject item = new JSONObject();
        item.put("id", path.isEmpty() ? "root" : path.toString().replace(" ", ""));
        JSONArray indices = new JSONArray();
        for (Integer index : path) indices.put(index);
        item.put("path", indices);
        String className = safe(node.getClassName(), 160);
        String resourceId = safe(node.getViewIdResourceName(), 256);
        String contentDescription = safe(node.getContentDescription(), 1024);
        boolean passwordField = node.isPassword();
        item.put("className", className);
        item.put("password", passwordField);
        item.put("credentialField", passwordField);
        String text = safe(node.getText(), 1024);
        boolean clickable = node.isClickable();
        boolean longClickable = node.isLongClickable();
        boolean scrollable = node.isScrollable();
        boolean editable = node.isEditable();
        boolean enabled = node.isEnabled();
        boolean visible = node.isVisibleToUser();
        boolean focusable = node.isFocusable();
        boolean focused = node.isFocused();
        boolean selected = node.isSelected();
        boolean checkable = node.isCheckable();
        item.put("text", text);
        item.put("contentDescription", contentDescription);
        item.put("resourceId", resourceId);
        item.put("packageName", safe(node.getPackageName(), 160));
        item.put("clickable", clickable);
        item.put("longClickable", longClickable);
        item.put("scrollable", scrollable);
        item.put("editable", editable);
        item.put("enabled", enabled);
        item.put("visible", visible);
        item.put("focusable", focusable);
        item.put("focused", focused);
        item.put("selected", selected);
        item.put("checkable", checkable);
        int checkedState = checkedState(node);
        item.put("checkedState", checkedState);
        item.put("checked", checkedState == 1);
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        item.put("bounds", new JSONObject()
                .put("left", bounds.left).put("top", bounds.top)
                .put("right", bounds.right).put("bottom", bounds.bottom));
        boolean relevant = path.isEmpty() || (visible && (
                clickable || longClickable || scrollable || editable || focusable
                || focused || selected || checkable || !text.isEmpty()
                || !contentDescription.isEmpty() || !resourceId.isEmpty()));
        if (!fast || (relevant && output.length() < 360)) output.put(item);

        int children = Math.min(node.getChildCount(), 80);
        for (int i = 0; i < children && count[0] < 600; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            path.add(i);
            try { appendNode(child, path, output, count, depth + 1, fast); }
            finally {
                path.remove(path.size() - 1);
                try { child.recycle(); } catch (Exception ignored) { }
            }
        }
    }

    public JSONObject performBridgeAction(JSONObject request) throws Exception {
        String action = request.optString("action", "").trim().toLowerCase();
        if ("back".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_BACK), action);
        if ("home".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_HOME), action);
        if ("recents".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_RECENTS), action);
        if ("notifications".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS), action);
        if ("quick_settings".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS), action);
        if ("tap".equals(action) || "hold".equals(action) || "swipe".equals(action)) return performGesture(request, action);

        JSONArray path = request.optJSONArray("path");
        if (path == null) throw new IllegalArgumentException("A node path is required");
        if (path.length() > 32) throw new IllegalArgumentException("The UI node path is too deep");
        for (int i = 0; i < path.length(); i++) {
            int index = path.getInt(i);
            if (index < 0 || index >= 600) throw new IllegalArgumentException("The UI node path contains an invalid child index");
        }
        return onMain(() -> {
            AccessibilityNodeInfo root = getActiveApplicationRoot();
            if (root == null) throw new IllegalStateException("No active accessibility window");
            ArrayList<AccessibilityNodeInfo> chain = new ArrayList<>();
            chain.add(root);
            try {
                AccessibilityNodeInfo target = root;
                for (int i = 0; i < path.length(); i++) {
                    int index = path.getInt(i);
                    if (index >= target.getChildCount()) {
                        throw new IllegalArgumentException("The UI node path is stale; request a fresh tree");
                    }
                    AccessibilityNodeInfo next = target.getChild(index);
                    if (next == null) throw new IllegalArgumentException("UI node is no longer available");
                    target = next;
                    chain.add(next);
                }
                boolean ok;
                if ("click".equals(action)) ok = target.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                else if ("long_click".equals(action)) ok = target.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK);
                else if ("focus".equals(action)) ok = target.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
                else if ("scroll_forward".equals(action)) ok = target.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD);
                else if ("scroll_backward".equals(action)) ok = target.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD);
                else if ("set_text".equals(action)) {
                    Bundle args = new Bundle();
                    args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                            request.optString("text", ""));
                    ok = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
                } else {
                    throw new IllegalArgumentException("Unsupported accessibility action: " + action);
                }
                return actionResult(ok, action);
            } finally {
                for (int i = chain.size() - 1; i >= 0; i--) {
                    try { chain.get(i).recycle(); } catch (Exception ignored) { }
                }
            }
        });
    }

    @SuppressWarnings("deprecation")
    private int checkedState(AccessibilityNodeInfo node) {
        if (android.os.Build.VERSION.SDK_INT >= 36) return node.getChecked();
        return node.isChecked() ? 1 : 0;
    }

    private JSONObject performGesture(JSONObject request, String action) throws Exception {
        float x1 = (float) request.optDouble("x1", request.optDouble("x", 0));
        float y1 = (float) request.optDouble("y1", request.optDouble("y", 0));
        float x2 = (float) request.optDouble("x2", x1);
        float y2 = (float) request.optDouble("y2", y1);
        long duration = Math.max(80, Math.min(10000, request.optLong("durationMs", "hold".equals(action) ? 1000 : 250)));
        // Accessibility node bounds are reported in full physical-display coordinates.
        // Activity resource metrics may exclude status/navigation insets (for example,
        // 1080x2352), which would incorrectly reject valid tree positions near the bottom.
        DisplayMetrics metrics = new DisplayMetrics();
        WindowManager windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        if (windowManager != null) windowManager.getDefaultDisplay().getRealMetrics(metrics);
        else metrics.setTo(getResources().getDisplayMetrics());
        float width = metrics.widthPixels;
        float height = metrics.heightPixels;
        if (!Float.isFinite(x1) || !Float.isFinite(y1) || !Float.isFinite(x2) || !Float.isFinite(y2)
                || x1 < 0 || y1 < 0 || x1 >= width || y1 >= height
                || ("swipe".equals(action) && (x2 < 0 || y2 < 0 || x2 >= width || y2 >= height))) {
            throw new IllegalArgumentException("Gesture coordinates outside full display: start=(" + x1 + "," + y1
                    + "), end=(" + x2 + "," + y2 + "), display=" + width + "x" + height);
        }
        Path path = new Path();
        path.moveTo(x1, y1);
        if ("swipe".equals(action)) path.lineTo(x2, y2);
        else if ("hold".equals(action)) path.lineTo(Math.min(x1 + 0.5f, width - 1), Math.min(y1 + 0.5f, height - 1));
        else path.lineTo(Math.min(x1 + 1, width - 1), Math.min(y1 + 1, height - 1));
        GestureDescription gesture = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(path, 0, duration)).build();
        CountDownLatch completed = new CountDownLatch(1);
        AtomicReference<Boolean> success = new AtomicReference<>(false);
        boolean dispatched = dispatchGesture(gesture, new GestureResultCallback() {
            @Override public void onCompleted(GestureDescription description) {
                success.set(true);
                completed.countDown();
            }
            @Override public void onCancelled(GestureDescription description) {
                success.set(false);
                completed.countDown();
            }
        }, null);
        if (!dispatched) {
            return actionResult(false, action).put("dispatchAccepted", false).put("completed", false);
        }
        boolean callbackReceived = completed.await(duration + 900, TimeUnit.MILLISECONDS);
        boolean gestureCompleted = callbackReceived && Boolean.TRUE.equals(success.get());
        JSONObject result = actionResult(gestureCompleted, action);
        result.put("dispatchAccepted", true);
        result.put("completed", gestureCompleted);
        if (!callbackReceived) result.put("message", "Gesture was dispatched but Android did not confirm completion before timeout");
        else if (!gestureCompleted) result.put("message", "Android cancelled the gesture");
        return result;
    }

    public void awaitUiSettled(long eventSequenceBefore, long timeoutMs) throws InterruptedException {
        long budgetMs = Math.max(80, Math.min(420, timeoutMs));
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(budgetMs);
        long quietUntil = 0;
        long observedEvent;
        synchronized (accessibilityEventMonitor) {
            // The first event may arrive after performAction returns but before this
            // wait method is entered. Treat that already-observed event as the start
            // of the quiet window instead of accidentally waiting only the minimum.
            observedEvent = BridgeState.lastAccessibilityEventSequence;
            if (observedEvent > eventSequenceBefore) {
                quietUntil = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(65);
            }
            while (true) {
                long latest = BridgeState.lastAccessibilityEventSequence;
                if (latest > eventSequenceBefore && latest != observedEvent) {
                    observedEvent = latest;
                    quietUntil = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(65);
                }
                long now = System.nanoTime();
                if (quietUntil > 0 && now >= quietUntil) break;
                long remaining = deadline - now;
                if (remaining <= 0) break;
                if (quietUntil > 0) remaining = Math.min(remaining, quietUntil - now);
                TimeUnit.NANOSECONDS.timedWait(accessibilityEventMonitor, remaining);
            }
        }
    }

    private JSONObject actionResult(boolean ok, String action) throws Exception {
        return new JSONObject().put("ok", ok).put("action", action)
                .put("timestamp", System.currentTimeMillis())
                .put("message", ok ? "Action accepted by Android" : "Android declined the action");
    }

    private String safe(CharSequence value) { return safe(value, 1024); }
    private String safe(CharSequence value, int limit) {
        if (value == null) return "";
        String result = value.toString();
        return result.length() > limit ? result.substring(0, limit) : result;
    }

    private <T> T onMain(Callable<T> callable) throws Exception {
        if (Looper.myLooper() == Looper.getMainLooper()) return callable.call();
        AtomicReference<T> value = new AtomicReference<>();
        AtomicReference<Exception> failure = new AtomicReference<>();
        CountDownLatch latch = new CountDownLatch(1);
        mainHandler.post(() -> {
            try { value.set(callable.call()); }
            catch (Exception e) { failure.set(e); }
            finally { latch.countDown(); }
        });
        if (!latch.await(2500, TimeUnit.MILLISECONDS)) throw new IllegalStateException("Accessibility service timed out");
        if (failure.get() != null) throw failure.get();
        return value.get();
    }
}

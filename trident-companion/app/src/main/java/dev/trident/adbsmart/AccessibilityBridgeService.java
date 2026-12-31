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
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.FutureTask;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

public final class AccessibilityBridgeService extends AccessibilityService {
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Object accessibilityEventMonitor = new Object();
    private final ArrayDeque<JSONObject> recentAccessibilityEvents = new ArrayDeque<>();
    private static final int MAX_ACCESSIBILITY_EVENTS = 128;
    private final Object screenshotLock = new Object();
    private long lastScreenshotRequestAtUptime;
    private final ExecutorService screenshotExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "trident-screenshot-encoder");
        thread.setDaemon(true);
        return thread;
    });
    private final ExecutorService pairedExecutor = Executors.newCachedThreadPool(r -> {
        Thread thread = new Thread(r, "trident-paired-screenshot");
        thread.setDaemon(true);
        return thread;
    });
    private volatile String lastWindowRootDiagnostics = "not-checked";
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
        synchronized (accessibilityEventMonitor) {
            long sequence = ++BridgeState.lastAccessibilityEventSequence;
            // Keep only structural event metadata. Never retain typed text, node text,
            // screenshots or document contents in the event stream.
            JSONObject item = new JSONObject();
            try {
                item.put("sequence", sequence);
                item.put("eventType", event.getEventType());
                item.put("packageName", event.getPackageName() == null ? "" : event.getPackageName().toString());
                item.put("className", event.getClassName() == null ? "" : event.getClassName().toString());
                item.put("windowId", event.getWindowId());
                item.put("eventTime", event.getEventTime());
                item.put("contentChangeTypes", Build.VERSION.SDK_INT >= 24 ? event.getContentChangeTypes() : 0);
                recentAccessibilityEvents.addLast(item);
                while (recentAccessibilityEvents.size() > MAX_ACCESSIBILITY_EVENTS) {
                    recentAccessibilityEvents.removeFirst();
                }
            } catch (Exception ignored) { }
            accessibilityEventMonitor.notifyAll();
        }
    }

    /** Return bounded Accessibility event metadata since a sequence, optionally waiting for a change. */
    public JSONObject eventsSince(long afterSequence, int requestedWaitMs, int requestedLimit) throws Exception {
        int waitMs = Math.max(0, Math.min(2200, requestedWaitMs));
        int limit = Math.max(1, Math.min(32, requestedLimit));
        long deadline = SystemClock.uptimeMillis() + waitMs;
        synchronized (accessibilityEventMonitor) {
            while (waitMs > 0 && BridgeState.lastAccessibilityEventSequence <= afterSequence) {
                long remaining = deadline - SystemClock.uptimeMillis();
                if (remaining <= 0) break;
                accessibilityEventMonitor.wait(remaining);
            }
            JSONArray events = new JSONArray();
            long oldest = recentAccessibilityEvents.isEmpty()
                    ? BridgeState.lastAccessibilityEventSequence + 1
                    : recentAccessibilityEvents.peekFirst().optLong("sequence");
            for (JSONObject event : recentAccessibilityEvents) {
                if (event.optLong("sequence") > afterSequence) {
                    events.put(new JSONObject(event.toString()));
                    if (events.length() >= limit) break;
                }
            }
            return new JSONObject()
                    .put("ok", true)
                    .put("eventEpoch", BridgeState.accessibilityEventEpoch)
                    .put("sequence", BridgeState.lastAccessibilityEventSequence)
                    .put("afterSequence", afterSequence)
                    .put("oldestSequence", oldest)
                    .put("dropped", afterSequence + 1 < oldest)
                    .put("events", events);
        }
    }

    @Override public void onInterrupt() { }

    @Override public void onDestroy() {
        synchronized (screenshotLock) {
            screenshotLock.notifyAll();
        }
        screenshotExecutor.shutdownNow();
        pairedExecutor.shutdownNow();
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
                long now = SystemClock.uptimeMillis();
                long waitMs = lastScreenshotRequestAtUptime == 0
                        ? 0 : 350 - (now - lastScreenshotRequestAtUptime);
                if (waitMs <= 0) {
                    lastScreenshotRequestAtUptime = now;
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

    public JSONObject snapshot() throws Exception {
        return snapshot(false);
    }

    /**
     * Fast snapshots are created only on demand. No UI tree is cached or prefetched
     * after Accessibility events; each result is discarded after the caller handles it.
     */
    public JSONObject snapshot(boolean fast) throws Exception {
        return buildSnapshot(fast);
    }

    /** Capture a fast tree and JPEG against one stable Accessibility event sequence. */
    public JSONObject observation() throws Exception {
        for (int attempt = 0; attempt < 2; attempt++) {
            long beforeSequence = BridgeState.lastAccessibilityEventSequence;
            FutureTask<byte[]> screenshotTask = new FutureTask<>(() -> captureScreenshotJpeg(1024, 82));
            pairedExecutor.execute(screenshotTask);

            JSONObject tree;
            try { tree = snapshot(true); }
            catch (Exception error) {
                screenshotTask.cancel(true);
                throw error;
            }
            byte[] jpeg = null;
            try {
                jpeg = screenshotTask.get(3000, TimeUnit.MILLISECONDS);
                long afterSequence = BridgeState.lastAccessibilityEventSequence;
                boolean consistent = beforeSequence == afterSequence
                        && tree.optLong("lastEventSequence") == afterSequence;
                if (!consistent && attempt == 0) {
                    java.util.Arrays.fill(jpeg, (byte) 0);
                    continue;
                }
                String encoded = Base64.encodeToString(jpeg, Base64.NO_WRAP);
                return new JSONObject()
                        .put("ok", true)
                        .put("eventEpoch", BridgeState.accessibilityEventEpoch)
                        .put("sequence", afterSequence)
                        .put("consistent", consistent)
                        .put("tree", tree)
                        .put("screenshotBase64", encoded);
            } catch (Exception error) {
                screenshotTask.cancel(true);
                throw error;
            } finally {
                if (jpeg != null) java.util.Arrays.fill(jpeg, (byte) 0);
            }
        }
        throw new IllegalStateException("Could not capture a stable Trident observation");
    }

    private JSONObject buildSnapshot(boolean fast) throws Exception {
        return onMain(() -> {
            AccessibilityNodeInfo root = getActiveApplicationRoot();
            if (root == null) throw new IllegalStateException("No active accessibility window; " + lastWindowRootDiagnostics);
            int windowId = root.getWindowId();
            String rootPackage = safe(root.getPackageName(), 160);
            JSONArray nodes = new JSONArray();
            int[] count = new int[]{0};
            boolean[] truncated = new boolean[]{false};
            try { appendNode(root, new ArrayList<Integer>(), nodes, count, 0, fast, truncated); }
            finally { try { root.recycle(); } catch (Exception ignored) { } }
            JSONObject result = new JSONObject();
            result.put("ok", true);
            result.put("snapshotMode", fast ? "fast" : "full");
            result.put("capturedAt", System.currentTimeMillis());
            result.put("eventEpoch", BridgeState.accessibilityEventEpoch);
            result.put("lastEventSequence", BridgeState.lastAccessibilityEventSequence);
            result.put("windowId", windowId);
            result.put("packageName", rootPackage);
            DisplayMetrics physicalDisplay = new DisplayMetrics();
            WindowManager windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
            if (windowManager != null) windowManager.getDefaultDisplay().getRealMetrics(physicalDisplay);
            else physicalDisplay.setTo(getResources().getDisplayMetrics());
            result.put("displayBounds", new JSONObject().put("left", 0).put("top", 0)
                    .put("right", physicalDisplay.widthPixels).put("bottom", physicalDisplay.heightPixels));
            Rect ime = keyboardBounds();
            result.put("keyboard", ime == null ? new JSONObject().put("visible", false)
                    : new JSONObject().put("visible", true).put("left", ime.left).put("top", ime.top)
                    .put("right", ime.right).put("bottom", ime.bottom));
            result.put("nodeCount", count[0]);
            result.put("returnedNodeCount", nodes.length());
            result.put("truncated", truncated[0]);
            result.put("nodes", nodes);
            return result;
        });
    }

    private void appendNode(AccessibilityNodeInfo node, ArrayList<Integer> path,
                            JSONArray output, int[] count, int depth, boolean fast,
                            boolean[] truncated) throws Exception {
        if (node == null) return;
        if (depth > 32 || count[0] >= 600) {
            truncated[0] = true;
            return;
        }
        count[0]++;

        // Fast mode is designed to return only useful visible controls. Decide that
        // before allocating a JSONObject, path JSONArray, bounds and metadata for
        // every hidden/decorative node in the hierarchy.
        boolean include = true;
        String resourceId = "";
        String contentDescription = "";
        String text = "";
        String hintText = "";
        String stateDescription = "";
        int inputType = 0;
        boolean passwordField = node.isPassword();
        boolean clickable = false;
        boolean longClickable = false;
        boolean scrollable = false;
        boolean editable = false;
        boolean visible = false;
        boolean focusable = false;
        boolean focused = false;
        boolean selected = false;
        boolean checkable = false;

        if (fast) {
            if (!path.isEmpty() && output.length() >= 600) {
                include = false;
                truncated[0] = true;
            } else {
                resourceId = safe(node.getViewIdResourceName(), 256);
                contentDescription = safe(node.getContentDescription(), 1024);
                text = passwordField ? "" : safe(node.getText(), 1024);
                hintText = Build.VERSION.SDK_INT >= 26 ? safe(node.getHintText(), 512) : "";
                stateDescription = Build.VERSION.SDK_INT >= 30 ? safe(node.getStateDescription(), 256) : "";
                inputType = node.isEditable() ? node.getInputType() : 0;
                clickable = node.isClickable();
                longClickable = node.isLongClickable();
                scrollable = node.isScrollable();
                editable = node.isEditable();
                visible = node.isVisibleToUser();
                focusable = node.isFocusable();
                focused = node.isFocused();
                selected = node.isSelected();
                checkable = node.isCheckable();
                include = path.isEmpty() || (visible && (
                        clickable || longClickable || scrollable || editable || focusable
                        || focused || selected || checkable || !text.isEmpty()
                        || !contentDescription.isEmpty() || !resourceId.isEmpty()));
            }
        } else {
            resourceId = safe(node.getViewIdResourceName(), 256);
            contentDescription = safe(node.getContentDescription(), 1024);
            text = passwordField ? "" : safe(node.getText(), 1024);
            hintText = Build.VERSION.SDK_INT >= 26 ? safe(node.getHintText(), 512) : "";
            stateDescription = Build.VERSION.SDK_INT >= 30 ? safe(node.getStateDescription(), 256) : "";
            inputType = node.isEditable() ? node.getInputType() : 0;
            clickable = node.isClickable();
            longClickable = node.isLongClickable();
            scrollable = node.isScrollable();
            editable = node.isEditable();
            visible = node.isVisibleToUser();
            focusable = node.isFocusable();
            focused = node.isFocused();
            selected = node.isSelected();
            checkable = node.isCheckable();
        }

        if (include) {
            JSONObject item = new JSONObject();
            item.put("id", path.isEmpty() ? "root" : path.toString().replace(" ", ""));
            JSONArray indices = new JSONArray();
            for (Integer index : path) indices.put(index);
            item.put("path", indices);
            item.put("className", safe(node.getClassName(), 160));
            item.put("password", passwordField);
            item.put("credentialField", passwordField);
            item.put("text", text);
            item.put("contentDescription", contentDescription);
            item.put("resourceId", resourceId);
            item.put("hintText", hintText);
            item.put("stateDescription", stateDescription);
            item.put("inputType", inputType);
            item.put("packageName", safe(node.getPackageName(), 160));
            item.put("clickable", clickable);
            item.put("longClickable", longClickable);
            item.put("scrollable", scrollable);
            item.put("editable", editable);
            item.put("enabled", node.isEnabled());
            item.put("visible", visible);
            item.put("focusable", focusable);
            item.put("focused", focused);
            item.put("selected", selected);
            item.put("checkable", checkable);
            int state = checkedState(node);
            item.put("checkedState", state);
            item.put("checked", state == 1);
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            item.put("bounds", new JSONObject()
                    .put("left", bounds.left).put("top", bounds.top)
                    .put("right", bounds.right).put("bottom", bounds.bottom));
            output.put(item);
        }

        int totalChildren = node.getChildCount();
        if (totalChildren > 80) truncated[0] = true;
        int children = Math.min(totalChildren, 80);
        for (int i = 0; i < children; i++) {
            if (count[0] >= 600) {
                truncated[0] = true;
                break;
            }
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            path.add(i);
            try { appendNode(child, path, output, count, depth + 1, fast, truncated); }
            finally {
                path.remove(path.size() - 1);
                try { child.recycle(); } catch (Exception ignored) { }
            }
        }
    }

    public synchronized JSONObject performBridgeAction(JSONObject request) throws Exception {
        String action = request.optString("action", "").trim().toLowerCase();
        boolean supported = "back".equals(action) || "home".equals(action) || "recents".equals(action)
                || "notifications".equals(action) || "quick_settings".equals(action)
                || "tap".equals(action) || "hold".equals(action) || "swipe".equals(action)
                || "click".equals(action) || "long_click".equals(action) || "focus".equals(action)
                || "scroll_forward".equals(action) || "scroll_backward".equals(action) || "set_text".equals(action);
        if (!supported) throw new IllegalArgumentException("unsupported_action: " + (action.isEmpty() ? "unknown" : action));
        if ("back".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_BACK), action);
        if ("home".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_HOME), action);
        if ("recents".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_RECENTS), action);
        if ("notifications".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS), action);
        if ("quick_settings".equals(action)) return actionResult(performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS), action);
        if ("tap".equals(action) || "hold".equals(action) || "swipe".equals(action)) return performGesture(request, action);

        JSONArray path = request.optJSONArray("path");
        if (path == null) throw new IllegalArgumentException("A node path is required");
        if (path.length() > 128) throw new IllegalArgumentException("The UI node path exceeds the supported traversal depth");
        for (int i = 0; i < path.length(); i++) {
            if (path.getInt(i) < 0) throw new IllegalArgumentException("The UI node path contains a negative child index");
        }
        final JSONObject expect = request.optJSONObject("expect");
        final Rect tapFallback = new Rect();
        final Rect holdFallback = new Rect();
        final boolean[] reboundByIdentity = new boolean[]{false};
        final JSONArray attempts = new JSONArray();
        JSONObject outcome = onMain(() -> {
            AccessibilityNodeInfo root = getActiveApplicationRoot();
            if (root == null) throw new IllegalStateException("No active accessibility window");
            ArrayList<AccessibilityNodeInfo> chain = new ArrayList<>();
            chain.add(root);
            try {
                AccessibilityNodeInfo target = root;
                boolean resolved = true;
                for (int i = 0; i < path.length(); i++) {
                    int index = path.getInt(i);
                    AccessibilityNodeInfo next = index < target.getChildCount() ? target.getChild(index) : null;
                    if (next == null) { resolved = false; break; }
                    target = next;
                    chain.add(next);
                }
                attempts.put(new JSONObject().put("type", "node_path")
                        .put("resolved", resolved).put("requestedPath", new JSONArray(path.toString())));
                if (!resolved && expect != null && hasIdentity(expect)) {
                    // A stale path may be rebound by the supplied identity. If several
                    // nodes match, try the first in tree order and report Android's result.
                    ArrayList<AccessibilityNodeInfo> found = new ArrayList<>();
                    collect(root, expect, found, chain, new int[]{0}, 0);
                    attempts.put(new JSONObject().put("type", "identity_rebind")
                            .put("candidateCount", found.size()).put("selected", !found.isEmpty()));
                    if (!found.isEmpty()) {
                        target = found.get(0);
                        resolved = true;
                        reboundByIdentity[0] = true;
                    }
                }
                if (!resolved) {
                    return actionResult(false, action)
                            .put("error", "path_not_resolved")
                            .put("requested", new JSONObject(request.toString()))
                            .put("attempts", attempts)
                            .put("message", "Android could not resolve the requested node path; use explicit coordinates or re-observe.");
                }

                boolean ok;
                if ("click".equals(action)) {
                    ok = target.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                    attempts.put(new JSONObject().put("type", "accessibility_action")
                            .put("target", "requested_path").put("action", "click").put("performed", ok));
                    AccessibilityNodeInfo up = target;
                    for (int i = 0; !ok && i < 4; i++) {
                        up = up.getParent();
                        if (up == null) break;
                        chain.add(up);
                        boolean parentOk = up.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                        attempts.put(new JSONObject().put("type", "accessibility_action")
                                .put("target", "ancestor_" + (i + 1)).put("action", "click").put("performed", parentOk));
                        ok = parentOk;
                    }
                    if (!ok) {
                        target.getBoundsInScreen(tapFallback);
                        if (!mapBoundsToDisplayPoint(tapFallback)) {
                            tapFallback.setEmpty();
                            attempts.put(new JSONObject().put("type", "gesture_fallback")
                                    .put("attempted", false).put("reason", "empty_node_bounds"));
                        }
                    }
                }
                else if ("long_click".equals(action)) {
                    ok = target.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK);
                    attempts.put(new JSONObject().put("type", "accessibility_action")
                            .put("target", "requested_path").put("action", "long_click").put("performed", ok));
                    if (!ok) {
                        target.getBoundsInScreen(holdFallback);
                        if (!mapBoundsToDisplayPoint(holdFallback)) {
                            holdFallback.setEmpty();
                            attempts.put(new JSONObject().put("type", "gesture_fallback")
                                    .put("attempted", false).put("reason", "empty_node_bounds"));
                        }
                    }
                }
                else if ("focus".equals(action)) {
                    ok = target.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
                    attempts.put(new JSONObject().put("type", "accessibility_action")
                            .put("target", "requested_path").put("action", "focus").put("performed", ok));
                }
                else if ("scroll_forward".equals(action)) {
                    ok = target.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD);
                    attempts.put(new JSONObject().put("type", "accessibility_action")
                            .put("target", "requested_path").put("action", action).put("performed", ok));
                }
                else if ("scroll_backward".equals(action)) {
                    ok = target.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD);
                    attempts.put(new JSONObject().put("type", "accessibility_action")
                            .put("target", "requested_path").put("action", action).put("performed", ok));
                }
                else if ("set_text".equals(action)) {
                    boolean focused = target.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
                    attempts.put(new JSONObject().put("type", "accessibility_action")
                            .put("target", "requested_path").put("action", "focus").put("performed", focused));
                    Bundle args = new Bundle();
                    args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                            request.optString("text", ""));
                    ok = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
                    attempts.put(new JSONObject().put("type", "accessibility_action")
                            .put("target", "requested_path").put("action", "set_text").put("performed", ok));
                } else {
                    throw new IllegalArgumentException("Unsupported accessibility action: " + action);
                }
                return actionResult(ok, action)
                        .put("reboundByIdentity", reboundByIdentity[0])
                        .put("requestedPath", new JSONArray(path.toString()))
                        .put("attempts", attempts);
            } finally {
                for (int i = chain.size() - 1; i >= 0; i--) {
                    try { chain.get(i).recycle(); } catch (Exception ignored) { }
                }
            }
        });
        if (!outcome.optBoolean("ok", false) && !tapFallback.isEmpty()) {
            JSONObject tap = new JSONObject().put("x", tapFallback.exactCenterX()).put("y", tapFallback.exactCenterY())
                    .put("durationMs", 80);
            JSONObject fallback = performGesture(tap, "tap").put("action", action).put("via", "gesture")
                    .put("originalRequest", new JSONObject(request.toString()))
                    .put("reboundByIdentity", reboundByIdentity[0]);
            return mergeActionAttempts(outcome, fallback);
        }
        if (!outcome.optBoolean("ok", false) && !holdFallback.isEmpty()) {
            JSONObject hold = new JSONObject().put("x", holdFallback.exactCenterX())
                    .put("y", holdFallback.exactCenterY()).put("durationMs", request.optLong("durationMs", 800));
            JSONObject fallback = performGesture(hold, "hold").put("action", action).put("via", "gesture")
                    .put("originalRequest", new JSONObject(request.toString()))
                    .put("reboundByIdentity", reboundByIdentity[0]);
            return mergeActionAttempts(outcome, fallback);
        }
        if ("path_not_resolved".equals(outcome.optString("error")) && hasActionCoordinates(request)
                && ("click".equals(action) || "long_click".equals(action))) {
            JSONObject fallback = performGesture(new JSONObject(request.toString()),
                    "click".equals(action) ? "tap" : "hold")
                    .put("action", action).put("via", "gesture").put("pathResolved", false);
            return mergeActionAttempts(outcome, fallback);
        }
        return outcome;
    }

    private JSONObject mergeActionAttempts(JSONObject previous, JSONObject fallback) throws Exception {
        JSONArray combined = new JSONArray();
        JSONArray before = previous == null ? null : previous.optJSONArray("attempts");
        JSONArray after = fallback == null ? null : fallback.optJSONArray("attempts");
        if (before != null) for (int i = 0; i < before.length(); i++) combined.put(before.get(i));
        if (after != null) for (int i = 0; i < after.length(); i++) combined.put(after.get(i));
        if (fallback != null) fallback.put("attempts", combined);
        return fallback;
    }

    private static boolean hasIdentity(JSONObject e) {
        return !e.optString("resourceId").isEmpty() || !e.optString("text").isEmpty()
                || !e.optString("contentDescription").isEmpty();
    }

    private boolean matches(AccessibilityNodeInfo node, JSONObject e) {
        String cls = e.optString("className");
        if (!cls.isEmpty() && !cls.equals(safe(node.getClassName(), 160))) return false;
        String id = e.optString("resourceId");
        if (!id.isEmpty() && !id.equals(safe(node.getViewIdResourceName(), 256))) return false;
        String text = e.optString("text");
        if (!text.isEmpty() && !text.equals(safe(node.getText(), 1024))) return false;
        String description = e.optString("contentDescription");
        if (!description.isEmpty() && !description.equals(safe(node.getContentDescription(), 1024))) return false;
        // A class-only match is not a stable identity (many fields share EditText).
        return hasIdentity(e);
    }

    private void collect(AccessibilityNodeInfo node, JSONObject e, List<AccessibilityNodeInfo> found,
                         List<AccessibilityNodeInfo> owned, int[] count, int depth) {
        if (depth > 32 || count[0] >= 600 || found.size() > 1) return;
        count[0]++;
        if (matches(node, e)) found.add(node);
        int children = Math.min(node.getChildCount(), 80);
        for (int i = 0; i < children; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            owned.add(child);
            collect(child, e, found, owned, count, depth + 1);
        }
    }

    private static boolean hasActionCoordinates(JSONObject request) {
        if (request == null) return false;
        String[] keys = new String[]{
                "x", "y", "x1", "y1", "x2", "y2", "startX", "startY", "endX", "endY",
                "fromX", "fromY", "toX", "toY", "normalizedX", "normalizedY", "xNorm", "yNorm",
                "x1Normalized", "y1Normalized", "x2Normalized", "y2Normalized",
                "normalizedX1", "normalizedY1", "normalizedX2", "normalizedY2",
                "xNorm1", "yNorm1", "xNorm2", "yNorm2", "startXNormalized", "startYNormalized",
                "endXNormalized", "endYNormalized"
        };
        for (String key : keys) if (request.has(key)) return true;
        return false;
    }

    private boolean mapBoundsToDisplayPoint(Rect bounds) {
        if (bounds.isEmpty()) return false;
        DisplayMetrics metrics = new DisplayMetrics();
        WindowManager windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        if (windowManager != null) windowManager.getDefaultDisplay().getRealMetrics(metrics);
        else metrics.setTo(getResources().getDisplayMetrics());
        float width = Math.max(1, metrics.widthPixels);
        float height = Math.max(1, metrics.heightPixels);
        float centerX = bounds.exactCenterX();
        float centerY = bounds.exactCenterY();
        int x = Math.round(Math.max(0, Math.min(width - 1, centerX)));
        int y = Math.round(Math.max(0, Math.min(height - 1, centerY)));
        bounds.set(x, y, Math.min(metrics.widthPixels, x + 1), Math.min(metrics.heightPixels, y + 1));
        return !bounds.isEmpty();
    }

    private Rect keyboardBounds() {
        Rect bounds = null;
        try {
            for (AccessibilityWindowInfo window : getWindows()) {
                if (window != null && window.getType() == AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
                    bounds = new Rect();
                    window.getBoundsInScreen(bounds);
                }
            }
        } catch (Exception ignored) { }
        return bounds;
    }

    @SuppressWarnings("deprecation")
    private int checkedState(AccessibilityNodeInfo node) {
        if (android.os.Build.VERSION.SDK_INT >= 36) return node.getChecked();
        return node.isChecked() ? 1 : 0;
    }

    private JSONObject performGesture(JSONObject request, String action) throws Exception {
        DisplayMetrics metrics = new DisplayMetrics();
        WindowManager windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        if (windowManager != null) windowManager.getDefaultDisplay().getRealMetrics(metrics);
        else metrics.setTo(getResources().getDisplayMetrics());
        float width = Math.max(1, metrics.widthPixels);
        float height = Math.max(1, metrics.heightPixels);
        boolean[] adapted = new boolean[]{false};
        float x1 = gestureCoordinate(request,
                new String[]{"x1", "x", "startX", "fromX"},
                new String[]{"x1Normalized", "normalizedX1", "xNorm1", "normalizedX", "xNorm", "startXNormalized"},
                width, adapted);
        float y1 = gestureCoordinate(request,
                new String[]{"y1", "y", "startY", "fromY"},
                new String[]{"y1Normalized", "normalizedY1", "yNorm1", "normalizedY", "yNorm", "startYNormalized"},
                height, adapted);
        float x2 = "swipe".equals(action) ? gestureCoordinate(request,
                new String[]{"x2", "endX", "toX"},
                new String[]{"x2Normalized", "normalizedX2", "xNorm2", "endXNormalized"},
                width, adapted) : x1;
        float y2 = "swipe".equals(action) ? gestureCoordinate(request,
                new String[]{"y2", "endY", "toY"},
                new String[]{"y2Normalized", "normalizedY2", "yNorm2", "endYNormalized"},
                height, adapted) : y1;

        if (!Float.isFinite(x1) || !Float.isFinite(y1)
                || ("swipe".equals(action) && (!Float.isFinite(x2) || !Float.isFinite(y2)))) {
            return gestureInputFailure(request, action,
                    "Provide finite x/y coordinates for tap or hold, and x1/y1/x2/y2 for swipe.");
        }
        if ("swipe".equals(action) && Math.abs(x2 - x1) < 0.001f && Math.abs(y2 - y1) < 0.001f) {
            return gestureInputFailure(request, action, "Swipe start and end coordinates must differ.");
        }

        long duration = Math.max(40, Math.min(10000,
                request.optLong("durationMs", "hold".equals(action) ? 1000 : 250)));
        Path path = new Path();
        path.moveTo(x1, y1);
        path.lineTo("swipe".equals(action) ? x2 : x1, "swipe".equals(action) ? y2 : y1);
        GestureDescription gesture = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(path, 0, duration)).build();
        JSONObject actualCoordinates = new JSONObject()
                .put("x1", x1).put("y1", y1).put("x2", x2).put("y2", y2)
                .put("durationMs", duration);
        JSONObject requested = new JSONObject(request.toString());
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
        boolean callbackReceived = dispatched && completed.await(duration + 900, TimeUnit.MILLISECONDS);
        boolean gestureCompleted = callbackReceived && Boolean.TRUE.equals(success.get());
        JSONObject attempt = new JSONObject().put("type", "gesture")
                .put("dispatchAccepted", dispatched).put("performed", gestureCompleted)
                .put("actualCoordinates", actualCoordinates);
        JSONArray attempts = new JSONArray().put(attempt);
        JSONObject result = actionResult(gestureCompleted, action)
                .put("requested", requested).put("actualCoordinates", actualCoordinates)
                .put("coordinatesAdapted", adapted[0]).put("attempts", attempts)
                .put("dispatchAccepted", dispatched).put("completed", gestureCompleted);
        if (!dispatched) result.put("error", "gesture_not_performed")
                .put("message", "Android did not dispatch the gesture; re-observe and revise.");
        else if (!callbackReceived) result.put("error", "gesture_not_performed")
                .put("message", "Gesture was dispatched but Android did not confirm completion before timeout; re-observe and revise.");
        else if (!gestureCompleted) result.put("error", "gesture_not_performed")
                .put("message", "Android cancelled the gesture; re-observe and revise.");
        return result;
    }

    private JSONObject gestureInputFailure(JSONObject request, String action, String reason) throws Exception {
        JSONObject attempt = new JSONObject().put("type", "gesture_input")
                .put("dispatchAccepted", false).put("performed", false).put("reason", reason);
        return actionResult(false, action).put("error", "gesture_invalid")
                .put("requested", new JSONObject(request.toString()))
                .put("reason", reason).put("attempts", new JSONArray().put(attempt))
                .put("message", "Gesture parameters were incomplete; Android received no gesture.");
    }

    private float gestureCoordinate(JSONObject request, String[] pixelKeys, String[] normalizedKeys,
                                    float extent, boolean[] adapted) {
        double value = Double.NaN;
        String coordinateSpace = request.optString("coordinateSpace", "");
        boolean normalizedAlias = request.optBoolean("normalized", false)
                || "normalized".equalsIgnoreCase(coordinateSpace);
        for (String key : pixelKeys) {
            if (!request.has(key)) continue;
            double candidate = request.optDouble(key, Double.NaN);
            if (Double.isFinite(candidate)) { value = candidate; break; }
        }
        for (String key : normalizedKeys) {
            if (!request.has(key)) continue;
            double candidate = request.optDouble(key, Double.NaN);
            if (Double.isFinite(candidate)) {
                value = candidate;
                normalizedAlias = true;
                break;
            }
        }
        return GestureCoordinateMapper.toPhysicalPixels(value, extent, coordinateSpace, normalizedAlias, adapted);
    }

    public void awaitUiSettled(long eventSequenceBefore, long timeoutMs) throws InterruptedException {
        long budgetMs = Math.max(65, Math.min(700, timeoutMs));
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(budgetMs);
        long quietUntil = 0;
        long observedEvent;
        synchronized (accessibilityEventMonitor) {
            // The first event may arrive after performAction returns but before this
            // wait method is entered. Treat that already-observed event as the start
            // of the quiet window instead of accidentally waiting only the minimum.
            observedEvent = BridgeState.lastAccessibilityEventSequence;
            if (observedEvent > eventSequenceBefore) {
                quietUntil = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(80);
            }
            while (true) {
                long latest = BridgeState.lastAccessibilityEventSequence;
                if (latest > eventSequenceBefore && latest != observedEvent) {
                    observedEvent = latest;
                    quietUntil = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(80);
                }
                long now = System.nanoTime();
                if (quietUntil > 0 && now >= quietUntil) break;
                // A settled screen produces no Accessibility event. Use a short probe
                // window instead of blocking every action for a fixed 180 ms.
                if (quietUntil == 0 && now >= deadline - TimeUnit.MILLISECONDS.toNanos(budgetMs - Math.min(budgetMs, 60))) break;
                long remaining = deadline - now;
                if (quietUntil == 0) remaining = Math.min(remaining, TimeUnit.MILLISECONDS.toNanos(20));
                if (remaining <= 0) break;
                if (quietUntil > 0) remaining = Math.min(remaining, quietUntil - now);
                TimeUnit.NANOSECONDS.timedWait(accessibilityEventMonitor, remaining);
            }
        }
    }

    private JSONObject actionResult(boolean ok, String action) throws Exception {
        return new JSONObject().put("ok", ok).put("accepted", true).put("performed", ok)
                .put("action", action).put("timestamp", System.currentTimeMillis())
                .put("eventEpoch", BridgeState.accessibilityEventEpoch)
                .put("eventSequence", BridgeState.lastAccessibilityEventSequence)
                .put("message", ok ? "Action accepted and performed by Android"
                        : "Action proposal accepted; Android did not perform it. Re-observe and revise.");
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
        final java.util.concurrent.atomic.AtomicInteger state = new java.util.concurrent.atomic.AtomicInteger(0);
        Runnable work = () -> {
            if (!state.compareAndSet(0, 1)) return;
            try { value.set(callable.call()); }
            catch (Exception e) { failure.set(e); }
            finally { latch.countDown(); }
        };
        mainHandler.post(work);
        if (!latch.await(2500, TimeUnit.MILLISECONDS)) {
            if (state.compareAndSet(0, 2)) {
                mainHandler.removeCallbacks(work);
                throw new IllegalStateException("Accessibility service timed out; nothing was executed");
            }
            if (!latch.await(4000, TimeUnit.MILLISECONDS)) throw new IllegalStateException("Accessibility service timed out while executing");
        }
        if (failure.get() != null) throw failure.get();
        return value.get();
    }
}

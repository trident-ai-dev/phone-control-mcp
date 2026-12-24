import test from "node:test";
import assert from "node:assert/strict";
import {
  GoalSessionManager,
  normalizeAction,
  resolveTarget,
  compactTree,
  isReadOnlyInspectionGoal,
  collectReadOnlyFacts,
  requiredFinalPackage
} from "../src/runtime/goal-agent.mjs";

function makeTree() {
  return {
    packageName: "com.example.form",
    windowId: 7,
    displayBounds: { left: 0, top: 0, right: 500, bottom: 900 },
    nodes: [
      { path: [0], className: "android.widget.EditText", resourceId: "name",
        text: "", editable: true, visible: true, enabled: true },
      { path: [1], className: "android.widget.EditText", resourceId: "email",
        text: "", editable: true, visible: true, enabled: true },
      { path: [2], className: "android.widget.Button", resourceId: "submit",
        text: "Submit", clickable: true, visible: true, enabled: true }
    ]
  };
}

function managerFor({ plan, performAction = async () => ({ ok: true }), getSnapshot = async () => makeTree(),
  verifyCompletion, taskStore, waitForChange, onTaskStart, onTaskHeartbeat, onTaskFinish,
  maxWallTimeMs, sleep, setTimerImpl, clearTimerImpl, tree: observedTree, getTree } = {}) {
  const tree = observedTree || makeTree();
  return new GoalSessionManager({
    withObservation: callback => callback({
      tree: getTree ? getTree() : tree,
      screenshot: { buffer: Buffer.alloc(48, 1), mimeType: "image/jpeg" }
    }),
    getSnapshot,
    performAction,
    plan,
    ...(verifyCompletion ? { verifyCompletion } : {}),
    ...(taskStore ? { taskStore } : {}),
    ...(waitForChange ? { waitForChange } : {}),
    ...(onTaskStart ? { onTaskStart } : {}),
    ...(onTaskHeartbeat ? { onTaskHeartbeat } : {}),
    ...(onTaskFinish ? { onTaskFinish } : {}),
    ...(maxWallTimeMs ? { maxWallTimeMs } : {}),
    ...(sleep ? { sleep } : {}),
    ...(setTimerImpl ? { setTimer: setTimerImpl } : {}),
    ...(clearTimerImpl ? { clearTimer: clearTimerImpl } : {})
  });
}

test("goal agent executes one same-form action per fresh observation and returns a compact result", async () => {
  const actions = [];
  let decisions = 0;
  const proposals = [
    { action: "set_text", target: { path: [0], resourceId: "name", className: "android.widget.EditText" }, text: "Ada Lovelace" },
    { action: "set_text", target: { path: [1], resourceId: "email", className: "android.widget.EditText" }, text: "ada@example.test" },
    { action: "click", target: { path: [2], resourceId: "submit", className: "android.widget.Button", label: "Submit" } }
  ];
  const manager = managerFor({
    performAction: async action => { actions.push(action); return { ok: true }; },
    plan: async () => {
      decisions++;
      if (decisions <= proposals.length) return { status: "continue", actions: [proposals[decisions - 1]] };
      return { status: "complete", result: "Form submitted successfully." };
    }
  });

  const result = await manager.execute("Fill and submit the registration form");
  assert.equal(result.status, "completed");
  assert.equal(result.result.summary, "Form submitted successfully.");
  assert.equal(result.result.actionCount, 3);
  assert.equal(result.result.decisionCount, 4);
  assert.deepEqual(actions.map(action => action.action), ["set_text", "set_text", "click"]);
  assert.deepEqual(result.result.actions.map(item => ({
    action: item.action, success: item.success, target: item.target,
    effectStatus: item.effectStatus
  })), [
    { action: "set_text", success: true, target: "name", effectStatus: "no_visible_change" },
    { action: "set_text", success: true, target: "email", effectStatus: "no_visible_change" },
    { action: "click", success: true, target: "Submit", effectStatus: "no_visible_change" }
  ]);
  assert.equal("events" in result, false, "synchronous goal execution must not return bulky intermediate progress");
  assert.equal(manager.active(), null);
  assert.equal(manager.status(result.taskId).result.summary, "Form submitted successfully.");
});


test("goal agent keeps stale and disabled paths best-effort so Android can report what happened", () => {
  const tree = { nodes: [
    { path: [0], className: "android.widget.Button", text: "Visible", clickable: true, visible: true, enabled: true },
    { path: [1], className: "android.widget.Button", text: "Hidden", clickable: true, visible: false, enabled: true },
    { path: [2], className: "android.widget.Button", text: "Disabled", clickable: true, visible: true, enabled: false },
    { path: [3], className: "android.view.ViewGroup", clickable: true, visible: true, enabled: true }
  ] };
  assert.deepEqual(resolveTarget({ target: { path: [1] } }, tree).node.path, [1]);
  assert.deepEqual(resolveTarget({ target: { path: [2] } }, tree).node.path, [2]);
  const unanchored = normalizeAction({ action: "click", target: { path: [3] } }, tree);
  assert.equal(unanchored.action.action, "click");
  assert.deepEqual(unanchored.action.path, [3]);
  assert.equal(normalizeAction({ action: "click", target: { path: [0], label: "Visible" } }, tree).action.action, "click");
});


test("goal history preserves duplicate target path and neighbor context for the next model choice", async () => {
  const tree = {
    packageName: "com.example.settings",
    nodes: [
      { path: [0], className: "android.widget.LinearLayout", text: "Menu", visible: true, enabled: true },
      { path: [0, 0], className: "android.widget.Button", text: "Open",
        clickable: true, visible: true, enabled: true },
      { path: [0, 1], className: "android.widget.Button", text: "Open",
        clickable: true, visible: true, enabled: true },
      { path: [0, 2], className: "android.widget.Button", text: "Close",
        clickable: true, visible: true, enabled: true }
    ]
  };
  const dispatched = [];
  let decisions = 0;
  let secondHistory = null;
  const manager = managerFor({
    tree,
    performAction: async action => { dispatched.push(action); return { ok: true }; },
    plan: async args => {
      decisions++;
      if (decisions === 1) return {
        status: "continue",
        actions: [{ action: "click", target: { path: [0, 0], label: "Open" } }]
      };
      if (decisions === 2) {
        secondHistory = args.history;
        return {
          status: "continue",
          actions: [{ action: "click", target: { path: [0, 1], label: "Open" } }]
        };
      }
      return { status: "complete", result: "The requested row was opened." };
    }
  });

  const result = await manager.execute("Open the second Open row in the menu");
  assert.equal(result.status, "completed");
  assert.equal(result.result.actionCount, 2);
  assert.deepEqual(dispatched.map(action => action.path), [[0, 0], [0, 1]]);
  assert.ok(secondHistory.some(item => item.action === "click"
    && item.target === "Open" && item.stateChanged === false
    && JSON.stringify(item.resolvedPath) === JSON.stringify([0, 0])
    && /next Open/.test(item.nearbyContext)));
});

test("goal agent uses one cross-app action per fresh observation", async () => {
  const launcher = {
    packageName: "com.android.launcher", windowId: 1,
    displayBounds: { left: 0, top: 0, right: 500, bottom: 900 },
    nodes: [{ path: [0], className: "android.widget.TextView", text: "Chrome",
      clickable: true, visible: true, enabled: true }]
  };
  const chrome = {
    packageName: "com.android.chrome", windowId: 2,
    displayBounds: launcher.displayBounds,
    nodes: [{ path: [1], className: "android.widget.EditText", text: "Search or type URL",
      resourceId: "com.android.chrome:id/url_bar", editable: true,
      clickable: true, visible: true, enabled: true }]
  };
  const resultScreen = {
    packageName: "com.android.chrome", windowId: 3,
    displayBounds: launcher.displayBounds,
    nodes: [{ path: [2], className: "android.widget.Button", text: "Search",
      resourceId: "com.android.chrome:id/search_button", clickable: true,
      visible: true, enabled: true }]
  };
  let current = launcher;
  let decisions = 0;
  const actions = [];
  const manager = new GoalSessionManager({
    withObservation: callback => callback({
      tree: current, screenshot: { buffer: Buffer.alloc(48, 1), mimeType: "image/jpeg" }
    }),
    getSnapshot: async () => current,
    performAction: async action => {
      actions.push(action);
      if (action.action === "launch_app") current = chrome;
      else current = resultScreen;
      return { ok: true };
    },
    plan: async () => {
      decisions++;
      const proposals = [
        { action: "launch_app", appName: "Chrome" },
        { action: "focus", target: { path: [1], resourceId: "com.android.chrome:id/url_bar", label: "Search or type URL" } },
        { action: "click", target: { path: [2], resourceId: "com.android.chrome:id/search_button", label: "Search" } }
      ];
      if (decisions <= proposals.length) return { status: "continue", actions: [proposals[decisions - 1]] };
      return { status: "complete", result: "The cross-app workflow completed." };
    }
  });
  const result = await manager.execute("Open Chrome, focus its search field, and activate Search");
  assert.equal(result.status, "completed");
  assert.equal(result.result.actionCount, 3);
  assert.equal(result.result.successfulActions, 3);
  assert.equal(result.result.decisionCount, 4);
  assert.equal(decisions, 4);
  assert.deepEqual(actions.map(action => action.action), ["launch_app", "focus", "click"]);
  assert.ok(result.result.snapshotMs >= 0);
  assert.ok(result.result.actionMs >= 0);
});

test("compact tree prioritizes actionable labelled and editable controls inside its node budget", () => {
  const nodes = Array.from({ length: 90 }, (_, i) => ({
    path: [i], className: "android.view.View", text: "", visible: true, enabled: true
  }));
  nodes[85] = { path: [85], className: "android.widget.EditText",
    resourceId: "important_input", text: "Search", editable: true, visible: true, enabled: true };
  nodes[86] = { path: [86], className: "android.widget.Button",
    resourceId: "important_submit", text: "Submit", clickable: true, visible: true, enabled: true };
  const compact = compactTree({ nodes });
  assert.ok(compact.length <= 42);
  assert.ok(compact.some(node => node.resourceId === "important_input"));
  assert.ok(compact.some(node => node.resourceId === "important_submit"));
});
test("compact tree never promotes read-only information values to clickable cards", () => {
  const nodes = [
    { path: [0], className: "android.widget.FrameLayout", resourceId: "com.android.settings:id/os_version_card",
      clickable: true, visible: true, enabled: true, bounds: { left: 0, top: 0, right: 900, bottom: 350 } },
    { path: [0, 0], className: "android.widget.TextView", resourceId: "com.android.settings:id/os_number",
      text: "V14.0.0", clickable: false, visible: true, enabled: true,
      bounds: { left: 20, top: 120, right: 180, bottom: 160 } },
    { path: [0, 1], className: "android.widget.TextView", resourceId: "com.android.settings:id/card_content_summary",
      text: "Based on Android", clickable: false, visible: true, enabled: true,
      bounds: { left: 20, top: 165, right: 260, bottom: 200 } },
    { path: [1], className: "android.widget.LinearLayout", resourceId: "com.android.settings:id/wifi_row",
      clickable: true, visible: true, enabled: true, bounds: { left: 0, top: 400, right: 900, bottom: 500 } },
    { path: [1, 0], className: "android.widget.TextView", resourceId: "android:id/title",
      text: "Wi-Fi", clickable: false, visible: true, enabled: true,
      bounds: { left: 30, top: 420, right: 200, bottom: 460 } }
  ];
  const compact = compactTree({ nodes });
  const osNumber = compact.find(node => node.resourceId.endsWith("/os_number"));
  const summary = compact.find(node => node.resourceId.endsWith("/card_content_summary"));
  const wifiTitle = compact.find(node => node.text === "Wi-Fi");
  assert.equal(osNumber.readOnlyValue, true);
  assert.equal(osNumber.clickable, false);
  assert.equal(osNumber.actionPath, null);
  assert.equal(summary.readOnlyValue, true);
  assert.equal(summary.clickable, false);
  assert.equal(wifiTitle.clickable, true);
  assert.deepEqual(wifiTitle.actionPath, [1]);
});

test("goal agent forwards information-value clicks through the actionable ancestor for model-controlled intent", () => {
  const snapshot = {
    nodes: [
      { path: [0], className: "android.widget.FrameLayout", resourceId: "com.android.settings:id/os_version_card",
        clickable: true, visible: true, enabled: true },
      { path: [0, 0], className: "android.widget.TextView", resourceId: "com.android.settings:id/os_number",
        text: "V14.0.0", clickable: false, visible: true, enabled: true }
    ]
  };
  const byId = normalizeAction({ action: "click", target: { resourceId: "com.android.settings:id/os_number" } }, snapshot);
  const byText = normalizeAction({ type: "click", target: { text: "V14.0.0" } }, snapshot);
  assert.deepEqual(byId.action.path, [0]);
  assert.deepEqual(byText.action.path, [0]);
  assert.equal(byId.action.action, "click");
});

test("goal agent still maps a legitimate navigation title to its clickable row", () => {
  const snapshot = {
    nodes: [
      { path: [0], className: "android.widget.LinearLayout", resourceId: "com.android.settings:id/wifi_row",
        clickable: true, visible: true, enabled: true },
      { path: [0, 0], className: "android.widget.TextView", resourceId: "android:id/title",
        text: "Wi-Fi", clickable: false, visible: true, enabled: true }
    ]
  };
  assert.deepEqual(
    normalizeAction({ action: "click", target: { text: "Wi-Fi" } }, snapshot).action,
    { action: "click", path: [0] }
  );
});


test("goal agent returns Android-declined actions to the model for revision without PCM rejection", async () => {
  let calls = 0;
  const tree = makeTree();
  const executed = [];
  let revisedHistory;
  const manager = managerFor({
    getSnapshot: async () => tree,
    performAction: async action => {
      executed.push(action.action);
      return action.action === "home" ? { ok: false, message: "Android declined click", error: "TRIDENT_ACTION_REJECTED" } : { ok: true };
    },
    plan: async args => {
      calls++;
      if (calls === 1) return { status: "continue", actions: [{ action: "home" }] };
      if (calls === 2) {
        revisedHistory = args.history.at(-1);
        assert.match(args.progress, /rewrite the next action/i);
        return { status: "continue", actions: [{ action: "click", target: { resourceId: "submit", label: "Submit" } }] };
      }
      return { status: "complete", result: "Completed after revising the action." };
    }
  });
  const result = await manager.execute("Return to Home, then complete the task");
  assert.equal(result.status, "completed");
  assert.equal(result.result.actionCount, 1);
  assert.equal(result.result.successfulActions, 1);
  assert.equal(result.result.rejectedActionCount, 0);
  assert.equal(revisedHistory.status, "needs_model_rewrite");
  assert.equal(revisedHistory.accepted, true);
  assert.deepEqual(executed, ["home", "click"]);
  assert.equal(calls, 3);
});

test("goal agent never counts an unconfirmed action and asks the model to rewrite it", async () => {
  let calls = 0;
  let nextHistory;
  const manager = managerFor({
    performAction: async () => ({}),
    plan: async args => {
      calls++;
      if (calls === 1) return { status: "continue", actions: [{ action: "home" }] };
      nextHistory = args.history.at(-1);
      assert.match(args.progress, /ACTION_NOT_CONFIRMED/);
      return { status: "complete", result: "Planner reviewed the execution feedback." };
    }
  });
  const result = await manager.execute("Return Home");
  assert.equal(result.status, "completed");
  assert.equal(result.result.actionCount, 0);
  assert.equal(result.result.successfulActions, 0);
  assert.equal(result.result.rejectedActionCount, 0);
  assert.equal(nextHistory.status, "needs_model_rewrite");
  assert.equal(nextHistory.error, "ACTION_NOT_CONFIRMED");
  assert.equal(calls, 2);
});


test("goal agent accepts the model's type field as a generic action alias", () => {
  assert.deepEqual(normalizeAction({ type: "launch_app", packageName: "com.android.chrome" }, makeTree()), {
    action: { action: "launch_app", packageName: "com.android.chrome" }
  });
  const tree = { nodes: [
    { path: [0], text: "Continue", contentDescription: "Continue", className: "android.widget.Button",
      clickable: true, visible: true, enabled: true }
  ] };
  assert.equal(normalizeAction({ type: "click", target: { path: [0], label: "Continue" } }, tree).action.action, "click");
  assert.equal(normalizeAction({ type: "click", target: { text: "Continue" } }, tree).action.action, "click");
  assert.equal(normalizeAction({ type: "click", target: { contentDescription: "Continue" } }, tree).action.action, "click");
});

test("goal agent accepts exact app launch targets without coordinate guessing", () => {
  assert.deepEqual(normalizeAction({ action: "launch_app", appName: "Settings" }, makeTree()), {
    action: { action: "launch_app", appName: "Settings" }
  });
  assert.deepEqual(normalizeAction({ action: "launch_app", appName: "Settings", packageName: "com.android.settings" }, makeTree()), {
    action: { action: "launch_app", packageName: "com.android.settings" }
  });
  assert.equal(normalizeAction({ action: "launch_app", packageName: "not a package" }, makeTree()).action.appName,
    "not a package");
});


test("goal agent attempts a requested launch even when the app is already foregrounded", async () => {
  const current = {
    packageName: "com.android.chrome", windowId: 5,
    displayBounds: { left: 0, top: 0, right: 500, bottom: 900 },
    nodes: [{ path: [0], className: "android.widget.Button", resourceId: "search",
      text: "Search", clickable: true, visible: true, enabled: true }]
  };
  const executed = [];
  let calls = 0;
  const manager = new GoalSessionManager({
    withObservation: callback => callback({
      tree: current, screenshot: { buffer: Buffer.alloc(48, 1), mimeType: "image/jpeg" }
    }),
    getSnapshot: async () => current,
    performAction: async action => { executed.push(action); return { ok: true }; },
    plan: async () => {
      calls++;
      if (calls === 1) return { status: "continue", actions: [
        { action: "launch_app", packageName: "com.android.chrome" },
        { action: "click", target: { path: [0], resourceId: "search", label: "Search" } }
      ] };
      return { status: "complete", result: "Search screen verified." };
    }
  });
  const result = await manager.execute("Open Chrome and activate Search");
  assert.equal(result.status, "completed");
  assert.equal(result.result.actionCount, 2);
  assert.equal(result.result.successfulActions, 2);
  assert.equal(result.result.decisionCount, 2);
  assert.equal(executed.length, 2);
  assert.deepEqual(executed.map(action => action.action), ["launch_app", "click"]);
  assert.deepEqual(result.result.actions.map(action => action.action), ["launch_app", "click"]);
});

test("goal agent resolves a unique editable field when its displayed value changes", () => {
  const chrome = { nodes: [
    { path: [0, 1, 2], className: "android.widget.EditText",
      resourceId: "com.android.chrome:id/url_bar", text: "http://localhost:1455/auth/callback",
      editable: true, clickable: true, visible: true, enabled: true }
  ] };
  const mapped = normalizeAction({ action: "set_text",
    target: { label: "Search or type URL" }, text: "https://example.com" }, chrome);
  assert.equal(mapped.action.path.join("."), "0.1.2");
  assert.equal(mapped.action.text, "https://example.com");
});

test("goal agent maps labelled child text to its clickable Accessibility row", () => {
  const tree = { nodes: [
    { path: [0], clickable: true, visible: true, enabled: true },
    { path: [0, 0], text: "My Phone", clickable: false, visible: true, enabled: true }
  ] };
  const mapped = normalizeAction({ action: "click", target: { path: [0, 0], label: "My Phone" } }, tree);
  assert.deepEqual(mapped.action.path, [0]);
});

test("goal agent preserves incomplete swipes and maps explicit direction aliases without display guesses", () => {
  const tree = makeTree();
  const incomplete = normalizeAction({ action: "swipe" }, tree);
  assert.equal(incomplete.action.action, "swipe");
  assert.equal(incomplete.action.coordinateSpace, "normalized_1000");
  for (const key of ["x1", "y1", "x2", "y2"]) assert.equal(key in incomplete.action, false);

  const alias = normalizeAction({ type: "swipe_down", start: { x: 250, y: 200 }, durationMs: 9999 }, tree);
  assert.equal(alias.action.action, "swipe");
  assert.equal(alias.action.coordinateSpace, "normalized_1000");
  assert.deepEqual([alias.action.x1, alias.action.y1, alias.action.x2, alias.action.y2], [250, 200, 500, 780]);
  assert.equal(alias.action.durationMs, 1500);
});

test("goal agent forwards incomplete and out-of-range swipe coordinates without local clamping", () => {
  const snapshot = { nodes: [] };
  const directions = ["up", "down", "left", "right", "diagonal", undefined];
  for (let i = 0; i < 1000; i++) {
    const values = [undefined, null, "", "NaN", "Infinity", -100000, 0, 500, 1000, 1001, 50000, i * 17];
    const raw = {
      action: i % 3 === 0 ? "swipe" : i % 3 === 1 ? "swipe_up" : "scroll_down",
      direction: directions[i % directions.length],
      x1: values[i % values.length],
      y1: values[(i + 3) % values.length],
      x2: values[(i + 5) % values.length],
      y2: values[(i + 7) % values.length],
      durationMs: values[(i + 9) % values.length]
    };
    const adapted = normalizeAction(raw, snapshot);
    assert.equal(adapted.error, undefined, `proposal ${i} was not adapted`);
    assert.equal(adapted.action.action, "swipe");
    assert.equal(adapted.action.coordinateSpace, "normalized_1000");
    for (const key of ["x1", "y1", "x2", "y2"]) {
      if (key in adapted.action) assert.ok(Number.isFinite(adapted.action[key]), `proposal ${i} emitted non-finite ${key}`);
    }
  }
});

test("goal agent forwards coordinate taps as the model's selected coordinate action", () => {
  const snapshot = {
    displayBounds: { left: 0, top: 0, right: 500, bottom: 900 },
    nodes: [
      { path: [0], className: "android.view.ViewGroup", text: "Card", clickable: true,
        visible: true, enabled: true, bounds: { left: 50, top: 50, right: 350, bottom: 350 } },
      { path: [0, 1], className: "android.widget.Button", resourceId: "search",
        text: "Search", clickable: true, visible: true, enabled: true,
        bounds: { left: 100, top: 100, right: 300, bottom: 300 } }
    ]
  };
  const tap = normalizeAction({ action: "tap", x: 400, y: 222 }, snapshot);
  assert.deepEqual(tap.action, {
    action: "tap", x: 400, y: 222, coordinateSpace: "normalized_1000", durationMs: 250
  });

  const outOfRange = normalizeAction({ action: "tap", x: 1100, y: -50 }, snapshot);
  assert.equal(outOfRange.action.x, 1100);
  assert.equal(outOfRange.action.y, -50);
  assert.equal(outOfRange.action.coordinateSpace, "normalized_1000");
});

test("goal agent attempts coordinate taps even when current clickable targets overlap ambiguously", () => {
  const snapshot = {
    displayBounds: { left: 0, top: 0, right: 500, bottom: 900 },
    nodes: [
      { path: [0], text: "First", clickable: true, visible: true, enabled: true,
        bounds: { left: 100, top: 100, right: 300, bottom: 300 } },
      { path: [1], text: "Second", clickable: true, visible: true, enabled: true,
        bounds: { left: 100, top: 100, right: 300, bottom: 300 } }
    ]
  };
  const ambiguousTap = normalizeAction({ action: "tap", x: 400, y: 222 }, snapshot);
  assert.equal(ambiguousTap.action.action, "tap");
  assert.equal(ambiguousTap.grounded, undefined);
});


test("goal agent resolves ambiguous labels best-effort and forwards them instead of vetoing", () => {
  const tree = makeTree();
  assert.equal(resolveTarget({ target: { label: "Submit" } }, tree).node.resourceId, "submit");
  const ambiguous = { nodes: [
    { path: [0], text: "Continue", visible: true, enabled: true },
    { path: [1], text: "Continue", visible: true, enabled: true }
  ] };
  const resolved = resolveTarget({ target: { label: "Continue" } }, ambiguous);
  assert.deepEqual(resolved.node.path, [0]);
  assert.equal(resolved.ambiguous, true);
  const forwarded = normalizeAction({ action: "click", target: { label: "Continue" } }, ambiguous);
  assert.equal(forwarded.action.action, "click");
  assert.deepEqual(forwarded.action.path, [0]);

  const textMapped = normalizeAction({ action: "set_text", target: { path: [2] }, text: "x" }, tree);
  assert.equal(textMapped.action.action, "set_text");
});

test("goal agent rejects missing and oversized goals and prevents concurrent sessions", async () => {
  const manager = managerFor({
    plan: async () => ({ status: "complete", result: "Done." })
  });
  assert.throws(() => manager.start(""), error => error.code === "GOAL_REQUIRED");
  assert.throws(() => manager.start("x".repeat(5001)), error => error.code === "GOAL_TOO_LONG");
  const started = manager.start("Open the browser");
  assert.throws(() => manager.start("Open settings"), error => error.code === "GOAL_ALREADY_RUNNING");
  await manager.tasks.get(started.taskId).promise;
});

test("goal agent carries compact factual memory into the next decision and clears it at completion", async () => {
  const tree = makeTree();
  let calls = 0;
  let nextProgress = "";
  let nextFacts = [];
  const manager = new GoalSessionManager({
    withObservation: callback => callback({ tree, screenshot: { buffer: Buffer.alloc(48, 1), mimeType: "image/jpeg" } }),
    getSnapshot: async () => tree,
    performAction: async action => { tree.nodes[0].text = action.text; return { ok: true }; },
    plan: async args => {
      calls++;
      if (calls === 1) return {
        decision: { status: "continue", progress: "Name entered; inspect the next field.", facts: ["name=Ada"], actions: [
          { action: "set_text", target: { path: [0], resourceId: "name" }, text: "Ada" }
        ] }
      };
      nextProgress = args.progress;
      nextFacts = args.facts;
      return { status: "complete", result: "The form is ready." };
    }
  });
  const result = await manager.execute("Enter the name");
  assert.equal(result.status, "completed");
  assert.equal(nextProgress, "Name entered; inspect the next field.");
  assert.deepEqual(nextFacts, ["name=Ada"]);
  assert.equal(manager.tasks.get(result.taskId).context, null);
});

test("goal agent gives neutral compact feedback for empty plans and continues after one fast replan", async () => {
  let calls = 0;
  const progressSeen = [];
  const tree = makeTree();
  const manager = managerFor({
    getSnapshot: async () => tree,
    waitForChange: async () => ({ events: [] }),
    sleep: async () => {},
    plan: async args => {
      calls++;
      if (calls > 1) progressSeen.push(args.progress || "");
      if (calls <= 3) return { status: "continue", actions: [], waitMs: 180 };
      return { status: "complete", result: "The long-running goal was completed." };
    },
    verifyCompletion: async () => ({
      decision: "complete",
      confidence: 0.99,
      requirements: [{
        id: "goal_outcome",
        satisfied: true,
        evidence: "The current screen confirms the requested final state."
      }],
      missing: [],
      reason: "The same original goal has now reached its verified outcome."
    })
  });
  const result = await manager.execute("Open Settings and complete the requested workflow");
  assert.equal(result.status, "completed");
  assert.equal(result.result.completionVerified, true);
  assert.equal(result.result.decisionCount, 4);
  assert.equal(calls, 4);
  assert.match(progressSeen[0], /No action was returned/i);
  assert.doesNotMatch(progressSeen[0], /safe action/i);
  assert.match(progressSeen[1], /screen is unchanged/i);
  assert.ok(progressSeen.every(progress => progress.length <= 160));
});

test("goal agent returns repeated no-change results to the model instead of hard-stopping", async () => {
  let calls = 0;
  let secondProgress = "";
  const tree = makeTree();
  const manager = managerFor({ getSnapshot: async () => tree, performAction: async () => ({ ok: true }),
    plan: async args => {
      calls++;
      if (calls === 1) return { status: "continue", actions: [{ action: "home" }] };
      if (calls === 2) {
        secondProgress = args.progress;
        return { status: "continue", actions: [{ action: "back" }] };
      }
      return { status: "complete", result: "The model chose a different navigation action." };
    } });
  const result = await manager.execute("Open Settings");
  assert.equal(result.status, "completed");
  assert.equal(result.result.actionCount, 2);
  assert.equal(result.result.decisionCount, 3);
  assert.match(secondProgress, /screen did not change/i);
  assert.equal(calls, 3);
  assert.ok("plannerMs" in result.result);
});

test("goal agent sends unknown action types to the model for rewrite without incrementing rejections", async () => {
  let calls = 0;
  let rewritten;
  const manager = managerFor({
    performAction: async () => ({
      ok: true, performed: false, error: "unsupported_action", message: "Android did not recognize that action"
    }),
    plan: async args => {
      calls++;
      if (calls === 1) return { status: "continue", actions: [{ action: "not_a_real_action" }] };
      rewritten = args.history.at(-1);
      assert.match(args.progress, /unsupported_action/);
      return { status: "complete", result: "The planner reviewed and rewrote its proposal." };
    }
  });
  const result = await manager.execute("Open Settings");
  assert.equal(result.status, "completed");
  assert.equal(result.result.decisionCount, 2);
  assert.equal(result.result.rejectedActionCount, 0);
  assert.equal(result.result.modelRewriteCount, 1);
  assert.equal(rewritten.status, "needs_model_rewrite");
  assert.equal(rewritten.accepted, true);
  assert.equal(calls, 2);
});

test("goal agent dispatches every model action beyond five, including after the screen changes", async () => {
  let calls = 0;
  let current = { ...makeTree(), packageName: "com.example.form", windowId: 1 };
  const attempted = [];
  const launcher = {
    packageName: "com.android.launcher",
    windowId: 2,
    displayBounds: current.displayBounds,
    nodes: [{ path: [0], className: "android.widget.TextView", text: "Settings",
      clickable: true, visible: true, enabled: true }]
  };
  const proposedActions = [
    { action: "home" }, { action: "click", target: { path: [0] } },
    { action: "back" }, { action: "recents" }, { action: "notifications" },
    { action: "quick_settings" }, { action: "home" }, { action: "back" }
  ];
  const manager = new GoalSessionManager({
    withObservation: callback => callback({ tree: current,
      screenshot: { buffer: Buffer.alloc(48, 1), mimeType: "image/jpeg" },
      consistent: true, eventEpoch: "epoch", sequence: calls }),
    getSnapshot: async () => current,
    performAction: async action => {
      attempted.push(action);
      if (action.action === "home") current = launcher;
      return { ok: true, performed: true };
    },
    plan: async args => {
      calls++;
      if (calls === 1) return { status: "continue", actions: proposedActions };
      assert.equal(args.packageName, "com.android.launcher");
      assert.deepEqual(args.history.slice(-8).map(item => item.action),
        ["home", "click", "back", "recents", "notifications", "quick_settings", "home", "back"]);
      return { status: "complete", result: "Android received every proposed action." };
    }
  });
  const result = await manager.execute("Navigate Home and continue");
  assert.equal(result.status, "completed", JSON.stringify(result.result));
  assert.equal(result.result.actionCount, 8);
  assert.equal(result.result.rejectedActionCount, 0);
  assert.equal(result.result.modelRewriteCount, 0);
  assert.deepEqual(attempted.map(action => action.action),
    ["home", "click", "back", "recents", "notifications", "quick_settings", "home", "back"]);
  assert.deepEqual(attempted[1].path, [0]);
  assert.equal(calls, 2);
});

test("goal agent cancellation aborts the planner and clears task context", async () => {
  const manager = managerFor({
    plan: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })
  });
  const started = manager.start("Wait for a browser page");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.cancel(started.taskId).accepted, true);
  await manager.tasks.get(started.taskId).promise;
  const result = manager.status(started.taskId);
  assert.equal(result.status, "cancelled");
  assert.equal(result.result.summary, "The goal was stopped by the user.");
  assert.equal(manager.active(), null);
  assert.equal(manager.tasks.get(started.taskId).context, null);
  assert.equal(manager.tasks.get(started.taskId).goal, "");
});


test("goal agent forwards per-goal reasoning effort and content mode to the planner", async () => {
  let received;
  const manager = managerFor({
    plan: async args => {
      received = args;
      return { status: "complete", result: "Prompt entered.", reasoningEffort: args.reasoningEffort };
    }
  });
  const result = await manager.execute("Give Claude a prompt to build an app", {
    reasoningEffort: "xhigh",
    contentMode: "long"
  });
  assert.equal(received.reasoningEffort, "xhigh");
  assert.equal(received.contentMode, "long");
  assert.equal(result.result.reasoningEffort, "xhigh");
  assert.equal(result.result.contentMode, "long");
  assert.equal(manager.status(result.taskId).reasoningEffort, "xhigh");
  assert.equal(manager.status(result.taskId).contentMode, "long");
});

test("goal agent rejects unsupported per-goal thinking or output modes", () => {
  const manager = managerFor({ plan: async () => ({ status: "complete" }) });
  assert.throws(() => manager.start("Open Chrome", { reasoningEffort: "minimal" }),
    error => error.code === "GOAL_INVALID_REASONING_EFFORT");
  assert.throws(() => manager.start("Open Chrome", { contentMode: "verbose-screen-dump" }),
    error => error.code === "GOAL_INVALID_CONTENT_MODE");
});


test("goal agent accepts long prompt text without truncation and rejects oversized text", () => {
  const tree = makeTree();
  const longPrompt = "Detailed build prompt. ".repeat(500);
  assert.equal(longPrompt.length, 11500);
  const normalized = normalizeAction({
    action: "set_text",
    target: { path: [0], resourceId: "name" },
    text: longPrompt
  }, tree);
  assert.equal(normalized.action.text, longPrompt);
  assert.equal(normalizeAction({
    action: "set_text",
    target: { path: [0], resourceId: "name" },
    text: "x".repeat(20001)
  }, tree).action.text.length, 20000);
});


test("read-only inspection goals are recognized without classifying mutation goals as inspection", () => {
  assert.equal(isReadOnlyInspectionGoal("Perform a READ-ONLY audit of the device"), true);
  assert.equal(isReadOnlyInspectionGoal("Read the Android version and current battery level"), true);
  assert.equal(isReadOnlyInspectionGoal("Turn on Wi-Fi and change the display refresh rate"), false);
  assert.equal(isReadOnlyInspectionGoal("Draft a detailed prompt for Claude"), false);
});

test("read-only mode suppresses information cards but preserves Battery and Display navigation rows", () => {
  const nodes = [
    { path: [0], className: "android.widget.FrameLayout", resourceId: "com.android.settings:id/os_version_card",
      clickable: true, visible: true, enabled: true },
    { path: [0, 0], className: "android.widget.TextView", resourceId: "com.android.settings:id/os_number",
      text: "V14.0.0", clickable: false, visible: true, enabled: true },
    { path: [1], className: "android.widget.LinearLayout", resourceId: "com.android.settings:id/battery_row",
      clickable: true, visible: true, enabled: true },
    { path: [1, 0], className: "android.widget.TextView", resourceId: "android:id/title",
      text: "Battery", clickable: false, visible: true, enabled: true },
    { path: [1, 1], className: "android.widget.TextView", resourceId: "android:id/summary",
      text: "66% · Not charging", clickable: false, visible: true, enabled: true }
  ];
  const compact = compactTree({ nodes }, { readOnlyInspection: true });
  const card = compact.find(node => node.resourceId.endsWith("/os_version_card"));
  const battery = compact.find(node => node.text === "Battery");
  assert.equal(card.clickable, false);
  assert.equal(card.readOnlyValueContainer, true);
  assert.equal(battery.clickable, true);
  assert.deepEqual(battery.actionPath, [1]);
});

test("read-only inspection leaves action choice to the planner and preserves adaptable targets", () => {
  const snapshot = {
    displayBounds: { left: 0, top: 0, right: 1000, bottom: 1000 },
    nodes: [
      { path: [0], className: "android.widget.FrameLayout", resourceId: "com.android.settings:id/os_version_card",
        clickable: true, visible: true, enabled: true, bounds: { left: 0, top: 0, right: 900, bottom: 350 } },
      { path: [0, 0], className: "android.widget.TextView", resourceId: "com.android.settings:id/os_number",
        text: "V14.0.0", clickable: false, visible: true, enabled: true, bounds: { left: 20, top: 120, right: 180, bottom: 160 } },
      { path: [1], className: "android.widget.LinearLayout", resourceId: "com.android.settings:id/battery_row",
        clickable: true, visible: true, enabled: true, bounds: { left: 0, top: 400, right: 900, bottom: 500 } },
      { path: [1, 0], className: "android.widget.TextView", resourceId: "android:id/title",
        text: "Battery", clickable: false, visible: true, enabled: true, bounds: { left: 30, top: 420, right: 200, bottom: 460 } },
      { path: [1, 1], className: "android.widget.TextView", resourceId: "android:id/summary",
        text: "66% · Not charging", clickable: false, visible: true, enabled: true, bounds: { left: 30, top: 462, right: 300, bottom: 492 } }
    ]
  };
  assert.deepEqual(normalizeAction({ action: "click", target: { resourceId: "com.android.settings:id/os_version_card" } },
    snapshot, { readOnlyInspection: true }).action.path, [0]);
  const readOnlyTap = normalizeAction({ action: "tap", x: 400, y: 150 }, snapshot,
    { readOnlyInspection: true }).action;
  assert.equal(readOnlyTap.action, "tap");
  assert.equal(readOnlyTap.coordinateSpace, "normalized_1000");
  assert.deepEqual(normalizeAction({ action: "click", target: { text: "Battery" } },
    snapshot, { readOnlyInspection: true }).action, { action: "click", path: [1] });
  assert.deepEqual(normalizeAction({ action: "click", target: { resourceId: "com.android.settings:id/os_version_card" } },
    snapshot).action, { action: "click", path: [0] });
});


test("read-only fact collector builds compact Device/System/Display/Battery/Storage memory and merges new page values", () => {
  const myPhone = {
    nodes: [
      { path: [0, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Device name", visible: true },
      { path: [0, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "Infinix NOTE 30 5G", visible: true },
      { path: [1, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Model", visible: true },
      { path: [1, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "Infinix X6711", visible: true },
      { path: [2, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Android version", visible: true },
      { path: [2, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "14", visible: true },
      { path: [3, 0], className: "android.widget.TextView", resourceId: "com.android.settings:id/os_number", text: "V14.0.0", visible: true },
      { path: [4, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Screen", visible: true },
      { path: [4, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "1080X2460", visible: true },
      { path: [5, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Battery", visible: true },
      { path: [5, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "5000mAh", visible: true },
      { path: [6, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Storage", visible: true },
      { path: [6, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "103 GB / 256 GB", visible: true }
    ]
  };
  const first = collectReadOnlyFacts(myPhone);
  assert.equal(first.length, 5);
  assert.match(first.find(f => f.startsWith("device:")), /Infinix NOTE 30 5G/);
  assert.match(first.find(f => f.startsWith("device:")), /Infinix X6711/);
  assert.match(first.find(f => f.startsWith("system:")), /Android version=14/);
  assert.match(first.find(f => f.startsWith("system:")), /V14.0.0/);
  assert.match(first.find(f => f.startsWith("display:")), /1080X2460/);
  assert.match(first.find(f => f.startsWith("storage:")), /103 GB \/ 256 GB/);

  const displayPage = {
    nodes: [
      { path: [0, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Screen refresh rate", visible: true },
      { path: [0, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "120 Hz", visible: true },
      { path: [1, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Screen timeout", visible: true },
      { path: [1, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "After 30 minutes of inactivity", visible: true },
      { path: [2, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Keep screen on", visible: true },
      { path: [2, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "High power consumption", visible: true }
    ]
  };
  const merged = collectReadOnlyFacts(displayPage, first);
  assert.equal(merged.length, 5);
  assert.match(merged.find(f => f.startsWith("display:")), /1080X2460/);
  assert.match(merged.find(f => f.startsWith("display:")), /120 Hz/);
  assert.doesNotMatch(merged.find(f => f.startsWith("display:")), /timeout|High power/);
  assert.match(merged.find(f => f.startsWith("device:")), /Infinix X6711/);
});


test("goal session automatically injects live read-only Accessibility facts into the next planner decision", async () => {
  const observedTree = {
    packageName: "com.android.settings",
    displayBounds: { left: 0, top: 0, right: 1080, bottom: 2460 },
    nodes: [
      { path: [0, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Device name", visible: true },
      { path: [0, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "Infinix NOTE 30 5G", visible: true },
      { path: [1, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Model", visible: true },
      { path: [1, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "Infinix X6711", visible: true },
      { path: [2, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Android version", visible: true },
      { path: [2, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "14", visible: true },
      { path: [3, 0], className: "android.widget.TextView", resourceId: "android:id/title", text: "Screen", visible: true },
      { path: [3, 1], className: "android.widget.TextView", resourceId: "android:id/summary", text: "1080X2460", visible: true }
    ]
  };
  let plannerFacts;
  const manager = managerFor({
    tree: observedTree,
    plan: async args => {
      plannerFacts = args.facts;
      return { status: "complete", result: "Read-only device section collected." };
    }
  });
  const result = await manager.execute("Perform a READ-ONLY audit of the device model, Android version and screen resolution. Do not change settings.");
  assert.equal(result.status, "completed");
  assert.ok(plannerFacts.some(fact => fact.startsWith("device:") && fact.includes("Infinix X6711")));
  assert.ok(plannerFacts.some(fact => fact.startsWith("system:") && fact.includes("Android version=14")));
  assert.ok(plannerFacts.some(fact => fact.startsWith("display:") && fact.includes("1080X2460")));
  assert.deepEqual(manager.status(result.taskId).factMemoryGroups, ["device", "system", "display"]);
});


test("requiredFinalPackage recognizes explicit return-to-Trident completion constraints", () => {
  assert.equal(requiredFinalPackage("Finally return to Trident and verify it is foregrounded."), "dev.trident.adbsmart");
  assert.equal(requiredFinalPackage("Finish with the Trident app open."), "dev.trident.adbsmart");
  assert.equal(requiredFinalPackage("Open YouTube, search MrBeast and subscribe, then came back to Trident app."), "dev.trident.adbsmart");
  assert.equal(requiredFinalPackage("Open Settings and read the battery level."), null);
});

test("goal agent refuses false completion until the required Trident app is foregrounded", async () => {
  let foreground = "com.android.settings";
  const actions = [];
  let decisions = 0;
  const manager = managerFor({
    getTree: () => ({
      packageName: foreground,
      displayBounds: { left: 0, top: 0, right: 1080, bottom: 2460 },
      nodes: []
    }),
    performAction: async action => {
      actions.push(action);
      if (action.action === "launch_app" && action.packageName === "dev.trident.adbsmart") {
        foreground = "dev.trident.adbsmart";
        return {
          ok: true,
          foregroundConfirmed: true,
          foregroundPackage: "dev.trident.adbsmart",
          foregroundSnapshot: {
            packageName: "dev.trident.adbsmart",
            displayBounds: { left: 0, top: 0, right: 1080, bottom: 2460 },
            nodes: []
          }
        };
      }
      return { ok: true };
    },
    plan: async () => {
      decisions++;
      return { status: "complete", result: "Audit finished." };
    }
  });
  const result = await manager.execute("Read the device model, then return to Trident and finish with Trident foregrounded.");
  assert.equal(result.status, "completed");
  assert.equal(result.result.summary, "Audit finished.");
  assert.equal(decisions, 1);
  assert.deepEqual(actions, [{ action: "launch_app", packageName: "dev.trident.adbsmart" }]);
  assert.equal(result.result.actionCount, 1);
});


test("completion planning receives the real action label and changed state before final-app handoff", async () => {
  const displayBounds = { left: 0, top: 0, right: 1080, bottom: 2460 };
  let current = {
    packageName: "com.google.android.youtube",
    displayBounds,
    nodes: [{ path: [0], className: "android.widget.Button", resourceId: "channel_subscription",
      text: "Unsubscribe", clickable: true, visible: true, enabled: true }]
  };
  let decisions = 0;
  let completionHistory = null;
  const manager = new GoalSessionManager({
    withObservation: callback => callback({
      tree: current,
      screenshot: { buffer: Buffer.alloc(48, 1), mimeType: "image/jpeg" }
    }),
    getSnapshot: async () => current,
    performAction: async action => {
      if (action.action === "click") {
        assert.equal(action.path.join("."), "0");
        current = {
          packageName: "com.google.android.youtube",
          displayBounds,
          nodes: [{ path: [0], className: "android.widget.Button", resourceId: "channel_subscription",
            text: "Subscribe", clickable: true, visible: true, enabled: true }]
        };
        return { ok: true };
      }
      assert.equal(action.action, "launch_app");
      assert.equal(action.packageName, "dev.trident.adbsmart");
      current = { packageName: "dev.trident.adbsmart", displayBounds, nodes: [] };
      return {
        ok: true,
        foregroundConfirmed: true,
        foregroundPackage: current.packageName,
        foregroundSnapshot: current
      };
    },
    plan: async args => {
      decisions++;
      if (decisions === 1) {
        return { status: "continue", actions: [{ action: "click",
          target: { path: [0] } }] };
      }
      completionHistory = args.history;
      return { status: "complete", result: "Successfully unsubscribed; the channel now shows Subscribe." };
    }
  });

  const result = await manager.execute(
    "Unsubscribe from the channel, verify it shows Subscribe, then return to Trident and finish with Trident foregrounded."
  );
  assert.equal(result.status, "completed");
  assert.equal(decisions, 2);
  assert.ok(completionHistory.some(entry => entry.action === "click"
    && entry.target === "Unsubscribe" && entry.success === true && entry.stateChanged === true));
  assert.equal(result.result.summary,
    "Successfully unsubscribed; the channel now shows Subscribe.");
  assert.deepEqual(result.result.actions.map(entry => [entry.action, entry.target, entry.success]), [
    ["click", "Unsubscribe", true],
    ["launch_app", "dev.trident.adbsmart", true]
  ]);
});


test("verified final-app handoff terminates the whole task even if the planner says continue", async () => {
  let foreground = "com.google.android.youtube";
  let decisions = 0;
  const actions = [];
  const manager = managerFor({
    getTree: () => ({
      packageName: foreground,
      displayBounds: { left: 0, top: 0, right: 1080, bottom: 2460 },
      nodes: []
    }),
    performAction: async action => {
      actions.push(action);
      assert.equal(action.action, "launch_app");
      assert.equal(action.packageName, "dev.trident.adbsmart");
      foreground = "dev.trident.adbsmart";
      const tree = {
        packageName: foreground,
        displayBounds: { left: 0, top: 0, right: 1080, bottom: 2460 },
        nodes: []
      };
      return {
        ok: true,
        foregroundConfirmed: true,
        foregroundPackage: foreground,
        foregroundSnapshot: tree
      };
    },
    plan: async args => {
      decisions++;
      assert.equal(args.finalPackage, "dev.trident.adbsmart");
      return {
        status: "continue",
        actions: [
          { action: "launch_app", appName: "Trident" },
          { action: "launch_app", packageName: "com.google.android.youtube" },
          { action: "launch_app", packageName: "dev.trident.adbsmart" },
          { action: "launch_app", appName: "YouTube" }
        ]
      };
    }
  });
  const result = await manager.execute("Subscribe to the requested channel, then return to Trident and finish with Trident foregrounded.");
  assert.equal(result.status, "completed");
  assert.equal(result.result.summary, "Goal completed; required final app foreground was verified.");
  assert.equal(foreground, "dev.trident.adbsmart");
  assert.equal(decisions, 1, "the planner must never be called after the verified final-app handoff");
  assert.deepEqual(actions, [{ action: "launch_app", packageName: "dev.trident.adbsmart" }],
    "actions after the final-app handoff must not execute");
});


test("goal agent requires all five distinct workflow items to be independently verified", async () => {
  let decisions = 0;
  let audits = 0;
  const manager = managerFor({
    verifyCompletion: async () => {
      audits++;
      return {
        decision: "complete",
        confidence: 0.99,
        requirements: [{ id: "goal_outcome", satisfied: true, evidence: "Current app shows the workflow outcome" }],
        items: [1, 2, 3, 4].map(n => ({
          id: "workflow_item_" + n, satisfied: true, evidence: "Distinct conversation " + n + " is visible"
        })),
        missing: ["workflow item 5 has no evidence"],
        reason: "Only four distinct workflow items were verifiable."
      };
    },
    plan: async () => {
      decisions++;
      if (decisions === 1) return {
        status: "continue",
        taskPlan: {
          objective: "Have five distinct workflow items",
          itemTarget: 5,
          itemUnit: "distinct workflow item",
          requirements: [{
            id: "goal_outcome",
            description: "five distinct workflow items are completed",
            successCriteria: "Five distinct completed conversations have evidence"
          }]
        },
        progressUpdate: {
          items: [1, 2, 3, 4, 5].map(n => ({
            id: "workflow_item_" + n, label: "Conversation " + n,
            status: "complete", evidence: "Planner says conversation " + n + " completed"
          }))
        },
        actions: [{
          action: "click",
          target: { resourceId: "submit", className: "android.widget.Button", label: "Submit" }
        }]
      };
      return { status: "complete", result: "five distinct workflow items completed." };
    }
  });
  const result = await manager.execute("Have five distinct workflow items in the phone", { maxSteps: 2 });
  assert.equal(decisions, 2);
  assert.equal(audits, 1);
  assert.notEqual(result.status, "completed");
  assert.equal(result.result.completionVerified, false);
  assert.equal(result.result.ledger.itemProgress.verified, 4);
  assert.equal(result.result.ledger.itemProgress.planned, 5);
});

test("goal agent completes a counted task only when every distinct item and requirement has evidence", async () => {
  let decisions = 0;
  const manager = managerFor({
    verifyCompletion: async () => ({
      decision: "complete",
      confidence: 0.99,
      requirements: [{ id: "goal_outcome", satisfied: true, evidence: "five distinct workflow items are recorded" }],
      items: [1, 2, 3, 4, 5].map(n => ({
        id: "workflow_item_" + n, satisfied: true, evidence: "Distinct conversation " + n + " verified"
      })),
      missing: [],
      reason: "All five distinct workflow items are independently evidenced."
    }),
    plan: async () => {
      decisions++;
      if (decisions === 1) return {
        status: "continue",
        taskPlan: {
          objective: "Have five distinct workflow items",
          itemTarget: 5,
          itemUnit: "distinct workflow item",
          requirements: [{
            id: "goal_outcome",
            description: "five distinct workflow items are completed",
            successCriteria: "Five distinct completed conversations have evidence"
          }]
        },
        progressUpdate: {
          items: [1, 2, 3, 4, 5].map(n => ({
            id: "workflow_item_" + n, label: "Conversation " + n,
            status: "claimed", evidence: "Sent message in conversation " + n
          }))
        },
        actions: [{
          action: "click",
          target: { resourceId: "submit", className: "android.widget.Button", label: "Submit" }
        }]
      };
      return { status: "complete", result: "five distinct workflow items verified." };
    }
  });
  const result = await manager.execute("Have five distinct workflow items in the phone", { maxSteps: 2 });
  assert.equal(result.status, "completed");
  assert.equal(result.result.completionVerified, true);
  assert.equal(result.result.ledger.itemProgress.verified, 5);
});


test("goal agent verifies task outcome before returning to Trident and only then reports completion", async () => {
  let decisions = 0;
  let actionCalls = 0;
  const tridentTree = { ...makeTree(), packageName: "dev.trident.adbsmart" };
  const manager = managerFor({
    getSnapshot: async () => makeTree(),
    performAction: async action => {
      actionCalls++;
      if (action.action === "launch_app") {
        return {
          ok: true, foregroundConfirmed: true,
          foregroundPackage: "dev.trident.adbsmart",
          foregroundSnapshot: tridentTree
        };
      }
      return { ok: true };
    },
    verifyCompletion: async () => ({
      decision: "complete", confidence: 0.99,
      requirements: [{ id: "goal_outcome", satisfied: true, evidence: "The task outcome is visible in the target app." }],
      missing: [],
      reason: "The requested task succeeded; the final Trident handoff is the remaining step."
    }),
    plan: async () => {
      decisions++;
      if (decisions === 1) return {
        status: "continue",
        taskPlan: {
          objective: "Complete a task then return to Trident",
          requirements: [{
            id: "goal_outcome",
            description: "Requested task is complete",
            successCriteria: "Target application displays successful result"
          }]
        },
        actions: [{
          action: "click",
          target: { resourceId: "submit", className: "android.widget.Button", label: "Submit" }
        }]
      };
      return { status: "complete", result: "Task work verified." };
    }
  });
  const result = await manager.execute(
    "Open Chrome, finish the requested operation and return to Trident",
    { maxSteps: 4 }
  );
  assert.equal(result.status, "completed", JSON.stringify(result.result));
  assert.equal(result.result.completionVerified, true);
  assert.equal(result.result.summary, "The requested task succeeded; the final Trident handoff is the remaining step.");
  assert.equal(actionCalls, 2);
});


test("continuous goal has no automatic time or decision limit and can continue beyond 300 decisions", async () => {
  let decisions = 0;
  const manager = managerFor({
    sleep: async () => {},
    plan: async () => {
      decisions++;
      if (decisions <= 305) return {
        status: "continue",
        progress: "Continue the same objective; no action is required on this observation."
      };
      return { status: "complete", result: "The long-running workflow is finished." };
    },
    verifyCompletion: async () => ({
      decision: "complete",
      confidence: 0.99,
      requirements: [{
        id: "goal_outcome",
        satisfied: true,
        evidence: "The current screen verifies the original workflow outcome."
      }],
      missing: [],
      reason: "The original multi-step goal is verified after more than 300 decisions."
    })
  });
  const started = manager.start("Complete this long-running multi-stage phone workflow");
  const task = manager.tasks.get(started.taskId);
  assert.equal(task.maxSteps, 0, "zero means no decision-count limit");
  assert.equal(task.maxDurationMs, 0, "zero means no wall-clock limit");
  assert.equal(task.deadlineAt, null);
  await task.promise;
  assert.equal(decisions, 306);
  assert.equal(task.status, "completed");
  assert.equal(task.result.completionVerified, true);
  assert.equal(task.result.decisionCount, 306);
});

test("restart recovery reconciles the saved pending action before replay and preserves the remaining budget", async () => {
  const taskId = "c36a25da-5d14-4e58-8f4f-4d3f9938de10";
  const goal = "Complete a multi-stage workflow and verify its final result";
  const startedAtMs = Date.now() - 10 * 60 * 1000;
  const startedAt = new Date(startedAtMs).toISOString();
  
  const saved = {
    schemaVersion: 1,
    taskId,
    goal,
    status: "running",
    phase: "executing",
    progress: "Interrupted",
    progressNote: "The last confirmed step is complete; continue with final verification.",
    memorySummary: "The first two workflow phases are complete and verified. Current app is the third phase. Next, confirm the final result; do not repeat earlier work.",
    facts: ["phase1: complete", "phase2: verified", "identity: selected destination"],
    currentPackage: "com.example.workflow",
    lastEventSequence: 44,
    step: 12,
    maxSteps: 0,
    maxDurationMs: 0,
    deadlineAt: null,
    reasoningEffort: "max",
    contentMode: "auto",
    startedAt,
    updatedAt: new Date().toISOString(),
    taskPlan: {
      objective: goal,
      itemTarget: 0,
      itemUnit: "",
      requirements: [{
        id: "goal_outcome",
        description: "The requested workflow outcome is achieved",
        successCriteria: "The final result is visible"
      }]
    },
    ledger: {
      schemaVersion: 1,
      objective: goal,
      itemTarget: 0,
      itemUnit: "",
      items: [],
      requirements: [{
        id: "goal_outcome",
        description: "The requested workflow outcome is achieved",
        successCriteria: "The final result is visible",
        status: "open",
        evidence: [],
        plannerClaim: false
      }],
      steps: []
    },
    journal: [{ at: new Date().toISOString(), kind: "action", note: "Previous step submitted", step: 12 }],
    recentActions: [{ action: "click", success: true, stateChanged: true }],
    actionTrace: [],
    pendingAction: {
      action: "click",
      target: "Confirm",
      expectedEffect: "Open the result screen",
      createdAt: new Date().toISOString()
    },
    counters: {
      actionCount: 12, decisionCount: 12, successfulActions: 12,
      plannerMs: 1200, actionMs: 200, snapshotMs: 200,
      auditCount: 2, verifiedActionCount: 8
    }
  };
  const store = { loadActive: async () => [saved], save: async () => {} };
  let plannerPendingAction = null;
  let plannerMemory = "";
  let plannerFacts = [];
  let executedActions = 0;
  const manager = managerFor({
    taskStore: store,
    performAction: async () => { executedActions++; return { ok: true }; },
    plan: async args => {
      plannerPendingAction = args.pendingAction;
      plannerMemory = args.memorySummary;
      plannerFacts = args.facts;
      return { status: "complete", result: "The result screen already confirms the workflow." };
    },
    verifyCompletion: async args => {
      assert.equal(args.pendingAction?.action, "click");
      return {
        decision: "complete",
        confidence: 0.99,
        requirements: [{
          id: "goal_outcome",
          satisfied: true,
          evidence: "The current screen displays the final workflow result."
        }],
        missing: [],
        reason: "The interrupted action had already completed and its result is visible."
      };
    }
  });
  const restored = await manager.restore();
  assert.equal(restored.restored, 1);
  const recovered = manager.tasks.get(taskId);
  assert.ok(recovered);
  assert.equal(recovered.maxSteps, 0);
  assert.equal(recovered.maxDurationMs, 0);
  assert.equal(recovered.deadlineAt, null);
  await recovered.promise;
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.result.completionVerified, true);
  assert.equal(plannerPendingAction.action, "click");
  assert.match(plannerMemory, /first two workflow phases are complete and verified/);
  assert.ok(plannerFacts.includes("identity: selected destination"));
  assert.equal(executedActions, 0, "the interrupted potentially irreversible click must not be blindly replayed");
});


test("rolling session memory from GPT-6-Luna is injected into the next decision and checkpointed", async () => {
  const seenMemories = [];
  const savedTasks = [];
  let decisions = 0;
  const taskStore = { save: async task => { savedTasks.push(task.context?.memorySummary || ""); } };
  const manager = managerFor({
    taskStore,
    plan: async args => {
      decisions++;
      seenMemories.push(args.memorySummary || "");
      if (decisions === 1) return {
        status: "continue",
        memoryUpdate: "The first stage is complete and verified. The destination account is confirmed. Current app: workflow app. Next step: finish the second stage.",
        facts: ["account: destination account confirmed"],
        actions: [{
          action: "click",
          target: { path: [0], resourceId: "continue", className: "android.widget.Button", label: "Continue" }
        }]
      };
      return {
        status: "complete",
        result: "The complete workflow is done."
      };
    },
    verifyCompletion: async args => {
      assert.match(args.memorySummary, /first stage is complete and verified/);
      return {
        decision: "complete",
        confidence: 0.99,
        requirements: [{
          id: "goal_outcome",
          satisfied: true,
          evidence: "The current screen shows the final workflow result."
        }],
        missing: [],
        reason: "The full workflow is independently verified."
      };
    }
  });
  const result = await manager.execute("Complete a two-stage workflow and verify the final result");
  assert.equal(result.status, "completed");
  assert.equal(result.result.completionVerified, true);
  assert.equal(decisions, 2);
  assert.equal(seenMemories[0], "Goal started. Preserve this same objective across all app and screen transitions.");
  assert.match(seenMemories[1], /first stage is complete and verified/);
  assert.ok(savedTasks.some(value => value.includes("destination account is confirmed")));
});


test("goal-scoped CPU wake lock is acquired before the planner and released on terminal completion", async () => {
  const lifecycle = [];
  const manager = managerFor({
    onTaskStart: async () => { lifecycle.push("acquired"); },
    onTaskHeartbeat: async () => { lifecycle.push("renewed"); },
    onTaskFinish: async () => { lifecycle.push("released"); },
    plan: async () => {
      assert.equal(lifecycle[0], "acquired", "CPU wake lock must be active before the first observation/planner call");
      return { status: "complete", result: "Workflow verified." };
    }
  });
  const result = await manager.execute("Complete a short phone workflow");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.status, "completed");
  assert.deepEqual(lifecycle, ["acquired", "released"]);
});




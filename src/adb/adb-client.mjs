import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export class PhoneControlError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "PhoneControlError";
    this.code = code;
    this.details = details;
  }
}

function defaultAdbPath() {
  return process.env.PHONE_CONTROL_ADB
    || path.join(os.homedir(), "bin", "adb");
}

function runProcess(file, args, { timeoutMs = 15000, maxBytes = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const clearCapturedChunks = () => {
      for (const chunk of stdout) if (Buffer.isBuffer(chunk)) chunk.fill(0);
      for (const chunk of stderr) if (Buffer.isBuffer(chunk)) chunk.fill(0);
      stdout.length = 0;
      stderr.length = 0;
    };

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearCapturedChunks();
      if (err) reject(err);
      else resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new PhoneControlError("COMMAND_TIMEOUT", `Command timed out after ${timeoutMs} ms`, {
        executable: file,
        args: args.slice(0, 8)
      }));
    }, timeoutMs);

    child.on("error", error => finish(new PhoneControlError("SPAWN_FAILED", error.message)));
    child.stdout.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        child.kill("SIGKILL");
        finish(new PhoneControlError("OUTPUT_LIMIT", `Command output exceeded ${maxBytes} bytes`));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", chunk => {
      // Keep only the first 64 KiB of diagnostics without re-copying the buffer per chunk.
      if (stderrBytes >= 64 * 1024) return;
      const room = 64 * 1024 - stderrBytes;
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      stderr.push(kept);
      stderrBytes += kept.length;
    });
    child.on("close", code => {
      if (settled) return;
      const output = Buffer.concat(stdout, bytes);
      const errorOutput = Buffer.concat(stderr).toString("utf8");
      finish(null, {
        stdout: output,
        stderr: errorOutput,
        code: code ?? -1
      });
    });
  });
}

function parseDevices(output) {
  const lines = String(output).split(/\r?\n/);
  const devices = [];
  for (const line of lines) {
    const match = line.trim().match(/^([^\s]+)\s+(device|offline|unauthorized|no permissions)(?:\s+(.*))?$/);
    if (!match) continue;
    const [, serial, state, extra = ""] = match;
    const model = extra.match(/\bmodel:([^\s]+)/)?.[1] ?? null;
    const product = extra.match(/\bproduct:([^\s]+)/)?.[1] ?? null;
    const deviceName = extra.match(/\bdevice:([^\s]+)/)?.[1] ?? null;
    devices.push({ serial, state, model, product, device: deviceName, details: extra });
  }
  return devices;
}

function decodeXml(value = "") {
  const named = { quot: '"', apos: "'", lt: "<", gt: ">", amp: "&" };
  return value.replace(/&(#(?:[0-9]+|[xX][0-9a-fA-F]+)|quot|apos|lt|gt|amp);/g,
    (match, entity) => {
      if (entity[0] !== "#") return named[entity];
      const hex = entity[1] === "x" || entity[1] === "X";
      const codePoint = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      const valid = Number.isInteger(codePoint) && (
        codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d
        || (codePoint >= 0x20 && codePoint <= 0xd7ff)
        || (codePoint >= 0xe000 && codePoint <= 0xfffd)
        || (codePoint >= 0x10000 && codePoint <= 0x10ffff)
      );
      return valid ? String.fromCodePoint(codePoint) : match;
    });
}

function parseAttributes(source) {
  const result = {};
  const re = /([\w:-]+)="([^"]*)"/g;
  for (const match of source.matchAll(re)) result[match[1]] = decodeXml(match[2]);
  return result;
}

export function parseUiHierarchy(xml) {
  const nodes = [];
  const stack = [];
  const tokenPattern = /<\/node\s*>|<node\b[^>]*>/g;
  for (const match of String(xml).matchAll(tokenPattern)) {
    const token = match[0];
    if (/^<\/node/i.test(token)) {
      stack.pop();
      continue;
    }
    const selfClosing = /\/\s*>$/.test(token);
    const attributes = token.replace(/^<node\b/i, "").replace(/\/?>$/, "");
    const a = parseAttributes(attributes);
    const parent = stack.length ? stack[stack.length - 1] : null;
    const childIndex = parent ? parent.nextChildIndex++ : 0;
    const path = parent ? parent.path.concat(childIndex) : [];
    const bounds = a.bounds?.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/);
    const className = a.class || null;
    nodes.push({
      id: path.length ? path.join(".") : "root",
      path,
      className,
      text: a.text || null,
      contentDescription: a["content-desc"] || null,
      resourceId: a["resource-id"] || null,
      packageName: a.package || null,
      clickable: a.clickable === "true",
      longClickable: a["long-clickable"] === "true",
      scrollable: a.scrollable === "true",
      editable: a.editable === "true" || /EditText/i.test(String(className || "")),
      password: a.password === "true",
      checkable: a.checkable === "true",
      checked: a.checked === "true",
      enabled: a.enabled !== "false",
      visible: a["visible-to-user"] !== "false",
      focusable: a.focusable === "true",
      focused: a.focused === "true",
      selected: a.selected === "true",
      bounds: bounds ? {
        left: Number(bounds[1]), top: Number(bounds[2]),
        right: Number(bounds[3]), bottom: Number(bounds[4])
      } : null
    });
    if (!selfClosing) stack.push({ path, nextChildIndex: 0 });
  }
  return nodes;
}

export class AdbClient {
  constructor({
    adbPath = defaultAdbPath(),
    runner = runProcess,
    commandTimeoutMs = 15000,
    screenshotTimeoutMs = 12000
  } = {}) {
    this.adbPath = adbPath;
    this.runner = runner;
    this.commandTimeoutMs = commandTimeoutMs;
    this.screenshotTimeoutMs = screenshotTimeoutMs;
  }

  async raw(args, options = {}) {
    const result = await this.runner(this.adbPath, args, {
      timeoutMs: options.timeoutMs ?? this.commandTimeoutMs,
      maxBytes: options.maxBytes
    });
    if (result.code !== 0) {
      throw new PhoneControlError("ADB_COMMAND_FAILED", (result.stderr || "ADB command failed").trim(), {
        exitCode: result.code,
        args: args.slice(0, 8)
      });
    }
    return result.stdout;
  }

  async listDevices({ timeoutMs = this.commandTimeoutMs } = {}) {
    const output = await this.raw(["devices", "-l"], { timeoutMs });
    return parseDevices(output.toString("utf8"));
  }

  async resolveDevice(serial, { timeoutMs = this.commandTimeoutMs } = {}) {
    const devices = await this.listDevices({ timeoutMs });
    const ready = devices.filter(device => device.state === "device");
    if (serial) {
      const selected = ready.find(device => device.serial === serial);
      if (!selected) {
        const known = devices.find(device => device.serial === serial);
        throw new PhoneControlError(
          known ? "DEVICE_NOT_AUTHORIZED" : "DEVICE_NOT_CONNECTED",
          known ? `ADB device ${serial} is ${known.state}` : `ADB device ${serial} is not connected`,
          { devices }
        );
      }
      return selected;
    }
    if (ready.length === 0) {
      throw new PhoneControlError("NO_DEVICE", "No authorized ADB device is connected", { devices });
    }
    if (ready.length > 1) {
      throw new PhoneControlError("MULTIPLE_DEVICES", "More than one ADB device is connected; select a serial", {
        devices: ready
      });
    }
    return ready[0];
  }

  async shell(serial, args, options = {}) {
    return this.raw(["-s", serial, "shell", ...args], options);
  }

  async getDeviceProperties(serial) {
    const keys = [
      "ro.product.manufacturer",
      "ro.product.model",
      "ro.product.device",
      "ro.build.version.release",
      "ro.build.version.sdk",
      "ro.soc.model",
      "ro.hardware"
    ];
    const props = Object.fromEntries(keys.map(key => [key, null]));
    try {
      // One shell round trip instead of seven sequential getprop calls.
      const output = (await this.shell(serial, ["getprop"])).toString("utf8");
      for (const line of output.split(/\r?\n/)) {
        const match = line.match(/^\[([^\]]+)\]\s*:\s*\[(.*)\]$/);
        if (match && Object.hasOwn(props, match[1])) props[match[1]] = match[2] || null;
      }
    } catch {
      // Keep null properties when the device is unreachable; callers handle null values.
    }
    return props;
  }

  async captureScreenshot(serial) {
    const bytes = await this.raw(
      ["-s", serial, "exec-out", "screencap", "-p"],
      { timeoutMs: this.screenshotTimeoutMs, maxBytes: 20 * 1024 * 1024 }
    );
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)) {
      bytes.fill(0);
      throw new PhoneControlError("INVALID_SCREENSHOT", "ADB did not return a valid PNG screenshot");
    }
    return bytes;
  }

  async withScreenshot(callback, { serial, deviceTimeoutMs = this.commandTimeoutMs } = {}) {
    const device = await this.resolveDevice(serial, { timeoutMs: deviceTimeoutMs });
    let screenshot = null;
    try {
      screenshot = await this.captureScreenshot(device.serial);
      return await callback({
        device,
        capturedAt: new Date().toISOString(),
        screenshot: {
          buffer: screenshot,
          mimeType: "image/png",
          byteLength: screenshot.length
        }
      });
    } finally {
      if (screenshot && Buffer.isBuffer(screenshot)) screenshot.fill(0);
      screenshot = null;
    }
  }

  async snapshotUiHierarchy({ serial, deviceTimeoutMs = 3500 } = {}) {
    const device = await this.resolveDevice(serial, { timeoutMs: deviceTimeoutMs });
    const xml = await this.captureUiHierarchy(device.serial);
    const nodes = parseUiHierarchy(xml);
    if (!nodes.length) throw new PhoneControlError("UI_TREE_INVALID", "UIAutomator returned an empty hierarchy");
    const root = nodes.find(node => Array.isArray(node.path) && node.path.length === 0) || nodes[0];
    const bounds = root?.bounds;
    return {
      ok: true,
      packageName: root?.packageName || null,
      capturedAt: new Date().toISOString(),
      nodeCount: nodes.length,
      nodes,
      serial: device.serial,
      hierarchySource: "uiautomator-fallback",
      displayBounds: bounds ? { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom } : null
    };
  }

  async performUiAutomatorAction(serial, payload, snapshot) {
    const action = String(payload?.action || "").toLowerCase();
    const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
    let inferredRight = 0;
    let inferredBottom = 0;
    for (const node of nodes) {
      const right = Number(node.bounds?.right) || 0;
      const bottom = Number(node.bounds?.bottom) || 0;
      if (right > inferredRight) inferredRight = right;
      if (bottom > inferredBottom) inferredBottom = bottom;
    }
    const rawDisplay = snapshot?.displayBounds || {
      left: 0, top: 0, right: inferredRight, bottom: inferredBottom
    };
    const display = {
      left: Number.isFinite(Number(rawDisplay.left)) ? Number(rawDisplay.left) : 0,
      top: Number.isFinite(Number(rawDisplay.top)) ? Number(rawDisplay.top) : 0,
      right: Number(rawDisplay.right) > 0 ? Number(rawDisplay.right) : Math.max(1, inferredRight),
      bottom: Number(rawDisplay.bottom) > 0 ? Number(rawDisplay.bottom) : Math.max(1, inferredBottom)
    };
    if (display.right <= display.left) display.right = display.left + 1;
    if (display.bottom <= display.top) display.bottom = display.top + 1;
    const duration = Number.isInteger(payload?.durationMs) ? Math.max(80, Math.min(10000, payload.durationMs)) : 850;
    // Match Trident's coordinate handling: normalized digits (0..1) and
    // normalized_1000 (0..1000) are mapped into the current display bounds.
    const coordinateSpace = String(payload?.coordinateSpace || "").trim().toLowerCase();
    const normalized = payload?.normalized === true || coordinateSpace === "normalized"
      || coordinateSpace === "normalized_1000";
    const normalizedDivisor = coordinateSpace === "normalized_1000" ? 1000 : 1;
    const point = (x, y) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new PhoneControlError("INVALID_ACTION", "ADB fallback gesture requires finite coordinates");
      }
      let px = x;
      let py = y;
      if (normalized) {
        const width = display.right - display.left;
        const height = display.bottom - display.top;
        px = display.left + (x / normalizedDivisor) * width;
        py = display.top + (y / normalizedDivisor) * height;
        px = Math.max(display.left, Math.min(display.right - 1, px));
        py = Math.max(display.top, Math.min(display.bottom - 1, py));
      } else if (x < display.left || y < display.top || x >= display.right || y >= display.bottom) {
        throw new PhoneControlError("INVALID_ACTION", "ADB fallback gesture coordinates are outside the current display");
      }
      return [Math.round(px), Math.round(py)];
    };
    const findNode = pathValue => {
      if (!Array.isArray(pathValue) || pathValue.length > 32
          || !pathValue.every(index => Number.isInteger(index) && index >= 0 && index <= 100)) {
        throw new PhoneControlError("INVALID_ACTION", "ADB fallback node action requires a fresh hierarchy path");
      }
      return nodes.find(node => Array.isArray(node.path) && node.path.length === pathValue.length
        && node.path.every((index, i) => index === pathValue[i]));
    };
    const center = node => {
      if (!node?.bounds) throw new PhoneControlError("INVALID_ACTION", "The selected UI node has no screen bounds");
      const b = node.bounds;
      return point((b.left + b.right) / 2, (b.top + b.bottom) / 2);
    };
    let args;
    if (action === "back") args = ["input", "keyevent", "4"];
    else if (action === "home") args = ["input", "keyevent", "3"];
    else if (action === "recents") args = ["input", "keyevent", "187"];
    else if (action === "notifications") args = ["input", "keyevent", "83"];
    else if (action === "quick_settings") args = ["cmd", "statusbar", "expand-settings"];
    else if (["click", "long_click", "focus"].includes(action)) {
      const node = findNode(payload.path);
      if (!node || node.enabled === false || node.visible === false) {
        throw new PhoneControlError("INVALID_ACTION", "The selected UI node is unavailable");
      }
      const [x, y] = center(node);
      args = action === "long_click" ? ["input", "swipe", String(x), String(y), String(x), String(y), String(duration)]
        : ["input", "tap", String(x), String(y)];
    } else if (action === "tap" || action === "hold") {
      const [x, y] = point(Number(payload.x), Number(payload.y));
      args = action === "hold" ? ["input", "swipe", String(x), String(y), String(x), String(y), String(duration)]
        : ["input", "tap", String(x), String(y)];
    } else if (action === "swipe") {
      let sx = Number(payload.x1), sy = Number(payload.y1), ex = Number(payload.x2), ey = Number(payload.y2);
      const hasCoordinates = Number.isFinite(sx) && Number.isFinite(sy)
        && Number.isFinite(ex) && Number.isFinite(ey);
      if (!hasCoordinates) {
        const direction = String(payload.direction || "").trim().toLowerCase();
        const width = display.right - display.left;
        const height = display.bottom - display.top;
        const centerX = display.left + width / 2;
        const centerY = display.top + height / 2;
        sx = centerX; sy = centerY; ex = centerX; ey = centerY;
        if (direction === "up") { sy = display.top + height * 0.75; ey = display.top + height * 0.25; }
        else if (direction === "down") { sy = display.top + height * 0.25; ey = display.top + height * 0.75; }
        else if (direction === "left") { sx = display.left + width * 0.8; ex = display.left + width * 0.2; }
        else if (direction === "right") { sx = display.left + width * 0.2; ex = display.left + width * 0.8; }
        else {
          throw new PhoneControlError("INVALID_ACTION", "ADB fallback swipe requires x1/y1/x2/y2 or a direction of up, down, left or right");
        }
      }
      const [x1, y1] = point(sx, sy);
      const [x2, y2] = point(ex, ey);
      args = ["input", "swipe", String(x1), String(y1), String(x2), String(y2), String(duration)];
    } else if (action === "scroll_forward" || action === "scroll_backward") {
      const node = findNode(payload.path);
      if (!node?.bounds || node.scrollable !== true || node.enabled === false || node.visible === false) {
        throw new PhoneControlError("INVALID_ACTION", "The selected node is not a visible, enabled scroll container");
      }
      const b = node.bounds, x = (b.left + b.right) / 2, margin = Math.min(80, (b.bottom - b.top) * 0.12);
      const y1 = action === "scroll_forward" ? b.bottom - margin : b.top + margin;
      const y2 = action === "scroll_forward" ? b.top + margin : b.bottom - margin;
      const [sx, sy] = point(x, y1), [ex, ey] = point(x, y2);
      args = ["input", "swipe", String(sx), String(sy), String(ex), String(ey), "350"];
    } else if (action === "set_text") {
      const node = findNode(payload.path);
      const value = payload.text;
      if (!node || node.editable !== true || node.enabled === false || node.visible === false
          || typeof value !== "string" || value.length > 2000) {
        throw new PhoneControlError("INVALID_ACTION", "ADB text fallback requires a visible editable field and text of at most 2,000 characters");
      }
      const existingText = typeof node.text === "string" ? node.text : "";
      if (existingText.length > 512) {
        throw new PhoneControlError("INVALID_ACTION", "ADB fallback will not replace more than 512 existing characters in an edit field");
      }
      const [x, y] = center(node);
      // `input text` types into the currently focused editor, not the supplied
      // Accessibility node. Focus that node, move to the end, delete its old
      // accessible text, then enter the new value (matching setText semantics).
      await this.shell(serial, ["input", "tap", String(x), String(y)], {
        timeoutMs: 5000, maxBytes: 4096
      });
      await this.shell(serial, ["input", "keyevent", "123"], { timeoutMs: 5000, maxBytes: 4096 });
      if (existingText.length) {
        await this.shell(serial, ["input", "keyevent", ...Array(existingText.length).fill("67")], {
          timeoutMs: 5000, maxBytes: 4096
        });
      }
      // `adb shell` joins the arguments and runs them through the device shell.
      // Wrap the text in single quotes so shell metacharacters such as &, ;, $,
      // quotes and parentheses arrive as literal text. Only spaces need the
      // `input text` %s escape; a literal % must stay unchanged.
      if (value.length) {
        const encoded = value.replace(/\s/g, "%s");
        const shellQuoted = "'" + encoded.replace(/'/g, "'\\''") + "'";
        args = ["input", "text", shellQuoted];
      } else {
        args = null;
      }
    } else {
      throw new PhoneControlError("INVALID_ACTION", "Unsupported ADB UI fallback action: " + (action || "(empty)"));
    }
    if (args) await this.shell(serial, args, { timeoutMs: Math.max(5000, duration + 3000), maxBytes: 4096 });
    return { ok: true, action, via: "adb-uiautomator-fallback", message: "Action sent through the authorised local Wireless ADB transport" };
  }

  async captureUiHierarchy(serial) {
    const remotePath = `/data/local/tmp/pc-ui-${crypto.randomBytes(8).toString("hex")}.xml`;
    let xml = "";
    try {
      await this.shell(serial, ["uiautomator", "dump", "--compressed", remotePath], {
        timeoutMs: 20000,
        maxBytes: 512 * 1024
      });
      xml = (await this.shell(serial, ["cat", remotePath], {
        timeoutMs: 10000,
        maxBytes: 2 * 1024 * 1024
      })).toString("utf8");
      if (!xml.includes("<hierarchy")) {
        throw new PhoneControlError("UI_TREE_INVALID", "UIAutomator returned an invalid hierarchy document");
      }
      return xml;
    } finally {
      try {
        await this.shell(serial, ["rm", "-f", remotePath], { timeoutMs: 5000, maxBytes: 4096 });
      } catch {
        // Best-effort cleanup; the path is unique and contains no screenshot data.
      }
    }
  }

  async withObservation(callback, { serial, deviceTimeoutMs = this.commandTimeoutMs } = {}) {
    const device = await this.resolveDevice(serial, { timeoutMs: deviceTimeoutMs });
    let screenshot = null;
    let hierarchy = null;
    try {
      // Capture the screenshot and hierarchy in parallel to cut a full ADB round trip.
      // Assign each buffer as soon as it resolves so finally always zeroes it, even
      // when the other capture fails.
      const [shotResult, treeResult] = await Promise.allSettled([
        this.captureScreenshot(device.serial).then(buffer => { screenshot = buffer; return buffer; }),
        this.captureUiHierarchy(device.serial).then(xml => { hierarchy = xml; return xml; })
      ]);
      if (shotResult.status === "rejected") throw shotResult.reason;
      if (treeResult.status === "rejected") throw treeResult.reason;
      const observation = {
        device,
        capturedAt: new Date().toISOString(),
        screenshot: {
          buffer: screenshot,
          mimeType: "image/png",
          byteLength: screenshot.length
        },
        uiXml: hierarchy,
        elements: parseUiHierarchy(hierarchy)
      };
      return await callback(observation);
    } finally {
      if (screenshot && Buffer.isBuffer(screenshot)) screenshot.fill(0);
      screenshot = null;
      hierarchy = null;
    }
  }

  async health() {
    const devices = await this.listDevices();
    return {
      ok: devices.some(device => device.state === "device"),
      adbPath: this.adbPath,
      devices
    };
  }
}

export { parseDevices };

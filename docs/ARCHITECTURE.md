# Architecture

## Control model

The MCP server is a tool adapter, not an autonomous planner. The assistant/client owns goal interpretation and chooses a single action using the latest observed state. Every UI mutation is serialized, validated, settled against Accessibility events, and followed by an explicit observation.

```text
MCP host / assistant
        | stdio MCP
        v
Phone Control MCP (Node.js)
   |                |
   | loopback HTTP  | ADB fallback
   v                v
Trident Android    Android Debug Bridge
   |
   +-- AccessibilityService (screen tree + actions)
   +-- native screenshot endpoint (in-memory)
   +-- PhoneMind (local task-level transition memory/model)
   +-- optional Termux reconnect helper
```

## Observation and action

- Trident Accessibility is primary. Fast snapshots preserve source Accessibility paths; callers must refresh after each screen transition.
- ADB/UIAutomator is a bounded fallback when the native bridge is not available.
- `phone_ui_action_and_observe` checks the supplied before-snapshot fingerprint, performs one action and returns the actual subsequent screen.
- A short-lived, bounded transition memory may suggest a likely next screen, but always compares the prediction with actual observation.
- The MCP server does not run chained actions or a background goal loop.

## Trident Android companion

Trident starts a foreground service and serves a local bridge at `127.0.0.1:18765`. Its Termux reconnect helper uses a second loopback-only endpoint at port 18766, protected by a random installation-specific token. That token is generated at build time and injected into a generated Java class under `.build/`; the same token is read from a protected file under `$HOME/.config/trident-adb-smart/`. Neither value belongs in version control.

## PhoneMind

PhoneMind is a local bounded action-ranking/transition model, not a generative LLM and not an action executor. It is stored in Trident's app-private storage. Learning is explicit: callers can submit before/action/after state and provide success/failure/uncertain feedback. A model suggestion never performs a live action.

## Vision provider

The vision layer is provider-neutral and uses an OpenAI-compatible Chat Completions endpoint with image_url support. NVIDIA NIM + Nemotron 3.5 Super VL 120B-A12B is the default; each user may override the provider label, API URL, model, key, auth header/scheme, streaming mode and provider-specific request options. Local endpoints can disable authentication explicitly. Images are sent only when a vision tool is explicitly called and its configuration permits inference. No credentials are bundled.

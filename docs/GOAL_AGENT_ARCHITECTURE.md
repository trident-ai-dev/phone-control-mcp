# PCM 1.1.0 Goal Agent Architecture

Status: PCM 1.1.0 / Trident 3.1.0

## Runtime ownership

One GoalSessionManager is used by both MCP entry points and the Trident goal UI. The APK submits goals and renders status; the Termux PCM daemon owns model calls, task context, execution, progress, recovery and terminal decisions.

- src/runtime/goal-http-api.mjs: loopback goal gateway.
- src/runtime/goal-agent.mjs: continuous planner loop, action executor, action-effect assessment, audit integration and user cancellation.
- src/runtime/task-ledger.mjs: durable requirement graph, ordered phases/steps and distinct counted-item evidence.
- src/runtime/task-store.mjs: atomic text-only task journal, rolling memory and active-task recovery.
- src/runtime/goal-daemon.mjs: composition root for Trident, ADB fallback, selected vision provider and task storage.
- src/vision/vision-client.mjs: provider-backed planner and independent completion-audit request.
- src/vision/provider-config.mjs: persisted provider selection and model discovery.
- src/vision/gemini-live-client.mjs: Gemini Live bidirectional WebSocket requests.
- Trident AccessibilityBridgeService.java: Android UI observation, event and action layer.

## Continuous decision cycle

1. PCM captures a fast Accessibility tree and native JPEG screenshot concurrently.
2. The tree is compacted to up to 120 labelled, editable, actionable or state-bearing nodes per observation; persistent task memory can span hundreds of requirements and hundreds of steps.
3. The selected provider receives the original user goal, durable session-memory summary, up to 40 stored facts, task graph, verified ledger, recent action outcomes, current app, screenshot and current Accessibility context.
4. The selected provider returns compact JSON containing grounded actions, task-plan extensions, requirement/item progress claims, durable facts and a rolling memory update.
5. PCM validates and resolves each action against the latest tree, dispatches it through Trident and captures a fresh Accessibility tree after the operation.
6. PCM records Android dispatch success separately from action-effect status. An accepted click is not proof of the requested semantic outcome.
7. An independent audit from the selected provider checks the current screenshot/tree, task graph, ledger and recent evidence. Verified requirements/items remain in the durable ledger across later decisions; an explicit contradictory audit result can reopen them.
8. If the task explicitly requires returning to Trident, PCM verifies the requested work first, then launches Trident and verifies the foreground package before terminal completion.

## Long-horizon memory model

The durable state has four complementary parts:

- Task graph: overall objective, up to 256 checkable requirements and up to 500 ordered steps/phases. It is extended as the workflow reveals more sub-work. Counted distinct items are retained up to 1,000 stable IDs.
- Requirement/item ledger: completion status and concise evidence. Counted tasks use stable distinct IDs; the host keeps item counts and verified evidence across many audit turns.
- Rolling memory summary: up to 4,000 characters describing what has been completed, key facts, current sub-goal, open requirements, constraints/blockers and the exact next step. The selected provider updates it as the task evolves.
- Fact memory and journal: up to 40 durable facts, a bounded text journal, recent action outcomes and a checkpointed pending action.

These are stored atomically under the PCM task directory. They are not regenerated from only the most recent screen after a restart.

## No automatic cutoff

By default, maxSteps=0 and maxDurationMs=0 mean no decision-count or wall-clock limit. The agent remains active until independently verified completion, a genuine blocker/user-input requirement, or explicit cancellation. A caller may opt into an explicit limit; only then does PCM enforce that limit and abort an in-flight model request when its deadline expires.

A repeated no-action/unchanged-screen observation is not by itself a terminal condition. PCM backs off, waits for Accessibility events, observes again and re-evaluates the same task. Genuine repeated no-op actions are still fed back to the planner so it can select a different action.

## Recovery after daemon restart

A checkpoint is written before action dispatch and after each decision/action batch. It includes:

- original goal and task ID;
- task-plan requirements, steps and distinct-item ledger;
- verified evidence and memory summary;
- facts, progress note and current package;
- recent action evidence, event sequence and counters;
- pending action, including the intended target/effect.

After process restart PCM reloads the newest active task, restores the same context, captures the current phone state and reconciles the pending action before acting. If the pending action already took effect, it is not blindly replayed. The restart does not create a new task or reset a time budget.

## Event-driven observation

Trident stores at most 128 metadata-only Accessibility events in a ring. PCM can wait for an event for up to 2.2 seconds, then takes a fresh snapshot. When the app remains idle, PCM uses bounded backoff rather than repeatedly capturing screenshots at a high rate. While a goal is active, Trident holds a three-minute partial CPU wake-lock lease; PCM renews it every minute and releases it at terminal completion/cancellation. If the PCM process disappears, the lease expires automatically. This keeps the CPU available for long tasks but does not force the display to remain on.

The event ring stores sequence number, event type, package, class, window ID, timestamp and content-change flags. It does not store screen text, tree values or typed content.

## Image and RAM behavior

Screenshots are native JPEG bytes held in RAM for a planner or audit request. The observation wrapper and vision-preview cleanup zero image buffers after use. Screenshots are not written to disk, task storage or a screenshot cache.

## Terminal states

- completed: the requested outcome is independently verified.
- blocked: genuine blocker, repeated audit failure, or user input is required.
- cancelled: explicit user stop.
- failed: runtime/provider failure.

A planner's statement that it is finished is not sufficient by itself. No decision count or wall-clock cutoff is applied unless the caller explicitly supplies one.

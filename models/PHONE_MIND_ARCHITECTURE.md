# PhoneMind — Trident-native local policy AI

## Implementation status — Phase 6 (2026-12-12)

PhoneMind runs inside the Trident Android application (dev.trident.adbsmart), hosted by its existing LinkService process. It does not run a separate Termux model process, download a pretrained checkpoint, call NVIDIA, or use a third-party inference API. It is not the live controller. Phone Control MCP is caller-driven: the caller reads the full Trident Accessibility JSON, chooses one action, invokes one MCP action, then reads a fresh JSON snapshot. No autonomous goal-to-action agent or resident planner loop exists in the MCP.

The first executable model is a 100,104-parameter neural action policy, deliberately much smaller than the previously discussed 20M-parameter target. The repository did not contain actual 20M model weights or a working training runtime, so this release implements and validates the learning loop with a small model first. Expanding model capacity should depend on evidence from real task data and device benchmarks, not an arbitrary parameter target.

## Architecture

- Input: 256-dimensional signed feature-hash vector built from the task goal, foreground package, Accessibility node labels, descriptions, resource IDs, node classes, interaction flags and the proposed action candidate.
- Policy: 4 expert MLPs, each with a 256-to-96 hidden layer and scalar action score.
- Routing: top-2 sparse expert routing. Only two of the four experts run per candidate.
- Working memory: a 256-dimensional surprise-gated delta memory updated from successive states. It is held in RAM for the active task and is not a persistent user-data store.
- Experimental output: a ranking over existing, supported Accessibility candidates. This is proposal-only research; the live MCP flow does not consult it and it never executes an action.
- Learning: pairwise imitation/ranking updates from explicitly successful task demonstrations, using a small momentum SGD update. The model starts from random initialisation.
- No LLM: this is a task-specific, non-generative policy network, not a pretrained or generative language model. It learns action selection from the task phrases and UI patterns seen in the training corpus; it is not general-purpose natural-language intelligence.

Parameter count:
4 × (256 × 96 + 96 + 96 + 1) + (4 × 256 + 4) = 100,104

The design borrows ideas from sparse expert routing and fast associative memory research, but it is not a literal implementation of Titans, MIRAS, or a full Transformer/LLM.

## Data and training lifecycle

1. phone_learning_start opts in to one task and stores its goal in Trident's app-private no-backup directory.
2. While that task is active, Trident records before/action/after Accessibility transitions inside LinkService. No screenshot pixels are captured for training.
3. phone_learning_feedback must explicitly mark the whole task success. Only successful task demonstrations enter the positive training queue. Failed and uncertain episodes are discarded rather than incorrectly treating every action in them as a negative label.
4. Successful tasks provide positive examples from accepted actions. Failed/uncertain tasks are retained only in a bounded review queue; they do not become positive examples automatically.
5. A user can review task IDs, transition indexes, attempted actions and supported candidate actions. An explicit correction records a preferred candidate and preserves the originally attempted candidate as the rejected choice. Corrected transitions can train even when the overall task was uncertain/failed.
6. Training requires at least 6 usable examples across at least 2 task groups. It trains on earlier task groups and evaluates on the latest held-out task.
7. A candidate checkpoint is promoted only when held-out loss improves and held-out mean reciprocal rank does not materially regress. The current checkpoint is backed up before replacement.
8. The temporary queue is capped at 8 MB / 32 tasks; each task is capped at 48 transitions and each state at 120 nodes.
9. Only after a validated checkpoint is promoted is the raw training snapshot overwritten on a best-effort basis and deleted. The checkpoint and aggregate scalar metrics remain. If validation does not improve, the raw queue is retained for the next attempt.

Storage location:
Context.getNoBackupFilesDir()/phonemind/

Files:
- phonemind.pmw — local model weights.
- phonemind.previous.pmw — one previous checkpoint for rollback.
- metrics.json — aggregate counts, model version and scalar evaluation metrics.
- pending-experiences.jsonl — temporary successful task data, removed after checkpoint promotion.
- active-task.json — temporary explicitly opted-in in-progress task.

No PhoneMind training examples are written by the MCP Node process in Termux. The app's no-backup storage is private to Trident and excluded from Android Auto Backup.

## Privacy and data minimisation

- Local learning uses the visible Accessibility text and action data the user authorised this MCP to inspect; editable field contents and set_text action values are included in the local episode.
- Screenshots are not stored in the training corpus. Optional NVIDIA visual understanding may receive a temporary screenshot preview when the caller requests image-based screen interpretation; it does not select or execute actions.
- Failed/uncertain episodes remain reviewable but do not teach positive actions until a user explicitly corrects a transition.
- Review/correction endpoints are local Trident bridge functions; candidate node paths are historical training labels, not live commands.
- The temporary corpus is deleted after a validated checkpoint is promoted. Android flash storage wear-levelling means application-level overwrite/delete is not a forensic-erasure guarantee.

## Runtime and safety

- Runtime: native Java inside Trident LinkService; no Termux training daemon.
- Training: separate background HandlerThread. Automatic training is attempted only while the screen is off, the device is charging/full and thermal status is no higher than LIGHT. The Trident UI also has a manual Train now button.
- Inference: local /phonemind/decide endpoint. It reads the live Accessibility tree and returns a proposal only.
- Abstention: no proposal while untrained, or when the action ranking is uncertain.
- Action scope in this release: click, set_text, focus, long_click, hold, swipe and back over candidates captured from Accessibility. It does not execute actions or bypass Trident action validation.
- The policy can be inspected with phone_mind_decide for experiments, but it is not part of live screen control. The caller is the only decision-maker for the next action; NVIDIA visual understanding is optional observation assistance and does not select actions.

## Live endpoints

- GET /phonemind/status
- POST /phonemind/learning/start
- POST /phonemind/learning/feedback
- POST /phonemind/decide
- POST /phonemind/train
- POST /phonemind/auto
- POST /phonemind/selftest — synthetic in-memory diagnostic; does not alter production weights or persist test data.

The local HTTP server remains bound to 127.0.0.1:18765.

## Verification

The on-device synthetic self-test selects the lowest-scoring synthetic action, trains a temporary model copy, and confirms that its held-out ranking improves. The 12 December 2026 run passed:
- MRR before: 0.0909
- MRR after: 1.0000
- 100,104 parameters
- 11 candidate actions
- 20 ms per decision over 11 candidates
- 1.6 s for the 80-update diagnostic batch
- no data persisted and production weights unchanged

This test validates the forward/back-propagation implementation only. It does not indicate that PhoneMind has learned real device workflows. The installed model remains untrained until enough real, successful, explicitly rated MCP tasks are collected and pass held-out validation.

## Next engineering milestones

1. Collect diverse successful and explicitly corrected tasks across multiple apps.
2. Measure action accuracy, correction uptake, recovery and abstention on a real held-out task suite.
3. Add a learned state-transition predictor only if real results demonstrate an improvement.
4. Expand capacity (potentially toward a sparse 20M MoE) only if the compact network reaches a measured learning ceiling and device profiling supports the training RAM, thermal and latency budget.
5. Keep PhoneMind offline: no NVIDIA inference, cloud LLM, downloaded weights or third-party inference dependency.

# PCM 1.1.0 / Trident 3.1.0 Architecture

Phone Control MCP is the continuous autonomous task runtime in Termux. Trident is the native Android observation/action companion. The selected remote vision provider powers screen understanding, planning and independent semantic completion auditing; Codex OAuth remains an available provider.

## System map

    User / MCP host                Trident goal bar
          |                              |
          +---------------+--------------+
                          v
                     PCM Goal API
                          |
                   GoalSessionManager
                          |
              +-----------+-----------+
              |                       |
       Durable session state      selected vision provider
       - original goal              - screen vision
       - task graph                 - memory update
       - verified ledger            - next actions
       - rolling memory                    |
       - pending action                     v
              |                       PCM executor
              |                            |
              +--------------------> Trident Accessibility
                                           |
                                    Android application
                                           |
                                  Fresh screen observation
                                           |
                                Independent completion audit
                                           |
                                    completed / blocked
                                      or cancelled

## Continuous-goal behavior

- One original goal remains active across app and screen transitions.
- No automatic time or decision-count cutoff is imposed.
- Task graph, rolling memory, facts, verified results and pending actions are checkpointed.
- After a daemon restart, PCM restores the same task and reconciles the live phone state before acting.
- Empty plans and unchanged screens trigger backoff/re-observation, not an automatic task termination.
- A goal-scoped three-minute partial CPU wake-lock lease is renewed every minute while active and released on terminal state; if PCM disappears, it expires.
- Only the independent completion audit can verify the requested outcome.

## Screenshot policy

The native screenshot endpoint returns JPEG bytes in memory. PCM prepares a model preview in memory and zeroes the preview/source buffers after use. Screenshot bytes, video frames and screenshot history are not persisted. Task journals store task metadata and text memory only.

## Platform constraints

Trident uses Android Accessibility APIs for the active window. Other apps may expose incomplete Accessibility trees or render custom canvases. Captchas, app authentication, network failures, inaccessible controls and website-side errors can still require user input or block a task. Continuous execution allows the agent to keep working; it cannot guarantee that every third-party workflow is accessible or always available.

# Cancel a delegation

Interrupting an OpenCode session stops the delegated Antigravity command while leaving the service available.

## Sub-features

- `cancel-running` interrupts a known in-flight General command.
- `cancel-side-effect` stops that command before a scheduled file write.
- `cancel-server` leaves the original OpenCode server responsive.

## How to get to it (user POV)

- Start a long General delegation, then stop the session in OpenCode.
- An API client can use `POST /api/session/{sessionID}/interrupt` on the same session.

## Driving it with verify.py

Preconditions: Doctor passed and General can run a benign terminal command in the fixture.

- **Start and interrupt.** Run `"$verify" cancellation`. The helper waits for a unique `READY` file and the corresponding shell process, then calls the session interrupt endpoint.
- **Observe termination.** Read `interrupt.json`, `cancel-context.json`, and `cancel-side-effect.json`. Expect an acknowledged interrupt, no completed subagent result, a live server, and no delayed output file after its scheduled write time.

## Gotchas

- An acknowledged interrupt alone does not show that a descendant stopped.
- Exiting the CLI exercises a different lifecycle from interrupting a session while the server runs. Do not substitute Ctrl-C for this check.
- The delayed marker is intentionally harmless and must remain inside the disposable fixture.

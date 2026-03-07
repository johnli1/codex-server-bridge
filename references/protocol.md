# Codex app-server protocol usage in this bridge

This document lists the app-server JSON-RPC methods and notifications that
`scripts/codex_tasks.js` currently relies on.

## Request methods used

### Lifecycle
- `initialize`
  - Sent once after process spawn.
  - Includes `clientInfo` (`name`, `title`, `version`).
- `initialized` (notification)
  - Sent immediately after successful `initialize`.

### Thread listing and inspection
- `thread/list`
  - Used by `list` command (with pagination and optional `cwd`/`archived`).
- `thread/read`
  - Used by `read`, `open`, `turns`, `transcript`, and active-turn discovery.
- `thread/resume`
  - Used before `watch`, `reply`, `steer`, and `interrupt`.

### Thread + turn execution
- `thread/start`
  - Used by `start` to create a new thread.
- `turn/start`
  - Used by `start` and `reply` to create a new turn with user input.
- `turn/steer`
  - Used by `steer` to guide an in-progress turn.
- `turn/interrupt`
  - Used by `interrupt` after confirmation.

## Notification methods handled

### Turn lifecycle + streaming
- `turn/started`
- `turn/completed`
- `item/agentMessage/delta`
- `item/completed` (especially `item.type === "agentMessage"`)

### Generic watch passthrough families
- `thread/*`
- `turn/*`
- `item/*`
- `codex/event/*`

## Error handling assumptions

- RPC error code `-32001` is treated as overload and retried with exponential backoff + jitter.
- Other RPC errors are surfaced as bridge failures.
- Per-request timeout is controlled by `--timeout-ms` (default 30s).

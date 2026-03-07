---
name: codex-server-bridge
description: Inspect and monitor local Codex app-server tasks from OpenClaw. Use when a user asks to check running Codex work, list Codex threads, open a Codex task, or watch live updates from a local codex-server/Codex app session.
---

# Codex Server Bridge (Interactive TG UI)

Use this skill to deliver a **human chat UX** for Codex monitoring. Users should never need to run scripts manually.

## Chat UX contract

When the user asks things like:
- "show my codex tasks"
- "open task 2"
- "watch task 3"
- "start a codex task"
- "refresh codex"
- "codex ui on" / "codex ui off"
- `/codex`
- `/codex refresh`
- `/codex next`
- `/codex open <n>`
- `/codex start <prompt>`

Map intents to commands:

Slash command aliases:
- `/codex` => dashboard refresh (same as `codex:refresh`, page 1) and should render inline-button UI by default
- `/codex refresh` => dashboard refresh
- `/codex next` => dashboard page 2 (threads 4-6)
- `/codex open <n>` => open thread `<n>`
- `/codex watch <n>` => watch thread `<n>`
- `/codex start <prompt>` => create a new thread with `<prompt>`
- `/codex transcript <n>` => export full transcript for thread `<n>`
- `/codex reply <n> <text>` => reply to thread `<n>`
- `/codex steer <n> <text>` => steer active turn in thread `<n>`
- `/codex interrupt <n>` => ask confirmation, then interrupt

1) **List dashboard (thread picker only)**
- Run:
  - `scripts/codex_tasks.js list --limit 6 --session <session-key>`
- Treat dashboard data as:
  - latest 6 threads
  - sorted by `updatedAt` descending
- Render page size 3:
  - page 1 => threads #1-#3
  - page 2 => threads #4-#6
- Dashboard buttons should only be:
  - `Open 1`, `Open 2`, `Open 3` (for the currently visible page)
  - `Show Next` (only when another page exists)
  - `Refresh`
  - `UI Off`
- Do **not** show Watch/Reply/Steer/Interrupt buttons on the dashboard.

2) **Open task details**
- Run:
  - `scripts/codex_tasks.js open --index <n> --session <session-key>`
- If user provides explicit thread id, use `--thread-id`.

3) **Start a new task**
- Run:
  - `scripts/codex_tasks.js start --prompt "<user prompt>" --session <session-key> --wait true --wait-timeout 180`
- Use this when intent is to create a fresh Codex thread instead of replying to an existing one.

4) **Reply to an existing thread (new turn)**
- Run:
  - `scripts/codex_tasks.js reply --index <n> --session <session-key> --text "<user message>" --wait true --wait-timeout 180`
- Use this when thread is idle/completed.

5) **Steer an in-flight turn**
- Run:
  - `scripts/codex_tasks.js steer --index <n> --session <session-key> --text "<user steer message>"`
- Use this only while turn is active.

6) **Watch task live**
- Run:
  - `scripts/codex_tasks.js watch --index <n> --session <session-key> --timeout 30`
- Summarize stream in human language; do not dump noisy raw JSON unless user asks.

## Command reference

- `scripts/codex_tasks.js list [--limit N] [--cursor TOKEN] [--cwd PATH] [--archived true|false] [--session KEY] [--json]`
- `scripts/codex_tasks.js read (--thread-id ID | --index N) [--include-turns true|false] [--session KEY] [--json]`
- `scripts/codex_tasks.js open (--thread-id ID | --index N) [--include-turns true|false] [--session KEY] [--json]`
- `scripts/codex_tasks.js turns (--thread-id ID | --index N) [--count N] [--full true|false] [--session KEY] [--json]`
- `scripts/codex_tasks.js transcript (--thread-id ID | --index N) [--count N] [--full true|false] [--out PATH] [--session KEY] [--json]`
- `scripts/codex_tasks.js watch (--thread-id ID | --index N) [--timeout SEC] [--raw-events] [--session KEY] [--json]`
- `scripts/codex_tasks.js start --prompt "text" [--cwd PATH] [--model NAME] [--approval-policy untrusted|on-request|never] [--sandbox read-only|workspace-write|danger-full-access] [--wait true|false] [--wait-timeout SEC] [--session KEY] [--json]`
- `scripts/codex_tasks.js reply (--thread-id ID | --index N) --text "text" [--wait true|false] [--wait-timeout SEC] [--session KEY] [--json]`
- `scripts/codex_tasks.js steer (--thread-id ID | --index N) --text "text" [--turn-id ID] [--session KEY] [--json]`
- `scripts/codex_tasks.js interrupt (--thread-id ID | --index N) [--turn-id ID] --confirm [--session KEY] [--json]`

## Session key rule

Always pass a stable session key (for Telegram direct chat use `telegram-<chat-id>`). This preserves index mapping so `open 2` resolves correctly after `list`.

## Telegram button mode (ON/OFF)

- Maintain per-chat preference in `skills/codex-server-bridge/.state/ui-preferences.json`.
- Ownership: this file is managed by the OpenClaw orchestrator layer (chat UI runtime), not by `scripts/codex_tasks.js` or `scripts/codex_ui_state.js`.
- Contract: this skill may read/write `enabled` preference entries through orchestrator helpers, and should auto-heal malformed/missing entries to `enabled=true`.
- Default mode for Telegram direct chats is `UI ON`.
- `/codex` should render button UI whenever preference is missing/invalid by auto-healing to `enabled=true`.
- `codex ui on`: return Codex dashboard using inline buttons.
- `codex ui off`: return plain text only.
- Dashboard callbacks:
  - `codex:refresh` -> list/dashboard refresh (reset to page 1)
  - `codex:next` -> show next page (1-3 -> 4-6)
  - `codex:open:<n>` -> open global index `n` from the sorted top-6 list
  - `codex:ui:off` -> disable button mode
- Thread-view callbacks (only after opening a thread):
  - `codex:watch:<n>` -> watch index `n` for 30s
  - `codex:turns:<n>:3` -> show last 3 turns
  - `codex:turns:<n>:10` -> show last 10 turns
  - `codex:transcript:<n>` -> generate full transcript and send as `.txt`
  - `codex:reply:<n>` -> arm pending reply target then ask for next user message text
  - `codex:steer:<n>` -> arm pending steer target then ask for next user message text
  - `codex:interrupt:<n>` -> explicit confirmation prompt, then run interrupt
- Pending composer state helper:
  - `scripts/codex_ui_state.js set --chat <id> --mode <reply|steer|interrupt> --index <n>`
  - `scripts/codex_ui_state.js get --chat <id>` (stale entries older than 10 minutes are ignored and auto-pruned)
  - `scripts/codex_ui_state.js clear --chat <id>`
  - `scripts/codex_ui_state.js clear-stale [--chat <id>]`

## Defaults

- Transport: stdio (`codex app-server`)
- RPC timeout: 30s (override with `--timeout-ms`)
- Watch timeout: 120s (use 30s for interactive checks)
- Start defaults: `approval-policy=on-request`, `sandbox=workspace-write`, `cwd=<current working directory>`, `wait=true`
- Reply default: `wait=true`

## Guardrails

- `start` validates cwd against allowlist roots (default: current working directory)
- Override allowlist via env `CODEX_BRIDGE_ALLOWLIST=/path1,/path2`
- Override Codex session index path via `CODEX_SESSION_INDEX=/absolute/path/to/session_index.jsonl`
- `interrupt` requires explicit `--confirm`
- Overload retry (`-32001`) uses exponential backoff + jitter

## Notes

- `watch` with no events usually means the thread is idle.
- `steer`/`interrupt` require an active in-progress turn; otherwise they return `E_TURN_NOT_ACTIVE`.

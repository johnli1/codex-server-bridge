# codex-server-bridge

Interactive bridge between OpenClaw chat and local `codex app-server` threads.

It gives you a chat-native control plane for Codex tasks:
- dashboard list (with thread picker buttons)
- open thread details
- watch live output
- reply / steer / interrupt
- view last X turns
- export full transcript as `.txt`

## Why this exists

Codex threads are powerful, but context-switching between chat + terminal + desktop is annoying.
`codex-server-bridge` keeps the control surface inside chat.

## What’s included

- `SKILL.md` — operating instructions / UX contract
- `scripts/codex_tasks.js` — JSON-RPC bridge CLI over `codex app-server`
- `scripts/codex_ui_state.js` — per-chat pending composer state helper
- `references/protocol.md` — protocol notes

## Requirements

- Node.js 20+
- `codex` CLI available in PATH
- Codex app-server support (`codex app-server`)
- OpenClaw (or compatible orchestrator) with message buttons/callback support

## Quick start

From this folder:

```bash
node scripts/codex_tasks.js list --limit 6 --session demo
node scripts/codex_tasks.js open --index 1 --session demo
node scripts/codex_tasks.js turns --index 1 --count 3 --session demo
node scripts/codex_tasks.js transcript --index 1 --out ./tmp/thread-1.txt --session demo
```

## Key commands

```bash
# Read-only
codex_tasks.js list [--limit N] [--session KEY]
codex_tasks.js open (--thread-id ID | --index N) [--include-turns true|false] [--session KEY]
codex_tasks.js turns (--thread-id ID | --index N) [--count N] [--session KEY]
codex_tasks.js transcript (--thread-id ID | --index N) [--count N] [--out PATH] [--session KEY]
codex_tasks.js watch (--thread-id ID | --index N) [--timeout SEC] [--session KEY]

# Write operations
codex_tasks.js start --prompt "..." [--cwd PATH] [--session KEY]
codex_tasks.js reply (--thread-id ID | --index N) --text "..." [--session KEY]
codex_tasks.js steer (--thread-id ID | --index N) --text "..." [--turn-id ID] [--session KEY]
codex_tasks.js interrupt (--thread-id ID | --index N) --confirm [--turn-id ID] [--session KEY]
```

## Environment variables

- `CODEX_BRIDGE_ALLOWLIST=/path1,/path2`
  - Optional allowlist for `start --cwd`.
  - Default: current working directory.

- `CODEX_SESSION_INDEX=/absolute/path/to/session_index.jsonl`
  - Optional override for thread title source.
  - Default: `~/.codex/session_index.jsonl`.

## Safety model

- `interrupt` requires explicit `--confirm`.
- `steer`/`interrupt` require an active `inProgress` turn (or explicit `--turn-id`).
- `start` enforces cwd allowlist.

## Open-source status

This module is extracted from a production OpenClaw workflow and designed to be reused.
If you adapt it to other chat systems, contributions are welcome.

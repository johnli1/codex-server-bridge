#!/usr/bin/env node

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.resolve(SCRIPT_DIR, '../.state');
const STATE_PATH = path.join(STATE_DIR, 'ui-pending.json');
const STALE_TTL_MS = 10 * 60 * 1000;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (!t.startsWith('--')) {
      out._.push(t);
      continue;
    }
    const key = t.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      out[key] = true;
      continue;
    }
    out[key] = next;
    i += 1;
  }
  return out;
}

async function loadState() {
  try {
    const raw = await fs.readFile(STATE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { telegram: {} };
    if (!parsed.telegram || typeof parsed.telegram !== 'object') parsed.telegram = {};
    return parsed;
  } catch {
    return { telegram: {} };
  }
}

async function saveState(state) {
  await fs.mkdir(STATE_DIR, { recursive: true });
  await fs.writeFile(STATE_PATH, JSON.stringify(state, null, 2));
}

function parseTimestampMs(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : null;
}

function isStaleEntry(entry, nowMs = Date.now()) {
  const createdAtMs = parseTimestampMs(entry?.createdAt);
  if (!createdAtMs) return true;
  return nowMs - createdAtMs > STALE_TTL_MS;
}

function pruneStaleEntries(state, { chat = null } = {}) {
  const nowMs = Date.now();
  const chats = chat ? [chat] : Object.keys(state.telegram || {});
  const removedChats = [];

  for (const chatId of chats) {
    const entry = state.telegram?.[chatId];
    if (!entry) continue;
    if (!isStaleEntry(entry, nowMs)) continue;
    delete state.telegram[chatId];
    removedChats.push(chatId);
  }

  return {
    removed: removedChats.length,
    chats: removedChats,
    ttlMs: STALE_TTL_MS,
  };
}

function usage() {
  console.log(`codex_ui_state.js

Usage:
  codex_ui_state.js set --chat <id> --mode <reply|steer|interrupt> [--index N] [--thread-id ID]
  codex_ui_state.js get --chat <id>
  codex_ui_state.js clear --chat <id>
  codex_ui_state.js clear-stale [--chat <id>]
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    usage();
    return;
  }

  const chat = args.chat ? String(args.chat) : null;
  const state = await loadState();

  if (cmd === 'set') {
    if (!chat) throw new Error('Missing --chat');

    const mode = String(args.mode || '');
    if (!['reply', 'steer', 'interrupt'].includes(mode)) {
      throw new Error('Invalid --mode. Use reply|steer|interrupt');
    }

    const entry = {
      mode,
      index: args.index !== undefined ? Number(args.index) : null,
      threadId: args['thread-id'] ? String(args['thread-id']) : null,
      createdAt: new Date().toISOString(),
    };

    state.telegram[chat] = entry;
    await saveState(state);
    console.log(JSON.stringify({ ok: true, chat, pending: entry, ttlMs: STALE_TTL_MS }, null, 2));
    return;
  }

  if (cmd === 'get') {
    if (!chat) throw new Error('Missing --chat');

    const cleanup = pruneStaleEntries(state, { chat });
    if (cleanup.removed > 0) {
      await saveState(state);
    }

    const pending = state.telegram[chat] || null;
    console.log(JSON.stringify({ ok: true, chat, pending, ttlMs: STALE_TTL_MS }, null, 2));
    return;
  }

  if (cmd === 'clear') {
    if (!chat) throw new Error('Missing --chat');

    delete state.telegram[chat];
    await saveState(state);
    console.log(JSON.stringify({ ok: true, chat, pending: null }, null, 2));
    return;
  }

  if (cmd === 'clear-stale') {
    const cleanup = pruneStaleEntries(state, { chat });
    if (cleanup.removed > 0) {
      await saveState(state);
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          chat: chat || null,
          cleared: cleanup.removed,
          clearedChats: cleanup.chats,
          ttlMs: STALE_TTL_MS,
        },
        null,
        2
      )
    );
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
  process.exit(1);
});

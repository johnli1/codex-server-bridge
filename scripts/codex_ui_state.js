#!/usr/bin/env node

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.resolve(SCRIPT_DIR, '../.state');
const STATE_PATH = path.join(STATE_DIR, 'ui-pending.json');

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

function usage() {
  console.log(`codex_ui_state.js

Usage:
  codex_ui_state.js set --chat <id> --mode <reply|steer|interrupt> [--index N] [--thread-id ID]
  codex_ui_state.js get --chat <id>
  codex_ui_state.js clear --chat <id>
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
  if (!chat) {
    throw new Error('Missing --chat');
  }

  const state = await loadState();

  if (cmd === 'set') {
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
    console.log(JSON.stringify({ ok: true, chat, pending: entry }, null, 2));
    return;
  }

  if (cmd === 'get') {
    const pending = state.telegram[chat] || null;
    console.log(JSON.stringify({ ok: true, chat, pending }, null, 2));
    return;
  }

  if (cmd === 'clear') {
    delete state.telegram[chat];
    await saveState(state);
    console.log(JSON.stringify({ ok: true, chat, pending: null }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
  process.exit(1);
});

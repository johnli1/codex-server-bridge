#!/usr/bin/env node

/**
 * codex_tasks.js
 *
 * Codex app-server bridge over stdio JSON-RPC.
 * Phase B + C scope:
 * - list / read / open / turns / transcript / watch
 * - start / reply / steer / interrupt
 */

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { createRequire } from 'node:module';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_WATCH_TIMEOUT_SEC = 120;
const DEFAULT_WAIT_TIMEOUT_SEC = 180;
const DEFAULT_START_CWD = process.cwd();
const DEFAULT_ALLOWED_ROOTS = [process.cwd()];

const VALID_APPROVAL_POLICIES = new Set(['untrusted', 'on-request', 'never']);
const VALID_SANDBOX = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const PROBE_TEXT_PATTERNS = [
  /^say\s+ok[.!]?$/i,
  /^bridge[_\s-]*ok[.!]?$/i,
  /^ui[_\s-]*reply[_\s-]*ok[.!]?$/i,
  /^reply\s+only\s*:\s*(?:ui[_\s-]*reply[_\s-]*ok|bridge[_\s-]*ok|ok)$/i,
  /^reply\s+exactly\s+with\s*:\s*(?:ok|bridge[_\s-]*ok)$/i,
  /^reply\s+with\s+exactly\s+(?:ok|bridge[_\s-]*ok)$/i,
];

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { version: BRIDGE_VERSION = '0.0.0' } = require('../package.json');
const STATE_DIR = path.resolve(SCRIPT_DIR, '../.state');
const CODEX_SESSION_INDEX_PATH = process.env.CODEX_SESSION_INDEX
  ? path.resolve(process.env.CODEX_SESSION_INDEX)
  : path.join(os.homedir(), '.codex', 'session_index.jsonl');

class BridgeError extends Error {
  constructor(code, message, details = null, upstream = null) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.details = details;
    this.upstream = upstream;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
      upstream: this.upstream,
    };
  }
}

function parseBool(value, fallback = false) {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  const v = String(value).toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(v)) return false;
  return fallback;
}

function parseIntSafe(value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      out._.push(token);
      continue;
    }

    const key = token.slice(2);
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

function usage() {
  console.log(`codex_tasks.js - Codex task bridge

Usage:
  codex_tasks.js list [--limit N] [--cursor TOKEN] [--scan-limit N] [--max-pages N]
                      [--cwd PATH] [--archived true|false]
                      [--exclude-originators csv] [--include-probes true|false] [--session KEY] [--json]
  codex_tasks.js read (--thread-id ID | --index N) [--include-turns true|false] [--session KEY] [--json]
  codex_tasks.js open (--thread-id ID | --index N) [--include-turns true|false] [--session KEY] [--json]
  codex_tasks.js turns (--thread-id ID | --index N) [--count N] [--full true|false] [--session KEY] [--json]
  codex_tasks.js transcript (--thread-id ID | --index N) [--count N] [--full true|false] [--out PATH] [--session KEY] [--json]
  codex_tasks.js watch (--thread-id ID | --index N) [--timeout SEC] [--raw-events] [--session KEY] [--json]

  codex_tasks.js start --prompt "text" [--cwd PATH] [--model NAME] [--approval-policy untrusted|on-request|never]
                        [--sandbox read-only|workspace-write|danger-full-access] [--wait true|false]
                        [--wait-timeout SEC] [--session KEY] [--json]
  codex_tasks.js reply (--thread-id ID | --index N) --text "text" [--wait true|false] [--wait-timeout SEC]
                        [--session KEY] [--json]
  codex_tasks.js steer (--thread-id ID | --index N) --text "text" [--turn-id ID] [--session KEY] [--json]
  codex_tasks.js interrupt (--thread-id ID | --index N) [--turn-id ID] --confirm [--session KEY] [--json]

Global flags:
  --timeout-ms N       RPC timeout per request (default: 30000)
  --codex-bin PATH     Codex binary path (default: codex)
`);
}

function sanitizeSessionKey(input) {
  const raw = String(input || 'default').trim() || 'default';
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function getStatePath(sessionKey) {
  return path.join(STATE_DIR, `${sanitizeSessionKey(sessionKey)}.json`);
}

async function loadState(sessionKey) {
  const statePath = getStatePath(sessionKey);
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.entries)) return { sessionKey, entries: [] };
    return parsed;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      process.stderr.write(
        `[codex_tasks] warning: could not load session state from ${statePath}; using fresh state. error=${err?.message || 'unknown'}\n`
      );
    }
    return { sessionKey, entries: [] };
  }
}

async function saveState(sessionKey, result) {
  const entries = (result?.data || []).map((row, idx) => ({
    index: idx + 1,
    threadId: row?.id,
    title: row?.title || deriveTitleFromPreview(row?.preview || ''),
    preview: row?.preview || '',
    updatedAt: row?.updatedAt || null,
    cwd: row?.cwd || null,
  }));

  const payload = {
    sessionKey,
    generatedAt: new Date().toISOString(),
    entries,
    nextCursor: result?.nextCursor || null,
  };

  await fs.mkdir(STATE_DIR, { recursive: true });
  await fs.writeFile(getStatePath(sessionKey), JSON.stringify(payload, null, 2));
  return payload;
}

function resolveThreadIdFromState(state, indexRaw) {
  const index = Number(indexRaw);
  if (!Number.isInteger(index) || index < 1) {
    throw new BridgeError('E_BAD_INPUT', 'Invalid --index value. Use a positive integer.');
  }

  const hit = (state?.entries || []).find((x) => x.index === index);
  if (!hit?.threadId) {
    throw new BridgeError('E_BAD_INPUT', `Index ${index} not found in current session state. Run list first.`);
  }

  return hit.threadId;
}

function pickThreadId(args, state) {
  if (args['thread-id']) return String(args['thread-id']);
  if (args.index !== undefined) return resolveThreadIdFromState(state, args.index);
  throw new BridgeError('E_BAD_INPUT', 'Missing required flag: --thread-id or --index');
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function short(text, max = 100) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

function deriveTitleFromPreview(preview) {
  const raw = String(preview || '');
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let title = lines[0] || '';
  const issueLine = lines.find((line) => /^Issue:\s+/i.test(line));
  if (issueLine) {
    title = issueLine.replace(/^Issue:\s+/i, '').trim();
  }

  if (!title) title = 'Untitled thread';
  return short(title, 72);
}

function isLikelyProbeText(text) {
  const normalized = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;
  return PROBE_TEXT_PATTERNS.some((rx) => rx.test(normalized));
}

function isLikelyProbeThread(row) {
  const originator = String(row?.originator || '').trim().toLowerCase();
  if (originator === 'probe') return true;
  if (originator !== 'openclaw_codex_bridge') return false;

  const title = String(row?.title || '').trim();
  const preview = String(row?.preview || '').trim();
  return isLikelyProbeText(title) || isLikelyProbeText(preview);
}

async function loadThreadNameMap() {
  try {
    const raw = await fs.readFile(CODEX_SESSION_INDEX_PATH, 'utf8');
    const map = new Map();
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const row = JSON.parse(t);
        if (row?.id && row?.thread_name) {
          map.set(String(row.id), String(row.thread_name));
        }
      } catch {
        // ignore malformed rows
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

async function loadOriginatorByRolloutPath(rolloutPath) {
  try {
    const raw = await fs.readFile(String(rolloutPath || ''), 'utf8');
    const firstLine = raw.split(/\r?\n/, 1)[0] || '';
    if (!firstLine) return null;
    const row = JSON.parse(firstLine);
    return row?.payload?.originator || null;
  } catch {
    return null;
  }
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printListHuman(result, sessionKey) {
  const rows = result?.data || [];
  if (!rows.length) {
    console.log('No tasks found.');
    return;
  }

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const status = row?.status?.type || row?.status || 'unknown';
    const line = [
      `#${i + 1}`,
      row.id,
      `status=${status}`,
      row.cwd ? `cwd=${row.cwd}` : null,
      row.updatedAt ? `updated=${row.updatedAt}` : null,
      (row.title || row.preview) ? `title=${short(row.title || row.preview, 100)}` : null,
    ]
      .filter(Boolean)
      .join(' | ');
    console.log(line);
  }

  if (result?.nextCursor) {
    console.log(`nextCursor=${result.nextCursor}`);
  }

  console.log(`session=${sessionKey}`);
  console.log('quick_actions: open <n>, turns <n> --count 3, transcript <n> --out /tmp/file.txt, watch <n>');
}

function printReadHuman(result) {
  const thread = result?.thread || {};
  const turns = thread?.turns || [];
  const latestTurn = turns.length ? turns[turns.length - 1] : null;

  console.log(`threadId=${thread.id || 'unknown'}`);
  if (thread.title || thread.preview) console.log(`title=${short(thread.title || thread.preview, 180)}`);
  console.log(`cwd=${thread.cwd || '-'}`);
  console.log(`source=${thread.source || '-'}`);
  console.log(`status=${thread?.status?.type || thread?.status || 'unknown'}`);
  console.log(`updatedAt=${thread.updatedAt || '-'}`);
  if (thread.preview) console.log(`preview=${short(thread.preview, 180)}`);

  if (!latestTurn) {
    console.log('latestTurn=none');
    return;
  }

  console.log(`latestTurn.id=${latestTurn.id}`);
  console.log(`latestTurn.status=${latestTurn.status || 'unknown'}`);
  if (latestTurn.error) console.log(`latestTurn.error=${JSON.stringify(latestTurn.error)}`);

  let lastAgentText = null;
  for (let i = latestTurn.items.length - 1; i >= 0; i -= 1) {
    const item = latestTurn.items[i];
    if (item?.type === 'agentMessage' && item?.text) {
      lastAgentText = item.text;
      break;
    }
  }
  if (lastAgentText) {
    console.log(`latestTurn.lastAgent=${short(lastAgentText, 220)}`);
  }
}

function extractUserMessageText(item) {
  if (!item) return '';
  if (typeof item.text === 'string') return item.text;
  const content = Array.isArray(item.content) ? item.content : [];
  const parts = [];
  for (const block of content) {
    if (typeof block?.text === 'string' && block.text.trim()) {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

function summarizeTurn(turn, { fullText = false } = {}) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  let userText = '';
  let agentText = '';

  for (const item of items) {
    if (item?.type === 'userMessage') {
      const txt = extractUserMessageText(item);
      if (txt) userText = txt;
    }

    if (item?.type === 'agentMessage' && typeof item?.text === 'string' && item.text.trim()) {
      agentText = item.text;
    }
  }

  return {
    turnId: turn?.id || null,
    status: turn?.status || 'unknown',
    error: turn?.error || null,
    userText: fullText ? userText : short(userText, 500),
    agentText: fullText ? agentText : short(agentText, 1200),
  };
}

function printTurnsHuman(thread, turnsSummary, totalTurns, requestedCount) {
  console.log(`threadId=${thread?.id || 'unknown'}`);
  if (thread?.title || thread?.preview) console.log(`title=${short(thread.title || thread.preview, 180)}`);
  console.log(`turns.total=${totalTurns}`);
  console.log(`turns.showing=${turnsSummary.length}`);
  console.log(`turns.requested=${requestedCount}`);

  if (!turnsSummary.length) {
    console.log('turns=none');
    return;
  }

  for (const turn of turnsSummary) {
    console.log(`\n#${turn.index} turnId=${turn.turnId || '-'} status=${turn.status}`);
    if (turn.userText) console.log(`user=${turn.userText}`);
    if (turn.agentText) console.log(`agent=${turn.agentText}`);
    if (turn.error) console.log(`error=${JSON.stringify(turn.error)}`);
  }
}

function normalizeTurnsCount(value, fallback) {
  const parsed = parseIntSafe(value, fallback);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new BridgeError('E_BAD_INPUT', 'Invalid --count value. Use a positive integer.');
  }
  return Math.min(parsed, 100);
}

function extractTurnMessages(turn, { fullText = true } = {}) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const messages = [];

  for (const item of items) {
    if (item?.type === 'userMessage') {
      const text = extractUserMessageText(item);
      if (!text) continue;
      messages.push({
        role: 'User',
        text: fullText ? text : short(text, 1200),
      });
      continue;
    }

    if (item?.type === 'agentMessage' && typeof item?.text === 'string' && item.text.trim()) {
      messages.push({
        role: 'Codex',
        text: fullText ? item.text : short(item.text, 2000),
      });
    }
  }

  return messages;
}

function buildTranscriptText({ thread, turns, totalTurns, startIndex }) {
  const lines = [];
  lines.push('Codex Thread Transcript');
  lines.push(`threadId: ${thread?.id || 'unknown'}`);
  if (thread?.title || thread?.preview) {
    lines.push(`title: ${thread.title || deriveTitleFromPreview(thread.preview || '')}`);
  }
  lines.push(`generatedAt: ${new Date().toISOString()}`);
  lines.push(`turns.total: ${totalTurns}`);
  lines.push(`turns.included: ${turns.length}`);

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    const turnNumber = startIndex + i + 1;
    const status = turn?.status || 'unknown';
    const turnId = turn?.id || '-';

    lines.push('');
    lines.push(`--- Turn ${turnNumber} ---`);
    lines.push(`turnId: ${turnId}`);
    lines.push(`status: ${status}`);
    if (turn?.error) lines.push(`error: ${JSON.stringify(turn.error)}`);

    const messages = extractTurnMessages(turn, { fullText: true });
    if (!messages.length) {
      lines.push('(no user/assistant text messages captured in this turn)');
      continue;
    }

    for (const message of messages) {
      lines.push(`${message.role}:`);
      lines.push(message.text);
      lines.push('');
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function normalizeThreadIdForNotification(msg) {
  const params = msg?.params || {};
  return params.threadId || params?.thread?.id || params.conversationId || null;
}

function eventLine(msg, threadId) {
  const method = msg.method;
  const params = msg.params || {};

  if (method === 'item/agentMessage/delta') {
    return params.delta || '';
  }

  if (method === 'turn/started') {
    return `\n[turn started] ${params?.turn?.id || '-'}\n`;
  }

  if (method === 'turn/completed') {
    return `\n[turn completed] ${params?.turn?.status || 'unknown'}\n`;
  }

  if (method === 'item/completed' && params?.item?.type === 'agentMessage') {
    const text = params?.item?.text || '';
    return text ? `\n[final] ${text}\n` : '\n[final]\n';
  }

  if (method.startsWith('item/') || method.startsWith('turn/') || method.startsWith('thread/')) {
    return `[${method}] thread=${threadId}`;
  }

  if (method.startsWith('codex/event/')) {
    return `[${method}]`;
  }

  return null;
}

async function resolveAllowedRoots() {
  const envRootsRaw = process.env.CODEX_BRIDGE_ALLOWLIST;
  const roots = envRootsRaw
    ? envRootsRaw.split(',').map((x) => x.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_ROOTS;

  const resolved = [];
  for (const root of roots) {
    try {
      const real = await fs.realpath(root);
      resolved.push(real);
    } catch {
      // ignore non-existent roots
    }
  }
  return resolved;
}

async function assertCwdAllowed(cwdRaw) {
  const cwd = path.resolve(String(cwdRaw || DEFAULT_START_CWD));
  let realCwd;
  try {
    realCwd = await fs.realpath(cwd);
  } catch {
    throw new BridgeError('E_BAD_INPUT', `cwd does not exist or is not accessible: ${cwd}`);
  }

  const roots = await resolveAllowedRoots();
  const allowed = roots.some((root) => realCwd === root || realCwd.startsWith(`${root}${path.sep}`));
  if (!allowed) {
    throw new BridgeError('E_CWD_FORBIDDEN', 'cwd is outside allowed roots', {
      cwd: realCwd,
      allowedRoots: roots,
    });
  }

  return realCwd;
}

async function assertWritePathAllowed(outRaw) {
  const requested = path.resolve(String(outRaw || ''));
  const parentRequested = path.dirname(requested);

  let realParent;
  try {
    realParent = await fs.realpath(parentRequested);
  } catch {
    throw new BridgeError('E_BAD_INPUT', `Output parent does not exist or is not accessible: ${parentRequested}`);
  }

  const roots = await resolveAllowedRoots();
  const allowed = roots.some((root) => realParent === root || realParent.startsWith(`${root}${path.sep}`));
  if (!allowed) {
    throw new BridgeError('E_PATH_FORBIDDEN', 'Output path is outside allowed roots', {
      outPath: requested,
      resolvedParent: realParent,
      allowedRoots: roots,
    });
  }

  const safePath = path.join(realParent, path.basename(requested));

  try {
    const st = await fs.lstat(safePath);
    if (st.isSymbolicLink()) {
      throw new BridgeError('E_PATH_FORBIDDEN', 'Refusing to write to symlink output path', {
        outPath: safePath,
      });
    }
  } catch (err) {
    if (err instanceof BridgeError) throw err;
    // ENOENT is fine (new file).
  }

  return safePath;
}

function normalizeApprovalPolicy(raw) {
  const value = String(raw || 'on-request').trim();
  if (!VALID_APPROVAL_POLICIES.has(value)) {
    throw new BridgeError('E_BAD_INPUT', `Invalid --approval-policy: ${value}`);
  }
  return value;
}

function normalizeSandbox(raw) {
  const value = String(raw || 'workspace-write').trim();
  if (!VALID_SANDBOX.has(value)) {
    throw new BridgeError('E_BAD_INPUT', `Invalid --sandbox: ${value}`);
  }
  return value;
}

class CodexAppServerClient {
  constructor({ codexBin = 'codex', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.codexBin = codexBin;
    this.timeoutMs = timeoutMs;
    this.proc = null;
    this.rl = null;
    this.stderrBuffer = [];
    this.nextId = 1;
    this.pending = new Map();
    this.notificationHandlers = new Set();
    this.started = false;
  }

  async start() {
    if (this.started) return;

    this.proc = spawn(this.codexBin, ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    this.proc.on('error', (err) => {
      this._rejectAll(new BridgeError('E_INIT_FAILED', `Failed to spawn codex app-server: ${err.message}`));
    });

    this.proc.on('exit', (code, signal) => {
      const suffix = signal ? ` (signal ${signal})` : ` (code ${code})`;
      const stderrTail = this.stderrBuffer.slice(-8).join('\n');
      this._rejectAll(
        new BridgeError('E_SERVER_EXIT', `codex app-server exited${suffix}`, stderrTail ? { stderrTail } : null)
      );
    });

    this.proc.stderr.on('data', (chunk) => {
      const text = String(chunk || '');
      if (!text) return;
      this.stderrBuffer.push(text.trimEnd());
      if (this.stderrBuffer.length > 100) this.stderrBuffer.shift();
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => this._onLine(line));

    await this.request('initialize', {
      clientInfo: {
        name: 'openclaw_codex_bridge',
        title: 'OpenClaw Codex Bridge',
        version: BRIDGE_VERSION,
      },
    });

    this.notify('initialized', {});
    this.started = true;
  }

  onNotification(handler) {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  notify(method, params = {}) {
    this._write({ method, params });
  }

  request(method, params = {}, timeoutMs = this.timeoutMs) {
    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError('E_RPC_TIMEOUT', `Timed out waiting for ${method}`, { method, timeoutMs }));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, method });
      this._write({ id, method, params });
    });
  }

  async requestWithRetry(method, params = {}, { maxRetries = 3, baseDelayMs = 250 } = {}) {
    let attempt = 0;
    while (true) {
      try {
        return await this.request(method, params);
      } catch (err) {
        if (!(err instanceof BridgeError) || err.code !== 'E_RPC_OVERLOADED' || attempt >= maxRetries) {
          throw err;
        }

        const delay = baseDelayMs * (2 ** attempt) + Math.floor(Math.random() * 200);
        attempt += 1;
        await sleep(delay);
      }
    }
  }

  close() {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
    }
    this.started = false;
  }

  _write(msg) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new BridgeError('E_INIT_FAILED', 'app-server process is not writable');
    }
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  _onLine(line) {
    if (!line) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      const trimmed = String(line || '').slice(0, 200);
      if (trimmed) {
        process.stderr.write(`[codex_tasks] non-JSON line from app-server: ${trimmed}\n`);
      }
      return;
    }

    if (Object.prototype.hasOwnProperty.call(msg, 'id')) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;

      clearTimeout(pending.timer);
      this.pending.delete(msg.id);

      if (msg.error) {
        const code = msg.error?.code === -32001 ? 'E_RPC_OVERLOADED' : 'E_RPC_ERROR';
        pending.reject(new BridgeError(code, msg.error?.message || 'RPC error', { method: pending.method }, msg.error));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.method) {
      for (const h of this.notificationHandlers) {
        try {
          h(msg);
        } catch {
          // ignore
        }
      }
    }
  }

  _rejectAll(err) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }
}

async function findActiveTurnId(client, threadId) {
  const result = await client.requestWithRetry('thread/read', { threadId, includeTurns: true });
  const turns = result?.thread?.turns || [];
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i]?.status === 'inProgress') return turns[i].id;
  }
  return null;
}

async function waitForTurnCompletion(client, threadId, turnId, waitTimeoutSec, outputJson = false) {
  let done = false;
  let timedOut = false;
  let status = 'inProgress';
  let lastAgentText = '';
  let eventCount = 0;

  const completionPromise = new Promise((resolve) => {
    const off = client.onNotification((msg) => {
      const nThreadId = normalizeThreadIdForNotification(msg);
      if (nThreadId && nThreadId !== threadId) return;

      const params = msg.params || {};
      if (params.turnId && params.turnId !== turnId) return;

      eventCount += 1;

      if (msg.method === 'item/agentMessage/delta') {
        lastAgentText += params.delta || '';
      }

      if (msg.method === 'item/completed' && params?.item?.type === 'agentMessage' && params?.item?.text) {
        lastAgentText = params.item.text;
      }

      if (msg.method === 'turn/completed') {
        status = params?.turn?.status || 'completed';
        done = true;
        off();
        resolve();
      }

      if (!outputJson && msg.method === 'item/agentMessage/delta') {
        process.stdout.write(params.delta || '');
      }
    });

    setTimeout(() => {
      if (done) return;
      timedOut = true;
      off();
      resolve();
    }, waitTimeoutSec * 1000);
  });

  await completionPromise;
  return { done, timedOut, status, lastAgentText, eventCount };
}

async function cmdList(client, args, outputJson, sessionKey) {
  const requestedLimitRaw = parseIntSafe(args.limit, 20);
  const requestedLimit = Number.isInteger(requestedLimitRaw) && requestedLimitRaw > 0
    ? Math.min(requestedLimitRaw, 500)
    : 20;

  const scanLimitRaw = parseIntSafe(args['scan-limit'], requestedLimit);
  const scanLimit = Number.isInteger(scanLimitRaw) && scanLimitRaw > 0
    ? Math.min(scanLimitRaw, 500)
    : requestedLimit;

  const maxPagesRaw = parseIntSafe(args['max-pages'], 1);
  const maxPages = Number.isInteger(maxPagesRaw) && maxPagesRaw > 0
    ? Math.min(maxPagesRaw, 50)
    : 1;

  const baseParams = {};
  if (args.cwd) baseParams.cwd = await assertCwdAllowed(args.cwd);
  if (args.archived !== undefined) baseParams.archived = parseBool(args.archived, false);

  const allRows = [];
  let fetchedPages = 0;
  let cursor = args.cursor ? String(args.cursor) : null;
  let nextCursor = null;

  while (fetchedPages < maxPages) {
    const params = {
      ...baseParams,
      limit: scanLimit,
    };
    if (cursor) params.cursor = cursor;

    const page = await client.requestWithRetry('thread/list', params);
    const pageRows = Array.isArray(page?.data) ? page.data : [];
    allRows.push(...pageRows);

    nextCursor = page?.nextCursor || null;
    fetchedPages += 1;

    if (!nextCursor) break;
    cursor = String(nextCursor);
  }

  const titleMap = await loadThreadNameMap();
  const sortedRows = [...allRows]
    .sort((a, b) => Number(b?.updatedAt || 0) - Number(a?.updatedAt || 0))
    .map((row) => ({
      ...row,
      title: titleMap.get(String(row?.id || '')) || deriveTitleFromPreview(row?.preview || ''),
    }));

  const includeProbes = parseBool(args['include-probes'], false);
  const excludeOriginatorsRaw = args['exclude-originators']
    ? String(args['exclude-originators'])
    : '';
  const excludeOriginators = new Set(
    excludeOriginatorsRaw
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
  );

  let finalRows = sortedRows;
  if (excludeOriginators.size > 0 || !includeProbes) {
    const rowsWithOriginator = await Promise.all(
      sortedRows.map(async (row) => {
        const originator = await loadOriginatorByRolloutPath(row?.path);
        return { ...row, originator: originator || null };
      })
    );

    finalRows = rowsWithOriginator.filter((row) => {
      if (!row) return false;
      if (row.originator && excludeOriginators.has(String(row.originator))) return false;
      if (!includeProbes && isLikelyProbeThread(row)) return false;
      return true;
    });
  }

  const trimmedRows = finalRows.slice(0, requestedLimit);
  const hasLocalRemainder = finalRows.length > trimmedRows.length;
  const effectiveNextCursor = nextCursor || (hasLocalRemainder ? '__local_more__' : null);

  const sortedResult = {
    data: trimmedRows,
    nextCursor: effectiveNextCursor,
    hasMore: Boolean(effectiveNextCursor),
    fetchedPages,
    scannedCount: allRows.length,
  };
  const savedState = await saveState(sessionKey, sortedResult);

  if (outputJson) {
    return printJson({ ...sortedResult, session: savedState.sessionKey });
  }

  printListHuman(sortedResult, sessionKey);
}

async function cmdRead(client, args, outputJson, sessionKey) {
  const state = await loadState(sessionKey);
  const threadId = pickThreadId(args, state);
  const includeTurns = parseBool(args['include-turns'], true);

  const result = await client.requestWithRetry('thread/read', { threadId, includeTurns });
  const titleMap = await loadThreadNameMap();
  const thread = result?.thread || {};
  const enriched = {
    ...result,
    thread: {
      ...thread,
      title: titleMap.get(String(threadId)) || deriveTitleFromPreview(thread?.preview || ''),
    },
  };

  if (outputJson) {
    return printJson({ ...enriched, session: sessionKey, resolvedThreadId: threadId });
  }

  printReadHuman(enriched);
}

async function cmdTurns(client, args, outputJson, sessionKey) {
  const state = await loadState(sessionKey);
  const threadId = pickThreadId(args, state);
  const requestedCount = normalizeTurnsCount(args.count, 3);
  const fullText = parseBool(args.full, false);

  const result = await client.requestWithRetry('thread/read', { threadId, includeTurns: true });
  const titleMap = await loadThreadNameMap();
  const thread = result?.thread || {};
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const selected = turns.slice(Math.max(0, turns.length - requestedCount));

  const turnsSummary = selected.map((turn, idx) => ({
    index: turns.length - selected.length + idx + 1,
    ...summarizeTurn(turn, { fullText }),
  }));

  const payload = {
    ok: true,
    action: 'turns',
    session: sessionKey,
    resolvedThreadId: threadId,
    thread: {
      id: thread?.id || threadId,
      title: titleMap.get(String(threadId)) || deriveTitleFromPreview(thread?.preview || ''),
      preview: thread?.preview || '',
      updatedAt: thread?.updatedAt || null,
      cwd: thread?.cwd || null,
    },
    totalTurns: turns.length,
    requestedCount,
    showingCount: turnsSummary.length,
    turns: turnsSummary,
  };

  if (outputJson) {
    return printJson(payload);
  }

  printTurnsHuman(payload.thread, turnsSummary, turns.length, requestedCount);
}

async function cmdTranscript(client, args, outputJson, sessionKey) {
  const state = await loadState(sessionKey);
  const threadId = pickThreadId(args, state);
  const fullText = parseBool(args.full, true);
  const requestedCount = args.count !== undefined ? normalizeTurnsCount(args.count, 20) : null;
  const outPath = args.out ? await assertWritePathAllowed(args.out) : null;

  const result = await client.requestWithRetry('thread/read', { threadId, includeTurns: true });
  const titleMap = await loadThreadNameMap();
  const thread = result?.thread || {};
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const selected = requestedCount
    ? turns.slice(Math.max(0, turns.length - requestedCount))
    : turns;
  const startIndex = turns.length - selected.length;

  const transcriptTurns = fullText
    ? selected
    : selected.map((turn) => ({
        ...turn,
        items: (Array.isArray(turn?.items) ? turn.items : []).map((item) => {
          if (item?.type === 'userMessage') {
            const text = extractUserMessageText(item);
            return {
              ...item,
              text: short(text, 1200),
              content: [{ type: 'text', text: short(text, 1200) }],
            };
          }
          if (item?.type === 'agentMessage' && typeof item?.text === 'string') {
            return { ...item, text: short(item.text, 2000) };
          }
          return item;
        }),
      }));

  const transcript = buildTranscriptText({
    thread: {
      ...thread,
      id: thread?.id || threadId,
      title: titleMap.get(String(threadId)) || deriveTitleFromPreview(thread?.preview || ''),
    },
    turns: transcriptTurns,
    totalTurns: turns.length,
    startIndex,
  });

  if (outPath) {
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, transcript, 'utf8');
  }

  const payload = {
    ok: true,
    action: 'transcript',
    session: sessionKey,
    resolvedThreadId: threadId,
    totalTurns: turns.length,
    includedTurns: transcriptTurns.length,
    count: requestedCount,
    filePath: outPath || null,
    transcript: outPath ? null : transcript,
  };

  if (outputJson) {
    return printJson(payload);
  }

  if (outPath) {
    console.log(`saved transcript=${outPath} turns=${transcriptTurns.length}/${turns.length}`);
    return;
  }

  process.stdout.write(transcript);
}

async function cmdWatch(client, args, outputJson, sessionKey) {
  const state = await loadState(sessionKey);
  const threadId = pickThreadId(args, state);
  const timeoutSec = parseIntSafe(args.timeout, DEFAULT_WATCH_TIMEOUT_SEC);
  const rawEvents = parseBool(args['raw-events'], false);

  await client.requestWithRetry('thread/resume', { threadId });

  const startedAt = Date.now();
  let eventCount = 0;

  const off = client.onNotification((msg) => {
    const nThreadId = normalizeThreadIdForNotification(msg);
    if (nThreadId && nThreadId !== threadId) return;

    eventCount += 1;

    if (rawEvents || outputJson) {
      process.stdout.write(`${JSON.stringify(msg)}\n`);
      return;
    }

    const line = eventLine(msg, threadId);
    if (!line) return;

    if (msg.method === 'item/agentMessage/delta') {
      process.stdout.write(line);
    } else {
      process.stdout.write(`${line}\n`);
    }
  });

  await sleep(timeoutSec * 1000);
  off();

  if (!rawEvents && !outputJson) {
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    console.log(`\n[watch ended] thread=${threadId} events=${eventCount} elapsed=${elapsedSec}s`);
  }
}

async function cmdStart(client, args, outputJson, sessionKey) {
  const prompt = args.prompt || args.text;
  if (!prompt) {
    throw new BridgeError('E_BAD_INPUT', 'Missing required flag: --prompt');
  }

  const cwd = await assertCwdAllowed(args.cwd || DEFAULT_START_CWD);
  const model = args.model ? String(args.model) : undefined;
  const approvalPolicy = normalizeApprovalPolicy(args['approval-policy']);
  const sandbox = normalizeSandbox(args.sandbox);
  const wait = parseBool(args.wait, true);
  const waitTimeoutSec = parseIntSafe(args['wait-timeout'], DEFAULT_WAIT_TIMEOUT_SEC);

  const threadStartParams = {
    cwd,
    approvalPolicy,
    sandbox,
  };
  if (model) threadStartParams.model = model;

  const threadResult = await client.requestWithRetry('thread/start', threadStartParams);
  const threadId = threadResult?.thread?.id;
  if (!threadId) {
    throw new BridgeError('E_RPC_ERROR', 'thread/start did not return thread id');
  }

  const turnResult = await client.requestWithRetry('turn/start', {
    threadId,
    input: [{ type: 'text', text: String(prompt) }],
  });

  const turnId = turnResult?.turn?.id;
  if (!turnId) {
    throw new BridgeError('E_RPC_ERROR', 'turn/start did not return turn id');
  }

  const base = {
    ok: true,
    action: 'start',
    session: sessionKey,
    threadId,
    turnId,
    cwd,
    approvalPolicy,
    sandbox,
    wait,
    status: turnResult?.turn?.status || 'inProgress',
  };

  if (!wait) {
    if (outputJson) {
      printJson(base);
    } else {
      console.log(`started thread=${threadId} turn=${turnId} status=${base.status}`);
    }
    return;
  }

  if (!outputJson) {
    console.log(`[waiting] thread=${threadId} turn=${turnId} timeout=${waitTimeoutSec}s`);
  }

  const waited = await waitForTurnCompletion(client, threadId, turnId, waitTimeoutSec, outputJson);

  const payload = {
    ...base,
    done: waited.done,
    timedOut: waited.timedOut,
    status: waited.timedOut ? 'inProgress' : waited.status,
    lastAgentText: waited.lastAgentText || '',
    events: waited.eventCount,
  };

  if (outputJson) {
    printJson(payload);
  } else {
    if (waited.lastAgentText) process.stdout.write('\n');
    console.log(`[done] status=${payload.status} timedOut=${payload.timedOut} events=${payload.events}`);
    if (payload.lastAgentText) {
      console.log(`[final] ${short(payload.lastAgentText, 400)}`);
    }
  }
}

async function cmdReply(client, args, outputJson, sessionKey) {
  const text = args.text || args.prompt;
  if (!text) {
    throw new BridgeError('E_BAD_INPUT', 'Missing required flag: --text');
  }

  const state = await loadState(sessionKey);
  const threadId = pickThreadId(args, state);
  const wait = parseBool(args.wait, true);
  const waitTimeoutSec = parseIntSafe(args['wait-timeout'], DEFAULT_WAIT_TIMEOUT_SEC);

  await client.requestWithRetry('thread/resume', { threadId });

  const turnResult = await client.requestWithRetry('turn/start', {
    threadId,
    input: [{ type: 'text', text: String(text) }],
  });

  const turnId = turnResult?.turn?.id;
  if (!turnId) {
    throw new BridgeError('E_RPC_ERROR', 'turn/start did not return turn id');
  }

  const base = {
    ok: true,
    action: 'reply',
    session: sessionKey,
    threadId,
    turnId,
    wait,
    status: turnResult?.turn?.status || 'inProgress',
  };

  if (!wait) {
    if (outputJson) {
      printJson(base);
    } else {
      console.log(`replied thread=${threadId} turn=${turnId} status=${base.status}`);
    }
    return;
  }

  if (!outputJson) {
    console.log(`[waiting] thread=${threadId} turn=${turnId} timeout=${waitTimeoutSec}s`);
  }

  const waited = await waitForTurnCompletion(client, threadId, turnId, waitTimeoutSec, outputJson);
  const payload = {
    ...base,
    done: waited.done,
    timedOut: waited.timedOut,
    status: waited.timedOut ? 'inProgress' : waited.status,
    lastAgentText: waited.lastAgentText || '',
    events: waited.eventCount,
  };

  if (outputJson) {
    printJson(payload);
  } else {
    if (waited.lastAgentText) process.stdout.write('\n');
    console.log(`[done] status=${payload.status} timedOut=${payload.timedOut} events=${payload.events}`);
    if (payload.lastAgentText) {
      console.log(`[final] ${short(payload.lastAgentText, 400)}`);
    }
  }
}

async function cmdSteer(client, args, outputJson, sessionKey) {
  const text = args.text || args.prompt;
  if (!text) {
    throw new BridgeError('E_BAD_INPUT', 'Missing required flag: --text');
  }

  const state = await loadState(sessionKey);
  const threadId = pickThreadId(args, state);

  await client.requestWithRetry('thread/resume', { threadId });

  let turnId = args['turn-id'] ? String(args['turn-id']) : null;
  if (!turnId) {
    turnId = await findActiveTurnId(client, threadId);
    if (!turnId) {
      throw new BridgeError('E_TURN_NOT_ACTIVE', 'No active inProgress turn found. Provide --turn-id or start a running turn.');
    }
  }

  const result = await client.requestWithRetry('turn/steer', {
    threadId,
    expectedTurnId: turnId,
    input: [{ type: 'text', text: String(text) }],
  });

  const payload = {
    ok: true,
    action: 'steer',
    session: sessionKey,
    threadId,
    turnId: result?.turnId || result?.turn?.id || turnId,
  };

  if (outputJson) {
    printJson(payload);
  } else {
    console.log(`steered thread=${threadId} turn=${payload.turnId || turnId}`);
  }
}

async function cmdInterrupt(client, args, outputJson, sessionKey) {
  const confirmed = parseBool(args.confirm, false);
  if (!confirmed) {
    throw new BridgeError('E_BAD_INPUT', 'interrupt requires --confirm');
  }

  const state = await loadState(sessionKey);
  const threadId = pickThreadId(args, state);

  await client.requestWithRetry('thread/resume', { threadId });

  let turnId = args['turn-id'] ? String(args['turn-id']) : null;
  if (!turnId) {
    turnId = await findActiveTurnId(client, threadId);
    if (!turnId) {
      throw new BridgeError('E_TURN_NOT_ACTIVE', 'No active inProgress turn found. Provide --turn-id or start a running turn.');
    }
  }

  await client.requestWithRetry('turn/interrupt', { threadId, turnId });

  const payload = {
    ok: true,
    action: 'interrupt',
    session: sessionKey,
    threadId,
    turnId,
  };

  if (outputJson) {
    printJson(payload);
  } else {
    console.log(`interrupted thread=${threadId} turn=${turnId}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];

  if (!command || ['-h', '--help', 'help'].includes(command)) {
    usage();
    process.exit(0);
  }

  const outputJson = parseBool(args.json, false);
  const timeoutMs = parseIntSafe(args['timeout-ms'], DEFAULT_TIMEOUT_MS);
  const codexBin = args['codex-bin'] ? String(args['codex-bin']) : 'codex';
  const sessionKey = sanitizeSessionKey(args.session || 'default');

  const client = new CodexAppServerClient({ timeoutMs, codexBin });

  try {
    await client.start();

    if (command === 'list') {
      await cmdList(client, args, outputJson, sessionKey);
    } else if (command === 'read' || command === 'open') {
      await cmdRead(client, args, outputJson, sessionKey);
    } else if (command === 'turns') {
      await cmdTurns(client, args, outputJson, sessionKey);
    } else if (command === 'transcript') {
      await cmdTranscript(client, args, outputJson, sessionKey);
    } else if (command === 'watch') {
      await cmdWatch(client, args, outputJson, sessionKey);
    } else if (command === 'start') {
      await cmdStart(client, args, outputJson, sessionKey);
    } else if (command === 'reply') {
      await cmdReply(client, args, outputJson, sessionKey);
    } else if (command === 'steer') {
      await cmdSteer(client, args, outputJson, sessionKey);
    } else if (command === 'interrupt') {
      await cmdInterrupt(client, args, outputJson, sessionKey);
    } else {
      throw new BridgeError('E_BAD_INPUT', `Unknown command: ${command}`);
    }
  } catch (err) {
    const e = err instanceof BridgeError ? err : new BridgeError('E_UNKNOWN', err?.message || 'Unknown error');
    if (outputJson) {
      printJson({ ok: false, error: e.toJSON() });
    } else {
      console.error(`[${e.code}] ${e.message}`);
      if (e.details) console.error(`details=${JSON.stringify(e.details)}`);
      if (e.upstream) console.error(`upstream=${JSON.stringify(e.upstream)}`);
    }
    process.exitCode = 1;
  } finally {
    client.close();
  }
}

main();

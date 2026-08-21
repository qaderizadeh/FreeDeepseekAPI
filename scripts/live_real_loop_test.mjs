#!/usr/bin/env node
// Real interaction driver (not simulation):
// - Connects to the proxy /v1/messages endpoint (what Claude Code uses)
// - Provides a real Bash tool: executes actual shell commands via child_process
// - Provides real read_file / write_file / list_files tools over the real FS
// - Runs a long multi-turn agentic loop until the model stops or max turns
// - Task mirrors the real-world session: start the marketmind dev server and
//   verify it serves HTTP 200 — commands genuinely fail (self-kill pkill,
//   port conflicts), which stresses the loop breaker + tool-failure reminders.
//
// Usage: node scripts/live_real_loop_test.mjs   (proxy must be running)

import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:9665';
const MODEL = process.env.MODEL || 'deepseek-chat';
const MAX_TURNS = parseInt(process.env.MAX_TURNS || '14', 10);
// IMPORTANT: read the task from a FILE, never from an env var set inline in the
// shell command. If the driver's own command line contains the word "vite" and
// the model runs `pkill -f vite`, the driver's parent shell gets killed too —
// the very self-kill footgun this test exists to reproduce. (Real Claude Code
// survives because its own process is `claude`, not the task text.)
const TASK_FILE = process.env.TASK_FILE || '';
const DEFAULT_TASK = 'Start the vite dev server for the project at /home/runner/workspace/marketmind and verify it responds with HTTP 200 on http://localhost:5173. Make sure no stale vite process is running first, then report the final URL and the HTTP status you measured.';
const TASK = TASK_FILE ? fs.readFileSync(TASK_FILE, 'utf8').trim() : DEFAULT_TASK;

const WORKDIR = '/home/runner/workspace/marketmind';

// Real tool implementations -------------------------------------------------
function runBash(command, cwd = WORKDIR) {
  // `pkill -f <pattern>` matches the FULL command line of every process —
  // including this child process whose command line contains the pattern.
  // We run via a detached shell so a self-kill is observable, not fatal to us.
  try {
    const out = execSync(`cd ${JSON.stringify(cwd)} && ${command}`, {
      encoding: 'utf8',
      timeout: 25000,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: '/bin/bash',
    });
    return { exit: 0, stdout: String(out).slice(0, 4000) };
  } catch (e) {
    const stdout = String(e.stdout || '').slice(0, 2000);
    const stderr = String(e.stderr || '').slice(0, 2000);
    return { exit: e.status ?? 1, stdout, stderr: stderr || (e.message || '').slice(0, 1000) };
  }
}

function readFileReal(p) {
  try {
    const abs = path.resolve(p.startsWith('/') ? p : path.join(WORKDIR, p));
    if (!fs.existsSync(abs)) return `Error: file not found: ${abs}`;
    const content = fs.readFileSync(abs, 'utf8');
    return `File: ${abs}\n${content.slice(0, 6000)}`;
  } catch (e) {
    return `Error reading ${p}: ${e.message}`;
  }
}

function writeFileReal(p, content) {
  try {
    const abs = path.resolve(p.startsWith('/') ? p : path.join(WORKDIR, p));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, String(content ?? ''));
    return `Wrote ${fs.statSync(abs).size} bytes to ${abs}`;
  } catch (e) {
    return `Error writing ${p}: ${e.message}`;
  }
}

function listFilesReal(p) {
  try {
    const abs = path.resolve(p.startsWith('/') ? p : path.join(WORKDIR, p));
    if (!fs.existsSync(abs)) return `Error: not found: ${abs}`;
    return fs.readdirSync(abs).slice(0, 60).join('\n');
  } catch (e) {
    return `Error listing ${p}: ${e.message}`;
  }
}

function executeTool(name, args) {
  const a = args || {};
  switch (name) {
    case 'Bash':
    case 'run_command':
      return runBash(String(a.command || a.cmd || ''));
    case 'read_file':
      return readFileReal(String(a.path || a.file_path || ''));
    case 'write_file':
      return writeFileReal(String(a.path || a.file_path || ''), a.content);
    case 'list_files':
      return listFilesReal(String(a.path || a.dir_path || '.'));
    default:
      return `Error: unknown tool ${name}`;
  }
}

const TOOLS = [
  { name: 'Bash', description: 'Run a shell command in the project directory. Use for npm run dev, curl checks, pkill, anything terminal-based.', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  { name: 'read_file', description: 'Read a file from disk.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'write_file', description: 'Write a file to disk.', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'list_files', description: 'List files in a directory.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
];

const SESSION_ID = `real-loop-${Date.now()}`; // stable per run — session reuse across turns

async function callMessages(messages) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), 180000);
  try {
    const resp = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 512,
        metadata: { user_id: SESSION_ID },
        messages,
        tools: TOOLS,
        stream: false,
      }),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: resp.status, ok: resp.ok, text, json };
  } finally { clearTimeout(timer); }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  console.log(`\n===== REAL INTERACTION TEST =====`);
  console.log(`model: ${MODEL} | max turns: ${MAX_TURNS}`);
  console.log(`task: ${TASK.slice(0, 120)}...\n`);

  // messages in Anthropic format; tool results come back as tool_result blocks
  let messages = [{ role: 'user', content: TASK }];
  let turns = 0;
  let toolCalls = 0;
  const history = [];

  while (turns < MAX_TURNS) {
    turns++;
    // DeepSeek web occasionally returns malformed markup on the first attempt;
    // retry the same turn a few times before giving up (fresh session each time
    // via a new metadata user id is handled by the proxy's agent id = user_id).
    let r = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      r = await callMessages(messages);
      if (r.ok || r.status !== 502) break;
      console.log(`TURN ${turns} attempt ${attempt} HTTP 502 (malformed/empty) — retrying in 4s`);
      await sleep(4000);
    }
    if (!r.ok) {
      console.log(`TURN ${turns} HTTP ${r.status}: ${r.text.slice(0, 300)}`);
      if (r.status === 429) { console.log('rate limited — waiting 45s'); await sleep(45000); continue; }
      break;
    }
    const blocks = r.json?.content || [];
    const textBlocks = blocks.filter(b => b.type === 'text').map(b => b.text).join(' ').trim();
    const toolUse = blocks.find(b => b.type === 'tool_use');

    if (!toolUse) {
      // Model finished: final summary
      console.log(`TURN ${turns} END_TURN (final answer): ${textBlocks.replace(/\s+/g, ' ').slice(0, 300)}`);
      break;
    }

    toolCalls++;
    const name = toolUse.name;
    const args = toolUse.input || {};
    const result = executeTool(name, args);
    const resultText = typeof result === 'string' ? result
      : `exit=${result.exit}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`.trim();

    console.log(`TURN ${turns} -> ${name} ${JSON.stringify(args).slice(0, 140)}`);
    console.log(`   result: ${resultText.replace(/\s+/g, ' ').slice(0, 160)}`);
    if (/pkill/i.test(JSON.stringify(args))) console.log('   ^ contains pkill (self-kill footgun candidate)');

    // Append assistant tool_use + user tool_result (real execution result)
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: toolUse.id, name, input: args }],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: resultText }],
    });
    history.push({ turn: turns, tool: name, args, result: resultText.slice(0, 120) });
    await sleep(2500); // be gentle on the free-tier rate limit
  }

  console.log(`\n===== SUMMARY =====`);
  console.log(`turns: ${turns} | tool calls executed for real: ${toolCalls}`);
  console.log(`tools used: ${[...new Set(history.map(h => h.tool))].join(', ')}`);
  if (history.some(h => /pkill/i.test(h.args))) console.log('pkill attempted (self-kill footgun present in this env)');
  console.log('done.');
}

main().catch(e => { console.error('driver error:', e.message); process.exit(1); });

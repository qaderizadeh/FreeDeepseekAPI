# DeepSeek Web API Proxy — Complete Documentation

## Overview

This project reverse-engineers the **DeepSeek Web chat API** (`chat.deepseek.com`) and exposes it as OpenAI-, Anthropic-, and Responses-compatible local API endpoints. Compatible clients (Claude Code, Hermes agents, OpenAI SDK/Responses-style clients, Open WebUI, LiteLLM, custom scripts) can use DeepSeek's free web model as if it were a paid API — including tool calling, streaming, reasoning output, and multi-session support.

**Server:** local Node.js HTTP server (`server.js`) on port **9655** (configurable via `PORT`)
**Transport:** zero npm dependencies, Node.js 18+
**Auth:** a logged-in DeepSeek Web account (browser session) stored in `deepseek-auth.json`

---

## 1. Architecture

```
┌──────────────┐   POST /v1/chat/completions    ┌──────────────────┐
│              │  POST /v1/messages             │                  │
│  Client      │  POST /v1/responses            │  FreeDeepseekAPI │
│  (Claude Code│ ─────────────────────────────► │  proxy           │
│   / SDK /    │   {messages, tools, stream}    │  (port 9655)     │
│   Open WebUI)│ ◄───────────────────────────── │  Node.js HTTP    │
│              │   {choices[] / content blocks /│  server.js       │
└──────────────┘    output}                     │                  │
                                                └────────┬─────────┘
                                                         │
                              ┌──────────────────────────┼──────────────────┐
                              │                          │                  │
                              ▼                          ▼                  ▼
                   ┌────────────────────┐     ┌──────────────────┐
                   │  PoW Challenge     │     │  Chat Completion │
                   │  /api/v0/chat/     │     │  /api/v0/chat/   │
                   │  create_pow_       │     │  completion      │
                   │  challenge         │     │  (SSE)           │
                   └────────────────────┘     └──────────────────┘
                                                         │
                                                         ▼
                                               ┌──────────────────┐
                                               │  DeepSeek Web    │
                                               │  chat.deepseek   │
                                               │  .com            │
                                               │  (free model)    │
                                               └──────────────────┘
```

---

## 2. DeepSeek Web API Endpoints (Reverse-Engineered)

These are the internal endpoints the proxy calls. **Not official** — obtained by reverse-engineering the DeepSeek web app's network traffic. The proxy keeps this layer entirely internal; clients only ever see the local HTTP API.

### 2.1 Create PoW Challenge

```
POST https://chat.deepseek.com/api/v0/chat/create_pow_challenge

Headers:
  Authorization: Bearer <token>
  x-hif-dliq: <hif_dliq>
  x-hif-leim: <hif_leim>
  Cookie: ds_session_id=<id>; smidV2=<smidV2>
  Content-Type: application/json

Body:
{
  "target_path": "/api/v0/chat/completion",
  "scene": "completion_like"
}

Response:
{
  "data": {
    "biz_data": {
      "challenge": {
        "algorithm": "...",
        "challenge": "...",
        "salt": "...",
        "signature": "...",
        "difficulty": <int>,
        "expire_at": <timestamp>
      }
    }
  }
}
```

### 2.2 Create Chat Session

```
POST https://chat.deepseek.com/api/v0/chat_session/create

Headers: Same as above
Body: {}

Response:
{
  "data": {
    "biz_data": {
      "id": "uuid-session-id"   ← used as chat_session_id
    }
  }
}
```

### 2.3 Chat Completion (Streaming SSE)

```
POST https://chat.deepseek.com/api/v0/chat/completion

Headers:
  ...same as above...
  X-DS-PoW-Response: <base64 encoded PoW answer>

Body:
{
  "chat_session_id": "uuid",          ← from session/create
  "parent_message_id": <int|null>,    ← threading (null = first message)
  "model_type": "default" | "expert",
  "prompt": "<user message text>",
  "ref_file_ids": [],
  "thinking_enabled": false,
  "search_enabled": false,
  "action": null,
  "preempt": false
}

Response: Server-Sent Events (SSE)

data: {"p": "response/metadata", "v": {"response": {"message_id": <int>, "content": "<first chars>"}}}
data: {"p": "response/content", "v": "more text chars..."}
data: {"p": "response/content", "v": "more text chars..."}
...
data: {"p": "response/done"}
```

**Key Points:**
- `parent_message_id` is an **integer**, NOT a string — tracks the conversation tree
- On first call, `parent_message_id` is `null`
- The first SSE event (metadata) contains the first characters of content; subsequent `response/content` events append more
- On session reuse, the first 2 characters arrive in the metadata content, the rest in content events

### 2.4 Proof-of-Work (SHA3 Wasm)

Each API call requires solving a PoW challenge using a WASM module (`lib/pow.js`):

```
WASM URL: https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.<hash>.wasm

Function: wasm_solve(sp, cBytes_ptr, cBytes_len, pBytes_ptr, pBytes_len, difficulty)
Input: challenge bytes + prefix (salt + "_" + expire_at + "_" + challenge)
Output: answer (integer via Float64 view at stack pointer + 8)
```

The solver compiles the WASM module **once** and caches it per URL; each solve spins up a fresh instance with clean linear memory. The WASM fetch has a hard timeout so a stalled CDN can never hang a request.

---

## 3. Proxy Endpoints

### 3.1 Health Check

```
GET /health
GET /

Response:
{
  "status": "ok",
  "version": "<semver>",
  "config_ready": true,
  "accounts": <int>,        ← number of configured auth accounts
  "models": [<supported aliases>],
  ...
}
```

### 3.2 List Models

```
GET /v1/models

Response:
{
  "data": [
    { "id": "deepseek-chat", "object": "model", "created": <timestamp>, "owned_by": "deepseek-web" },
    { "id": "deepseek-reasoner", ... },
    { "id": "deepseek-v4-pro", ... },
    ...
  ]
}
```

Only aliases verified to work through the proxy are listed. `GET /v1/model-capabilities` returns the full alias → web-mode mapping, capabilities (reasoning/search), and the real upstream model name.

### 3.3 Chat Completions — OpenAI-Compatible

```
POST /v1/chat/completions

Headers:
  Content-Type: application/json
  Authorization: Bearer <proxy api key if set>    ← optional unless PROXY_API_KEY is configured
  x-agent-session: <agent id>                      ← optional session isolation

Body (OpenAI-compatible):
{
  "model": "deepseek-chat",
  "messages": [{"role": "system", "content": "..."}, {"role": "user", "content": "..."}],
  "tools": [ { "type": "function", "function": { "name": "...", "description": "...", "parameters": {...} } } ],
  "stream": true|false,
  "user": "agent-id"                               ← optional session key
}

Response (non-stream):
{
  "id": "ds-<timestamp>",
  "object": "chat.completion",
  "created": <unix_ts>,
  "model": "deepseek-chat",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": "..." | null,                    ← null for tool calls
      "reasoning_content": "..." | undefined,     ← reasoning models
      "tool_calls": [...] | undefined             ← tool calls
    },
    "finish_reason": "stop" | "tool_calls"
  }],
  "usage": {
    "prompt_tokens": <int>,
    "completion_tokens": <int>,
    "total_tokens": <int>,
    "completion_tokens_details": { "reasoning_tokens": <int> }   ← approximate
  }
}

Response (stream): OpenAI SSE chunks, ending with data: [DONE]
```

### 3.4 Anthropic Messages Shim — Claude Code / Anthropic SDK

```
POST /v1/messages

Request:
{
  "model": "deepseek-chat",
  "max_tokens": 1024,
  "system": "optional system prompt",
  "messages": [{"role":"user","content":"Hello"}],
  "tools": [ { "name": "get_time", "description": "...", "input_schema": {...} } ],
  "stream": true|false,
  "metadata": {"user_id": "agent-session-id"}
}

Non-stream response uses Anthropic content blocks:
{
  "type": "message",
  "role": "assistant",
  "content": [{"type":"text","text":"..."}] | [{"type":"tool_use","id":"call_...","name":"...","input":{...}}],
  "stop_reason": "end_turn" | "tool_use",
  "usage": {"input_tokens": <int>, "output_tokens": <int>}
}

Streaming response emits Anthropic-style SSE events:
  event: message_start
  event: content_block_start
  event: content_block_delta
  event: content_block_stop
  event: message_delta
  event: message_stop
```

Claude Code direct backend example:

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:9655"
export ANTHROPIC_AUTH_TOKEN="dummy-key"
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
claude --model deepseek-chat
```

> **Trap:** send Anthropic-format tools (`name` + `input_schema`) to this endpoint. OpenAI-format `tools` are filtered out by `normalizeAnthropicTools`, and the model never sees them.

### 3.5 OpenAI Responses API Shim

```
POST /v1/responses

Request:
{
  "model": "deepseek-chat",
  "input": "Hello" | [{"role":"user","content":"Hello"}],
  "instructions": "optional system prompt",
  "tools": [{"type":"function","name":"...","parameters":{...}}],
  "stream": true|false
}

Response:
{
  "id": "resp_<timestamp>",
  "object": "response",
  "status": "completed",
  "model": "deepseek-chat",
  "output": [...],
  "output_text": "...",
  "usage": {
    "input_tokens": <int>,
    "output_tokens": <int>,
    "output_tokens_details": {"reasoning_tokens": <int>}
  }
}

Streaming response emits Responses-style events:
  event: response.created
  event: response.output_item.added
  event: response.output_text.delta
  event: response.output_text.done
  event: response.completed
```

### 3.6 Tool Calling Compatibility

The proxy accepts these tool schemas:

- OpenAI Chat Completions: `tools: [{type:"function", function:{name, description, parameters}}]`
- Anthropic Messages: `tools: [{name, description, input_schema}]`
- Responses API: `tools: [{type:"function", name, description, parameters}]`

DeepSeek Web does not expose native tool calls, so the proxy **prompt-emulates** them:

1. Tool definitions are formatted into the system prompt (`formatToolDefinitions`) with a strict-JSON envelope, a few-shot example, anti-refusal clauses, and an explicit "emit a tool call, never say you cannot" instruction.
2. A compact `[REMINDER]` is appended to the end of every tool-bearing turn (`TOOL_TAIL_REMINDER`) so compliance survives long agent sessions.
3. `parseToolCall()` extracts the model's tool request. Supported formats:
   - strict JSON: `{"tool_call":{"name":"tool","arguments":{...}}}`
   - legacy format: `TOOL_CALL: tool` + `arguments: {...}`
   - fenced JSON blocks with an explicit `tool_call`, `tool_calls`, or `function_call` envelope
   - XML-ish `<tool_call>{...}</tool_call>` wrappers
   - DeepSeek DSML (`<｜DSML｜tool_calls>...`) and the doubled-bar Web variant
4. A parsed call becomes `finish_reason: "tool_calls"` / Anthropic `stop_reason: "tool_use"` with the reasoning content stripped (some clients treat any text payload as a final answer and stop their tool loop).

### 3.7 Agent-Reliability Guards

DeepSeek frequently *narrates* intent instead of emitting tool markup. If it did so silently, agent clients would print the prose and hand control back to the user — the classic "agent says it will do X, then stops" failure. The proxy guards against this:

- **Narration/refusal fallback** — when tools were offered but `parseToolCall()` finds nothing and `looksLikeToolIntentWithoutCall()` detects declared intent ("I'll/I will/Let me/I'm going to/I'd…" + action verb), refusal ("I can't", "I don't have access", "As an AI…"), or a truncated intent (ending in `:`/`…`), the proxy re-prompts the model up to 2 times — the first attempt shows the model its own prose so it can self-correct.
- **Tool-failure recovery** — when the most recent tool result is a failure (`error while loading shared libraries`, `cannot open`, `Failed to launch`, non-zero exit…), a `[TOOL FAILURE]` block is injected telling the model to continue working (retry with a fix, try an alternative) instead of stopping.
- **Loop breaker** — repeated tool calls (same name + identical **or near-identical** arguments, 3+ times) trigger a `[LOOP WARNING]` in the next prompt telling the model to stop repeating and answer directly. Near-identical matching strips shell retry noise (`sleep N`, `echo … &&`, `2>/dev/null`, quoting), so re-running the same failing command with small tweaks is caught; a death-spiral fallback flags 4+ consecutive same-tool calls when the latest result failed, and a window scan catches retries interleaved with other tools (`Bash → Read → Bash → Glob → Bash`). For `Bash` loops containing `pkill -f`, the warning explains that `pkill -f` matches the running shell's own command line (the classic "Error: Exit code 1" self-kill).
- **Malformed-markup hard fail** — markup that looks like a tool call but cannot be parsed is retried with a stricter prompt, then fails with HTTP 502 `malformed_tool_call`. It is never leaked to the client as plain text.

All three helpers (`looksLikeToolIntentWithoutCall`, `findRepeatedToolCallLoop`, `isRateLimitModelError`/`isTransientModelError`) are unit-tested.

### 3.8 List Active Sessions

```
GET /v1/sessions

Response:
{
  "agents": [
    { "agent": "my-agent", "session_id": "uuid", "message_count": 42, "history_size": 5, "age_min": 23 }
  ],
  "total": 1
}
```

### 3.9 Reset Session

```
POST /reset-session?agent=<agent-id>
POST /reset-session?agent=all

Response (single):
{
  "status": "session_reset",
  "agent": "my-agent",
  "history_preserved": 5,
  "history": "user msg 1 | user msg 2 | ..."
}

Response (all):
{
  "status": "all_sessions_cleared",
  "count": 3
}
```

---

## 4. Sessions & Multi-Agent Isolation

### 4.1 How Sessions Are Assigned

Each request is assigned a session key from (in priority order): `x-agent-session` header → `session` → `user` (body) → client remote IP. Sessions are isolated: no context leakage between agents.

### 4.2 Session Lifecycle

```javascript
{
  id: "uuid",                    // DeepSeek web session ID
  parentMessageId: <int|null>,   // last message ID for threading
  createdAt: <timestamp>,
  messageCount: 0-100,           // messages in this session
  history: [                     // last N exchanges for context recovery
    { user: "...", assistant: "..." }
  ]
}
```

Auto-reset triggers:

| Condition | Action |
|---|---|
| Message count >= 100 | Auto-reset DeepSeek session, keep history buffer |
| Session age > 2 hours | Auto-reset (DeepSeek web session TTL) |
| HTTP 400/404/500 response | Reset and retry once |
| Empty content response | Compact context, reset session, retry up to `DEEPSEEK_MAX_RETRIES` (default 2) |
| Context/content too long | Pre-compact to `DEEPSEEK_MAX_PROMPT_CHARS` (default 80000), then retry with a smaller budget |
| Rate-limit / transient model error | Retry with backoff (2–6s), then fail with 429 if exhausted |

Recovery history is injected only when the client did not already send multi-turn history.

---

## 5. Multi-Account Pool

- New agent/session gets an available account round-robin.
- The chosen account is **sticky** per session — never switched mid-session.
- On `401`/`403`/`429` the account enters cooldown (`DEEPSEEK_ACCOUNT_COOLDOWN_MS`, default 10 min); a session whose sticky account is cooling down gets its DeepSeek session reset so it moves to another account.
- `/health` reports account status without exposing file paths or names.
- Auth files must be kept at `0600` permissions.

Sources: `DEEPSEEK_AUTH_PATH` (single file or comma-separated list) or `DEEPSEEK_AUTH_DIR` (directory of `*.json` files).

---

## 6. Configuration

All variables are optional and documented in `.env.example`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `9655` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address |
| `PROXY_API_KEY` / `PROXY_API_KEY_FILE` | — | Bearer auth for non-health endpoints |
| `REQUIRE_PROXY_API_KEY` | `0` | Fail startup when no key source is set (used by Containerfile) |
| `PROXY_CORS_ORIGINS` | loopback only | Extra allowed browser origins |
| `DEEPSEEK_AUTH_PATH` | `./deepseek-auth.json` | Auth file or comma-separated list |
| `DEEPSEEK_AUTH_DIR` | — | Directory of auth files |
| `DEEPSEEK_ACCOUNT_COOLDOWN_MS` | `600000` | Account cooldown after 401/403/429 |
| `DEEPSEEK_MAX_PROMPT_CHARS` | `80000` | Max prompt chars sent upstream |
| `DEEPSEEK_MAX_RETRIES` | `2` | Fresh-session retries on empty/error responses |
| `DEEPSEEK_INJECT_MEDIA` | `0` | Telegram `MEDIA:<path>` injection — keep OFF for agent clients |
| `NON_INTERACTIVE` / `SKIP_ACCOUNT_MENU` | `0` | Skip the startup menu |
| `CHROME_PATH`, `DEEPSEEK_CHROME_*` | auto | Chrome auth helper settings |
| `DEEPSEEK_TOKEN` | — | Pre-set token for non-interactive auth import |

---

## 7. Error Codes

| HTTP | Type | Meaning |
| --- | --- | --- |
| 200 | OK | Response successful |
| 400 | invalid_request | Malformed client request |
| 401 | unauthorized | Missing/invalid proxy API key |
| 404 | not_found | Invalid endpoint |
| 429 | rate_limit_error | Upstream rate limit (model-level or account-level); includes `Retry-After` |
| 500 | server_error | Internal proxy error (exception) |
| 502 | empty_response | DeepSeek returned empty content after all retries |
| 502 | malformed_tool_call | Tool-call markup detected but unparseable after strict re-prompt |

Error response format:

```json
{
  "error": {
    "message": "DeepSeek returned empty content",
    "type": "empty_response",
    "agent": "my-agent",
    "session_id": "uuid",
    "message_count": 17,
    "history_length": 5
  }
}
```

Rate-limit responses also include `Retry-After: 30` and classify the failure in `classifyRecoveryFailure()` so integrators can honor backoff.

---

## 8. Known Limitations

| Issue | Cause | Impact |
| --- | --- | --- |
| Empty responses in long sessions | DeepSeek web session instability | Conversation interrupted; auto-retried with fresh session |
| No native tool calling | DeepSeek Web API doesn't support it | Tool calls are prompt-emulated; guard rails mitigate drift |
| Response time 3-17s | PoW + network to DeepSeek | Slower than official API |
| Session TTL ~2h | DeepSeek web browser timeout | Periodic session resets |
| Credentials expire | Browser tokens/cookies change | Proxy needs re-auth (`npm run auth`) |
| Rate limiting | Free web tier throttles rapid/parallel turns | Retried with backoff; surfaced as 429 |
| Model narration/refusal | DeepSeek sometimes writes prose instead of tool markup | Re-prompt fallback + hardened prompt |
| Model loops | DeepSeek repeats the same/near-identical failing tool call | `[LOOP WARNING]` injected + `pkill -f` self-kill explanation |

Every time a guard fires, the proxy logs a `[safety-net]` line (e.g. `[safety-net] LOOP WARNING injected: Bash x4`, `[safety-net] TOOL FAILURE injected for latest failed tool result: …`) so operators can see the nets catching real drift in agent sessions.

---

## 9. Running & Testing

```bash
npm run auth                      # interactive DeepSeek login (Chrome)
NON_INTERACTIVE=1 npm start       # start proxy on :9655
npm run doctor -- --offline       # validate auth config
npm test                          # syntax + unit tests

# live smoke tests against a running proxy:
BASE_URL=http://127.0.0.1:9655 MODEL=deepseek-chat npm run test:live

# real-execution agentic loop (shell + files executed for real):
BASE_URL=http://127.0.0.1:9655 npm run test:live:loop
#   optional: TASK_FILE=/path/to/task.txt (task text must come from a file, not
#   an inline env var — see AGENTS.md), MODEL=<model>, MAX_TURNS=<n>
```

---

## 10. File Locations

| File | Path |
| --- | --- |
| Proxy server | `server.js` |
| PoW solver | `lib/pow.js` |
| CLI client | `client.js` |
| Auth helpers | `scripts/auth.js`, `scripts/auth_import.js`, `scripts/deepseek_chrome_auth.js` |
| Diagnostics | `scripts/doctor.js`, `scripts/probe_deepseek_models.js` |
| Live tests | `scripts/live_agentic_smoke_tests.mjs`, `scripts/live_real_loop_test.mjs` |
| Unit tests | `tests/unit.test.js` |
| Docs | `README.md`, `AGENTS.md`, `docs/api-documentation.md` |
| Container | `Containerfile` |

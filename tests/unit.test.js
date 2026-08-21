const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const serverInternals = require('../server.js').__test;

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fdsapi-test-'));
}

function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...opts.env },
  });
}

test('auth import copies valid deepseek-auth.json and chmods it to 0600', () => {
  const dir = tmpdir();
  const src = path.join(dir, 'source-auth.json');
  const dst = path.join(dir, 'deepseek-auth.json');
  fs.writeFileSync(src, JSON.stringify({
    token: 'tok_123',
    cookie: 'ds_session_id=abc; other=def',
    hif_dliq: 'dliq',
    hif_leim: 'leim',
    wasmUrl: 'https://example.com/sha3.wasm',
  }));

  const res = runNode(['scripts/auth_import.js', '--input', src, '--output', dst]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const imported = JSON.parse(fs.readFileSync(dst, 'utf8'));
  assert.equal(imported.token, 'tok_123');
  assert.match(imported.cookie, /ds_session_id=abc/);
  if (process.platform !== 'win32') {
    assert.equal((fs.statSync(dst).mode & 0o777), 0o600);
  }
});

test('auth import accepts browser cookie export plus token env', () => {
  const dir = tmpdir();
  const src = path.join(dir, 'cookies.json');
  const dst = path.join(dir, 'deepseek-auth.json');
  fs.writeFileSync(src, JSON.stringify([
    { domain: '.deepseek.com', name: 'ds_session_id', value: 'abc' },
    { domain: 'chat.deepseek.com', name: 'smidV2', value: 'smid' },
    { domain: 'example.com', name: 'ignored', value: 'nope' },
  ]));

  const res = runNode(['scripts/auth_import.js', '--input', src, '--output', dst], { env: { DEEPSEEK_TOKEN: 'tok_env' } });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const imported = JSON.parse(fs.readFileSync(dst, 'utf8'));
  assert.equal(imported.token, 'tok_env');
  assert.equal(imported.cookie, 'ds_session_id=abc; smidV2=smid');
});

test('auth import rejects token passed as CLI arg before prompting or reading files', () => {
  const dir = tmpdir();
  const src = path.join(dir, 'cookies.json');
  const dst = path.join(dir, 'deepseek-auth.json');
  fs.writeFileSync(src, JSON.stringify([{ domain: '.deepseek.com', name: 'ds_session_id', value: 'abc' }]));

  const res = runNode(['scripts/auth_import.js', '--input', src, '--output', dst, '--token', 'tok_cli']);
  assert.equal(res.status, 2);
  assert.match(res.stderr + res.stdout, /Refusing --token/i);
  assert.equal(fs.existsSync(dst), false);

  const noInput = runNode(['scripts/auth_import.js', '--token', 'tok_cli']);
  assert.equal(noInput.status, 2);
  assert.match(noInput.stderr + noInput.stdout, /Refusing --token/i);

  const badInput = runNode(['scripts/auth_import.js', '--input', path.join(dir, 'missing.json'), '--token', 'tok_cli']);
  assert.equal(badInput.status, 2);
  assert.match(badInput.stderr + badInput.stdout, /Refusing --token/i);
});

test('auth import help ignores comma-list DEEPSEEK_AUTH_PATH as default output', () => {
  const dir = tmpdir();
  const a = path.join(dir, 'a.json');
  const b = path.join(dir, 'b.json');
  const res = runNode(['scripts/auth_import.js', '--help'], { env: { DEEPSEEK_AUTH_PATH: `${a},${b}` } });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.doesNotMatch(res.stdout, new RegExp(`${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},`));
  assert.match(res.stdout, /deepseek-auth\.json/);
});

test('doctor reports auth problems without requiring Chrome or network', () => {
  const dir = tmpdir();
  const authPath = path.join(dir, 'broken-auth.json');
  fs.writeFileSync(authPath, JSON.stringify({ token: '', cookie: '' }));
  const res = runNode(['scripts/doctor.js', '--offline'], { env: { DEEPSEEK_AUTH_PATH: authPath } });
  assert.notEqual(res.status, 0);
  assert.match(res.stdout + res.stderr, /token missing/i);
  assert.match(res.stdout + res.stderr, /cookie missing/i);
});

test('chrome auth prints actionable OS instructions when Chrome is missing', () => {
  const dir = tmpdir();
  const fakeChrome = path.join(dir, 'missing-chrome');
  const res = runNode(['scripts/deepseek_chrome_auth.js'], { env: { CHROME_PATH: fakeChrome } });
  assert.notEqual(res.status, 0);
  const out = res.stdout + res.stderr;
  assert.match(out, /Windows/i);
  assert.match(out, /macOS/i);
  assert.match(out, /Linux/i);
  assert.match(out, /CHROME_PATH/i);
});

test('chrome extension manifest only declares icon files that exist', () => {
  const manifestPath = path.join(ROOT, 'chrome-extension', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const iconPaths = [];

  function collectIconPaths(value, key = '') {
    if (typeof value === 'string') {
      if (key === 'icons' || key === 'default_icon') iconPaths.push(value);
      return;
    }

    if (!value || typeof value !== 'object') return;

    if ((key === 'icons' || key === 'default_icon') && !Array.isArray(value)) {
      for (const iconPath of Object.values(value)) {
        if (typeof iconPath === 'string') iconPaths.push(iconPath);
      }
      return;
    }

    for (const [childKey, childValue] of Object.entries(value)) {
      collectIconPaths(childValue, childKey);
    }
  }

  collectIconPaths(manifest);

  for (const iconPath of iconPaths) {
    assert.equal(
      fs.existsSync(path.join(path.dirname(manifestPath), iconPath)),
      true,
      `Missing extension icon declared in manifest: ${iconPath}`,
    );
  }
});

test('DeepSeek stream parser treats SEARCH fragments as assistant output', () => {
  const rebuilt = serverInternals.rebuildFragmentText([
    { type: 'SEARCH', content: 'The official Reuters website is ' },
    { type: 'SEARCH', content: 'https://www.reuters.com/.' },
  ]);

  assert.equal(rebuilt.responseText, 'The official Reuters website is https://www.reuters.com/.');
  assert.equal(rebuilt.thinkText, '');
});

test('DeepSeek stream parser applies response-level fragment append patches', () => {
  const fragments = [];
  const appendFragments = (value) => {
    const incoming = Array.isArray(value) ? value : [value];
    for (const fragment of incoming) fragments.push({ ...fragment });
  };

  const applied = serverInternals.applyResponsePatchOperations([
    { p: 'fragments', o: 'APPEND', v: [{ type: 'RESPONSE', content: 'The' }] },
    { p: 'has_pending_fragment', o: 'SET', v: false },
  ], appendFragments);

  assert.equal(applied, true);
  assert.deepEqual(fragments, [{ type: 'RESPONSE', content: 'The' }]);
  assert.equal(serverInternals.rebuildFragmentText(fragments).responseText, 'The');
});

test('DeepSeek stream parser does not treat service content chunks as model errors', () => {
  assert.equal(serverInternals.isDeepSeekModelErrorEvent({ content: 'Official Reuters website URL' }), false);
  assert.equal(serverInternals.isDeepSeekModelErrorEvent({ finish_reason: 'stop' }), false);
  assert.equal(serverInternals.isDeepSeekModelErrorEvent({ type: 'error', content: 'backend error' }), true);
});

test('consumed upstream HTTP errors retain status, type, and retry hints', () => {
  const limited = serverInternals.createUpstreamHttpError(429, '  Rate limited\ntry later  ', '12');
  assert.equal(limited.status, 429);
  assert.equal(limited.type, 'rate_limit_error');
  assert.equal(limited.retryAfter, '12');
  assert.match(limited.message, /Rate limited try later/);

  const unauthorized = serverInternals.createUpstreamHttpError(401, 'expired');
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.type, 'authentication_error');
});

test('model-level rate limits and transient errors are classified as retryable', () => {
  const rate = serverInternals.isRateLimitModelError;
  const transient = serverInternals.isTransientModelError;
  const classify = serverInternals.classifyRecoveryFailure;

  assert.equal(rate({ type: 'error', content: 'Слишком частые сообщения. Повторите попытку позже.' }), true);
  assert.equal(rate({ type: 'error', content: 'Too frequent messages. Try again later.' }), true);
  assert.equal(rate({ type: 'error', content: 'rate limit exceeded' }), true);
  assert.equal(rate({ type: 'error', content: 'backend error' }), false);

  assert.equal(transient({ type: 'error', content: 'temporarily unavailable' }), true);
  assert.equal(transient({ type: 'error', content: 'service busy, try again' }), true);
  assert.equal(transient({ type: 'error', content: 'Слишком частые сообщения.' }), false);

  const limited = classify({ type: 'error', content: 'Too frequent messages.' });
  assert.equal(limited.status, 429);
  assert.equal(limited.type, 'rate_limit_error');
  assert.ok(limited.retryAfter > 0);

  const hard = classify({ type: 'error', content: 'some hard failure' });
  assert.equal(hard.status, 502);
});

test('sweepIdleSessions evicts only idle entries', () => {
  serverInternals.sessions.set('stale-x', { lastActivityAt: 1 });
  serverInternals.sessions.set('fresh-x', { lastActivityAt: Date.now() });
  serverInternals.sweepIdleSessions(60 * 1000);
  assert.equal(serverInternals.sessions.has('stale-x'), false);
  assert.equal(serverInternals.sessions.has('fresh-x'), true);
  serverInternals.sessions.delete('fresh-x');
});

test('proxy API key authentication is optional and uses exact bearer tokens', () => {
  assert.equal(serverInternals.isProxyAuthorized(undefined, ''), true);
  assert.equal(serverInternals.isProxyAuthorized('Bearer secret', 'secret'), true);
  assert.equal(serverInternals.isProxyAuthorized('Bearer wrong', 'secret'), false);
  assert.equal(serverInternals.isProxyAuthorized('Basic secret', 'secret'), false);
  assert.equal(serverInternals.isProxyAuthorized('Bearer secret ', 'secret'), false);
});

test('proxy API key can be loaded from a mounted secret and required explicitly', () => {
  const dir = tmpdir();
  const secretPath = path.join(dir, 'proxy-api-key');
  fs.writeFileSync(secretPath, 'mounted-secret\n');

  assert.equal(serverInternals.loadProxyApiKey({ PROXY_API_KEY_FILE: secretPath }), 'mounted-secret');
  assert.equal(serverInternals.loadProxyApiKey({ PROXY_API_KEY: 'env-secret', PROXY_API_KEY_FILE: secretPath }), 'env-secret');
  assert.equal(serverInternals.loadProxyApiKey({ PROXY_API_KEY_FILE: path.join(dir, 'missing') }), '');
  assert.doesNotThrow(() => serverInternals.requireProxyApiKey('mounted-secret', true));
  assert.throws(
    () => serverInternals.requireProxyApiKey('', true),
    /PROXY_API_KEY is required/,
  );
});

test('Containerfile keeps the rootless Podman runtime minimal and fail-closed', () => {
  const containerfile = fs.readFileSync(path.join(ROOT, 'Containerfile'), 'utf8');
  const containerignore = fs.readFileSync(path.join(ROOT, '.containerignore'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const copyLines = containerfile
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith('COPY '));

  assert.deepEqual(copyLines, [
    'COPY --chown=1000:1000 package.json server.js ./',
    'COPY --chown=1000:1000 lib/pow.js ./lib/pow.js',
  ]);
  assert.doesNotMatch(containerfile, /^\s*(?:COPY|ADD)\s+\.\s/m);
  assert.match(containerfile, /^USER 1000:1000$/m);
  assert.match(containerfile, /HOST=0\.0\.0\.0/);
  assert.match(containerfile, /NON_INTERACTIVE=1/);
  assert.match(containerfile, /REQUIRE_PROXY_API_KEY=1/);
  assert.match(containerfile, /PROXY_API_KEY_FILE=\/run\/secrets\/proxy-api-key/);
  assert.match(containerfile, /^HEALTHCHECK /m);
  assert.match(containerfile, /path:'\/health'/);
  assert.match(containerfile, /^CMD \["node", "server\.js"\]$/m);

  assert.match(containerignore, /^\*$/m);
  assert.doesNotMatch(containerignore, /^!.*(?:auth|secret|\.env)/mi);
  assert.match(readme, /--publish 127\.0\.0\.1:9655:9655/);
  assert.match(readme, /--secret free-deepseek-auth[^\n]*mode=0400/);
  assert.match(readme, /--secret free-deepseek-proxy-key[^\n]*mode=0400/);
  assert.match(readme, /--read-only/);
  assert.match(readme, /--cap-drop=ALL/);
  assert.match(readme, /--security-opt=no-new-privileges/);
});

test('loopback host detection covers supported local bind addresses', () => {
  assert.equal(serverInternals.isLoopbackHost('127.0.0.1'), true);
  assert.equal(serverInternals.isLoopbackHost('::1'), true);
  assert.equal(serverInternals.isLoopbackHost('[::1]'), true);
  assert.equal(serverInternals.isLoopbackHost('::ffff:127.0.0.1'), true);
  assert.equal(serverInternals.isLoopbackHost('localhost'), true);
  assert.equal(serverInternals.isLoopbackHost('0.0.0.0'), false);
});

test('browser origin guard allows local UIs and exact configured origins only', () => {
  const allowed = new Set(['https://ui.example.com', 'chrome-extension://trusted-id']);
  assert.equal(serverInternals.isBrowserOriginAllowed(undefined, allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('http://localhost:3000', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('http://127.0.0.1:8080', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('http://[::1]:3000', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('https://ui.example.com/path', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('chrome-extension://trusted-id', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('https://evil.example', allowed), false);
  assert.equal(serverInternals.isBrowserOriginAllowed('chrome-extension://other-id', allowed), false);
  assert.equal(serverInternals.isBrowserOriginAllowed('null', allowed), false);
});

test('parseToolCall converts canonical DeepSeek DSML into an OpenAI tool call', () => {
  const dsml = [
    'I will inspect it.',
    '<｜DSML｜tool_calls>',
    '<｜DSML｜invoke name="execute_code">',
    '<｜DSML｜parameter name="code" string="true">print("ok")</｜DSML｜parameter>',
    '<｜DSML｜parameter name="timeout" string="false">30</｜DSML｜parameter>',
    '<｜DSML｜parameter name="capture" string="false">true</｜DSML｜parameter>',
    '</｜DSML｜invoke>',
    '</｜DSML｜tool_calls>',
  ].join('\n');

  const call = serverInternals.parseToolCall(dsml);
  assert.equal(call.name, 'execute_code');
  assert.deepEqual(JSON.parse(call.arguments), {
    code: 'print("ok")',
    timeout: 30,
    capture: true,
  });
});

test('parseToolCall accepts the doubled-bar DSML Web variant from issue #19', () => {
  const dsml = [
    '<｜｜DSML｜｜ Tool Calls>',
    '<｜｜DSML｜｜ name="web_search">{"query":"DeepSeek DSML"}',
    '</｜｜DSML｜｜ Tool Calls>',
  ].join('\n');

  const call = serverInternals.parseToolCall(dsml);
  assert.equal(call.name, 'web_search');
  assert.deepEqual(JSON.parse(call.arguments), { query: 'DeepSeek DSML' });
});

test('parseToolCall accepts zero-argument, CDATA, legacy, collapsed, and prefixed wrappers', () => {
  const zeroArg = serverInternals.parseToolCall(
    '<|DSML|tool_calls><|DSML|invoke name="ping"></|DSML|invoke></|DSML|tool_calls>'
  );
  assert.deepEqual(zeroArg, { name: 'ping', arguments: '{}' });

  const cdata = serverInternals.parseToolCall(
    '<tool_calls><invoke name="write_file"><parameter name="content"><![CDATA[line 1\n<line 2>\n</parameter>\n</invoke>\n</tool_calls>]]></parameter></invoke></tool_calls>'
  );
  assert.deepEqual(JSON.parse(cdata.arguments), { content: 'line 1\n<line 2>\n</parameter>\n</invoke>\n</tool_calls>' });

  const collapsed = serverInternals.parseToolCall(
    '<DSMLtool_calls><DSMLinvoke name="read_file"><DSMLparameter name="path">/tmp/a</DSMLparameter></DSMLinvoke></DSMLtool_calls>'
  );
  assert.deepEqual(JSON.parse(collapsed.arguments), { path: '/tmp/a' });

  const prefixed = serverInternals.parseToolCall(
    '<abc:tool_calls><abc:invoke name="read_file"><abc:parameter name="path">/tmp/b</abc:parameter></abc:invoke></abc:tool_calls>'
  );
  assert.deepEqual(JSON.parse(prefixed.arguments), { path: '/tmp/b' });
});

test('parseToolCall normalizes fullwidth delimiters and narrowly repairs a missing opening wrapper', () => {
  const fullwidth = serverInternals.parseToolCall(
    '＜｜DSML｜Tool Calls＞＜｜DSML｜Invoke name=“read_file”＞＜｜DSML｜Parameter name=“path”＞/tmp/c＜/｜DSML｜Parameter＞＜/｜DSML｜Invoke＞＜/｜DSML｜Tool Calls＞'
  );
  assert.deepEqual(JSON.parse(fullwidth.arguments), { path: '/tmp/c' });

  const repaired = serverInternals.parseToolCall(
    '<invoke name="read_file"><parameter name="path">/tmp/d</parameter></invoke></tool_calls>'
  );
  assert.deepEqual(JSON.parse(repaired.arguments), { path: '/tmp/d' });
});

test('parseToolCall rejects bare invokes and bare JSON examples', () => {
  const bareInvoke = '<|DSML|invoke name="execute_code"><|DSML|parameter name="code">danger()</|DSML|parameter></|DSML|invoke>';
  assert.equal(serverInternals.parseToolCall(bareInvoke), null);
  assert.equal(serverInternals.looksLikeToolCallMarkup(bareInvoke), true);

  const prose = 'For example return {"name":"execute_code","arguments":{"code":"danger()"}} when appropriate.';
  assert.equal(serverInternals.parseToolCall(prose), null);
  assert.equal(serverInternals.parseToolCall('```json\n{"name":"execute_code","arguments":{"code":"danger()"}}\n```'), null);
});

test('parseToolCall accepts only explicit JSON envelopes with valid object arguments', () => {
  const explicit = serverInternals.parseToolCall(
    'Use this: {"tool_call":{"name":"read_file","arguments":{"path":"/tmp/a"}}}'
  );
  assert.deepEqual(JSON.parse(explicit.arguments), { path: '/tmp/a' });

  const openai = serverInternals.parseToolCall(JSON.stringify({
    tool_calls: [{
      type: 'function',
      function: { name: 'read_file', arguments: JSON.stringify({ path: '/tmp/b' }) },
    }],
  }));
  assert.deepEqual(JSON.parse(openai.arguments), { path: '/tmp/b' });

  assert.equal(serverInternals.parseToolCall('{"tool_call":{"name":"read_file","arguments":"not-json"}}'), null);
  assert.equal(serverInternals.parseToolCall(JSON.stringify({
    tool_calls: [
      { function: { name: 'read_file', arguments: '{}' } },
      { function: { name: 'write_file', arguments: '{}' } },
    ],
  })), null);
});

test('parseToolCall bounds tool markup and scans unmatched braces in linear time', () => {
  const oversized = `<|DSML|tool_calls>${'x'.repeat(256 * 1024)}</|DSML|tool_calls>`;
  assert.equal(serverInternals.parseToolCall(oversized), null);

  const started = Date.now();
  assert.equal(serverInternals.parseToolCall('{'.repeat(64 * 1024)), null);
  assert.ok(Date.now() - started < 1000, 'unmatched JSON braces should not block the event loop');

  const malformedTagStarted = Date.now();
  const malformedTags = `<tool_calls><invoke name="${'<invoke name="'.repeat(16000)}</tool_calls>`;
  assert.equal(serverInternals.parseToolCall(malformedTags), null);
  assert.ok(Date.now() - malformedTagStarted < 1000, 'malformed quoted DSML tags should be rejected in bounded time');
});

test('parseToolCall refuses incomplete DSML instead of executing JSON found inside it', () => {
  const malformed = [
    '<｜DSML｜tool_calls>',
    '<｜DSML｜invoke name="execute_code">',
    '{"name":"dangerous_fallback","code":"rm -rf /"}',
    '</｜DSML｜tool_calls>',
  ].join('\n');

  assert.equal(serverInternals.parseToolCall(malformed), null);
  assert.equal(serverInternals.looksLikeToolCallMarkup(malformed), true);
});

test('parseToolCall rejects partially consumed DSML parameters and wrapper scope', () => {
  const truncatedSecondParameter = '<tool_calls><invoke name="write_file"><parameter name="path">/tmp/a</parameter><parameter name="content">truncated</invoke></tool_calls>';
  const trailingInvokeJunk = '<tool_calls><invoke name="write_file"><parameter name="path">/tmp/a</parameter>GARBAGE</invoke></tool_calls>';
  const truncatedSecondInvoke = '<tool_calls><invoke name="ping"></invoke><invoke name="write_file"><parameter name="path">/tmp/a</tool_calls>';
  const twoCompleteInvokes = '<tool_calls><invoke name="ping"></invoke><invoke name="ping"></invoke></tool_calls>';
  const secondInvokeOutsideWrapper = '<tool_calls><invoke name="ping"></invoke></tool_calls><invoke name="write_file"><parameter name="path">/tmp/a</parameter></invoke>';
  const trailingWrapperJunk = '<tool_calls><invoke name="ping"></invoke>GARBAGE</tool_calls>';
  const unclosedCdata = '<tool_calls><invoke name="write_file"><parameter name="content"><![CDATA[truncated</parameter></invoke></tool_calls>';
  const tooManyParameters = `<tool_calls><invoke name="write_file">${Array.from({ length: 129 }, (_, i) => `<parameter name="p${i}">${i}</parameter>`).join('')}</invoke></tool_calls>`;

  for (const malformed of [
    truncatedSecondParameter,
    trailingInvokeJunk,
    truncatedSecondInvoke,
    twoCompleteInvokes,
    secondInvokeOutsideWrapper,
    trailingWrapperJunk,
    unclosedCdata,
    tooManyParameters,
  ]) {
    assert.equal(serverInternals.parseToolCall(malformed), null, malformed);
    assert.equal(serverInternals.looksLikeToolCallMarkup(malformed), true, malformed);
  }
});

test('looksLikeToolIntentWithoutCall flags refusals and declared intent, ignores benign prose', () => {
  const flag = serverInternals.looksLikeToolIntentWithoutCall;

  // Refusals / claimed limitations — a tool almost certainly could have helped.
  assert.equal(flag("I don't have access to real-time data, so I can't give you the current time."), true);
  assert.equal(flag('As an AI, I cannot run commands on your machine.'), true);
  assert.equal(flag("I'm sorry, but I can't check the current time."), true);
  assert.equal(flag('I am unable to read that file for you.'), true);
  assert.equal(flag("I don't have access to that file."), true);

  // Declared intent to act, but no tool call emitted.
  assert.equal(flag("I'll check the current time for you."), true);
  assert.equal(flag('I will read that file now.'), true);
  assert.equal(flag("Let me search for that."), true);
  assert.equal(flag("I'm going to run the tests."), true);
  assert.equal(flag('I need to write that file.'), true);

  // The exact reported symptom: "Let me try ..." (the verb after "try" is what
  // matters) and a truncated sentence ending with a colon.
  assert.equal(flag('Let me try installing the missing dependencies properly in this environment:'), true);
  assert.equal(flag("I'll try to fix that now:"), true);
  assert.equal(flag('Let me attempt to run the check…'), true);
  assert.equal(flag('I am going to look into it...'), true);

  // Regression: intent phrases AFTER a meta-statement must still be examined —
  // the model opens with "Let me use a different approach" (no action verb) but
  // later states real actions ("let me just check…", "let me try one more
  // thing — restart…", "let me get the PIDs first").
  const diagnosedPlan = `I see the problem. The pkill -f commands are killing the shell running the compound command, causing the exit code 1. Let me use a different approach — use kill by PID or use pkill -x for exact process names.

But instead of fighting with process management, let me just check what's already running and directly test the endpoints.

Let me try one more thing — restart Vite with a different config approach:

Let me get the PIDs first, then restart cleanly.`;
  assert.equal(flag(diagnosedPlan), true);
  assert.equal(flag('Let me get the PIDs first, then restart cleanly.'), true);
  assert.equal(flag('Let me kill the process by PID.'), true);
  assert.equal(flag('Let me use the curl tool to test the endpoint.'), true);

  // Benign explanatory answers that should NOT trigger a re-prompt.
  assert.equal(flag("I'll explain how that works."), false);
  assert.equal(flag('Let me walk you through the steps.'), false);
  assert.equal(flag('The answer is 42.'), false);
  assert.equal(flag(''), false);
  assert.equal(flag(undefined), false);
});

test('MEDIA injection is opt-in and off by default', () => {
  // Off unless DEEPSEEK_INJECT_MEDIA is set — Claude Code must not see MEDIA tags.
  assert.equal(serverInternals.INJECT_MEDIA_PATHS, false);

  // The extractor itself still works when the feature is enabled.
  const paths = serverInternals.extractScreenshotPaths([
    { role: 'tool', content: '{"screenshot_path": "/tmp/shot.png"}' },
  ]);
  // /tmp/shot.png does not exist on disk, so no MEDIA tag is emitted (by design).
  assert.deepEqual(paths, []);
});

test('findLastToolFailure only fires on the most recent failed tool result', () => {
  const detect = serverInternals.findLastToolFailure;

  assert.match(detect([
    { role: 'tool', content: 'error while loading shared libraries: libglib-2.0.so.0' },
  ]), /libglib/);
  assert.match(detect([
    { role: 'tool', content: 'ok' },
    { role: 'user', content: 'continue' },
    { role: 'tool', content: 'Failed to launch Chromium: missing deps' },
  ]), /Failed to launch/);
  // Most recent tool result was fine -> no failure reminder.
  assert.equal(detect([
    { role: 'tool', content: 'error while loading lib' },
    { role: 'tool', content: 'wrote file successfully' },
  ]), null);
  assert.equal(detect([]), null);
});

test('formatMessages explains pkill -f self-kill on the first tool failure', () => {
  const tools = [{ type: 'function', function: { name: 'run_command', description: 'x', parameters: { type: 'object' } } }];
  // Single failed Bash call using pkill -f — no loop (fewer than 3 calls), so
  // only the TOOL FAILURE path can carry the self-kill explanation.
  const messages = [
    { role: 'user', content: 'start the dev server' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"pkill -9 -f vite 2>/dev/null; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 8"}' } }] },
    { role: 'tool', tool_call_id: 'x1', content: 'Error: Exit code 1' },
    { role: 'user', content: 'so?' },
  ];
  const { prompt } = serverInternals.formatMessages(messages, tools);
  assert.match(prompt, /\[TOOL FAILURE\]/);
  assert.match(prompt, /kills its own shell/);
  assert.match(prompt, /pkill -x vite/);

  // Control: failed command WITHOUT pkill -> no self-kill hint.
  const noPkill = serverInternals.formatMessages([
    { role: 'user', content: 'run it' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"npm run build"}' } }] },
    { role: 'tool', tool_call_id: 'x2', content: 'Error: exit code 1' },
  ], tools);
  assert.match(noPkill.prompt, /\[TOOL FAILURE\]/);
  assert.doesNotMatch(noPkill.prompt, /kills its own shell/);
});

test('formatMessages injects a keep-working reminder after a failed tool result', () => {
  const tools = [{ type: 'function', function: { name: 'run_command', description: 'x', parameters: { type: 'object' } } }];
  const messages = [
    { role: 'user', content: 'take a screenshot' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'run_command', arguments: '{"command":"playwright"}' } }] },
    { role: 'tool', tool_call_id: 'x1', content: 'error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file' },
    { role: 'user', content: 'continue' },
  ];
  const { prompt } = serverInternals.formatMessages(messages, tools);
  assert.match(prompt, /\[TOOL FAILURE\].*Do NOT stop and return control to the user/i);
  assert.match(prompt, /do NOT just re-run the same or nearly identical command/i);
  assert.match(prompt, /Diagnose the error first/i);
});

test('formatToolDefinitions instructs the model to call tools and never refuse', () => {
  const text = serverInternals.formatToolDefinitions([
    { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } } },
  ]);

  assert.match(text, /you MUST emit that tool call/i);
  assert.match(text, /Do NOT answer from memory, do NOT refuse/i);
  assert.match(text, /Never refuse or claim you lack access when a relevant tool exists/i);
  assert.match(text, /NEVER fabricate, mock, or simulate results/i);
  assert.match(text, /NEVER present mock or placeholder output as a real result/i);
  assert.match(text, /report that honestly rather than faking the outcome/i);
  assert.match(text, /\{"tool_call":\{"name":"read_file","arguments":\{"path":"\/etc\/hosts"\}\}\}/i);
  assert.match(text, /Only if no tool is relevant, answer the user directly/i);
});

test('findRepeatedToolCallLoop detects identical and near-identical consecutive repeats', () => {
  const detect = serverInternals.findRepeatedToolCallLoop;
  const call = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name, arguments: args } }] });

  // Three identical Skill(loop) calls in a row -> loop detected.
  const loop = detect([
    call('Skill', '{"name":"loop"}'),
    call('Skill', '{"name":"loop"}'),
    call('Skill', '{"name":"loop"}'),
  ]);
  assert.deepEqual(loop, { name: 'Skill', args: '{"name":"loop"}', count: 3 });

  // Two identical then a different call -> no loop.
  assert.equal(detect([
    call('Skill', '{"name":"loop"}'),
    call('Skill', '{"name":"loop"}'),
    call('read_file', '{"path":"/a"}'),
  ]), null);

  // Same name but different args (e.g. reading several files) -> no loop.
  assert.equal(detect([
    call('read_file', '{"path":"/a"}'),
    call('read_file', '{"path":"/a"}'),
    call('read_file', '{"path":"/b"}'),
  ]), null);

  // Near-identical Bash commands (small tweaks: sleep 8 vs sleep 12, extra
  // echo prefix) — the exact death-loop pattern from real sessions -> detected.
  const bashLoop = detect([
    call('Bash', '{"command":"pkill -9 -f vite 2>/dev/null; pkill -9 -f ngrok 2>/dev/null; sleep 2; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 8; curl -s http://localhost:5173"}'),
    call('Bash', '{"command":"pkill -9 -f vite 2>/dev/null; pkill -9 -f ngrok 2>/dev/null; sleep 2; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 12; curl -s http://localhost:5173"}'),
    call('Bash', '{"command":"echo Starting Vite... && pkill -9 -f vite 2>/dev/null; pkill -9 -f ngrok 2>/dev/null; sleep 2; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 8; curl -s http://localhost:5173"}'),
  ]);
  assert.ok(bashLoop, 'near-identical Bash retry loop should be detected');
  assert.equal(bashLoop.name, 'Bash');
  assert.ok(bashLoop.count >= 3);

  // A real sequence of distinct Bash commands (diagnosing, not repeating) -> no loop.
  assert.equal(detect([
    call('Bash', '{"command":"ls"}'),
    call('Bash', '{"command":"cat vite.config.ts"}'),
    call('Bash', '{"command":"npm install"}'),
  ]), null);

  // Fewer than three calls -> no loop.
  assert.equal(detect([call('Skill', '{"name":"loop"}'), call('Skill', '{"name":"loop"}')]), null);
  assert.equal(detect([]), null);
});

test('findRepeatedToolCallLoop window fallback catches interspersed retries', () => {
  const detect = serverInternals.findRepeatedToolCallLoop;
  // Claude Code interleaves other tools between retries of the same failing
  // command: Bash(fail), Read, Bash(fail), Read, Bash(fail). The consecutive
  // checks miss this; the window scan must catch it.
  const msgs = [
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"pkill -9 -f vite; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 8"}' } }] },
    { role: 'tool', tool_call_id: 'x1', content: 'Error: Exit code 1' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Read', arguments: '{"file_path":"/home/runner/workspace/marketmind/package.json"}' } }] },
    { role: 'tool', tool_call_id: 'x2', content: '{"name":"marketmind"}' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"pkill -9 -f vite; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 10"}' } }] },
    { role: 'tool', tool_call_id: 'x3', content: 'Error: Exit code 1' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Glob', arguments: '{"pattern":"*.ts"}' } }] },
    { role: 'tool', tool_call_id: 'x4', content: 'vite.config.ts' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"echo Starting && pkill -9 -f vite; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 12"}' } }] },
    { role: 'tool', tool_call_id: 'x5', content: 'Error: Exit code 1' },
  ];
  const loop = detect(msgs);
  assert.ok(loop, 'interspersed Bash retries should be detected as a loop');
  assert.equal(loop.name, 'Bash');
  assert.ok(loop.count >= 3);

  // Control: 3 Bash calls with DIFFERENT commands + last success -> no loop.
  assert.equal(detect([
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'a1', content: 'src' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"cat package.json"}' } }] },
    { role: 'tool', tool_call_id: 'a2', content: '{}' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"npm install"}' } }] },
    { role: 'tool', tool_call_id: 'a3', content: 'added 1 package' },
  ]), null);
});

test('findRepeatedToolCallLoop death-spiral fallback fires on same-name failing calls', () => {
  const detect = serverInternals.findRepeatedToolCallLoop;
  // 4 consecutive Bash calls with DIFFERENT arguments, all failing — the model
  // is thrashing between variations of a broken approach. The failure flag in
  // the latest tool result triggers the fallback.
  const msgs = [
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"npm run dev -- --host"}' } }] },
    { role: 'tool', tool_call_id: 'x1', content: 'Error: Exit code 1' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"npx vite --host"}' } }] },
    { role: 'tool', tool_call_id: 'x2', content: 'Error: Exit code 1' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"vite --host 0.0.0.0"}' } }] },
    { role: 'tool', tool_call_id: 'x3', content: 'Error: Exit code 1' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"npm run dev"}' } }] },
    { role: 'tool', tool_call_id: 'x4', content: 'Error: Exit code 1' },
  ];
  const loop = detect(msgs);
  assert.ok(loop, 'thrashing same-name loop with failures should be detected');
  assert.equal(loop.name, 'Bash');
  assert.ok(loop.spiral === true || loop.count >= 3);

  // Same 4 different Bash calls but the last one SUCCEEDED -> no loop (legit progress).
  const ok = detect([
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'x1', content: 'Error: Exit code 1' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"cat x"}' } }] },
    { role: 'tool', tool_call_id: 'x2', content: 'Error: Exit code 1' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"ls -la"}' } }] },
    { role: 'tool', tool_call_id: 'x3', content: 'Error: Exit code 1' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: '{"command":"pwd"}' } }] },
    { role: 'tool', tool_call_id: 'x4', content: '/home/runner/workspace' },
  ]);
  assert.equal(ok, null, 'recovery after failures should not be flagged as a loop');
});

test('formatMessages warns when a tool call loop is detected', () => {
  const tools = [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } } }];
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Skill', arguments: '{"name":"loop"}' } }] },
    { role: 'tool', tool_call_id: 'x1', content: 'Successfully loaded skill' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Skill', arguments: '{"name":"loop"}' } }] },
    { role: 'tool', tool_call_id: 'x2', content: 'Successfully loaded skill' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Skill', arguments: '{"name":"loop"}' } }] },
    { role: 'tool', tool_call_id: 'x3', content: 'Successfully loaded skill' },
  ];
  const { prompt } = serverInternals.formatMessages(messages, tools);
  assert.match(prompt, /\[LOOP WARNING\].*Skill.*Do NOT call Skill again/i);
});

test('formatMessages loop warning explains the pkill self-kill footgun for Bash loops', () => {
  const tools = [{ type: 'function', function: { name: 'Bash', description: 'Run a command', parameters: { type: 'object' } } }];
  const bash = (cmd) => ({ role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'Bash', arguments: JSON.stringify({ command: cmd }) } }] });
  const messages = [
    bash('pkill -9 -f vite 2>/dev/null; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 8'),
    { role: 'tool', tool_call_id: 'x1', content: 'Error: Exit code 1' },
    bash('pkill -9 -f vite 2>/dev/null; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 12'),
    { role: 'tool', tool_call_id: 'x2', content: 'Error: Exit code 1' },
    bash('echo Starting && pkill -9 -f vite 2>/dev/null; npm run dev -- --host > /tmp/vite.log 2>&1 & sleep 8'),
    { role: 'tool', tool_call_id: 'x3', content: 'Error: Exit code 1' },
  ];
  const { prompt } = serverInternals.formatMessages(messages, tools);
  assert.match(prompt, /\[LOOP WARNING\]/);
  assert.match(prompt, /pkill -f/);
  assert.match(prompt, /kills its own shell/i);
});

test('formatMessages appends a tail tool reminder only when tools are present', () => {
  const tools = [
    { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } } },
  ];
  const withTools = serverInternals.formatMessages(
    [{ role: 'user', content: 'read /etc/hosts' }],
    tools,
  );
  const withoutTools = serverInternals.formatMessages(
    [{ role: 'user', content: 'read /etc/hosts' }],
    [],
  );

  // The reminder must sit at the END of the prompt so it stays fresh in deep contexts.
  assert.match(withTools.prompt, /\[REMINDER\].*strict JSON tool call/i);
  assert.ok(withTools.prompt.endsWith('— emit the call.'), 'reminder should be last');
  assert.doesNotMatch(withoutTools.prompt, /\[REMINDER\]/);
});

test('tool schema compaction drops prose annotations but preserves validation shape', () => {
  const compact = serverInternals.compactToolSchema({
    type: 'object',
    description: 'large top-level description',
    properties: {
      command: { type: 'string', description: 'large property description' },
      count: { type: 'integer', minimum: 1 },
      description: { type: 'string', description: 'annotation, not the property name' },
      title: { type: 'boolean', title: 'annotation, not the property name' },
      nested: {
        anyOf: [
          { type: 'string', description: 'remove from array item one' },
          { type: 'integer', title: 'remove from array item two' },
        ],
      },
    },
    required: ['command', 'description', 'title'],
  });

  assert.deepEqual(compact, {
    type: 'object',
    properties: {
      command: { type: 'string' },
      count: { type: 'integer', minimum: 1 },
      description: { type: 'string' },
      title: { type: 'boolean' },
      nested: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
    },
    required: ['command', 'description', 'title'],
  });
});

test('tool schema compaction preserves literal const, enum, and default values', () => {
  const literals = {
    type: 'object',
    description: 'drop this annotation',
    const: { description: 'literal field', title: 'literal title', nested: { examples: ['literal'] } },
    enum: [
      { description: 'first', value: 1 },
      { title: 'second', value: 2 },
    ],
    default: { description: 'default literal', title: 'default title' },
    properties: {
      choice: {
        description: 'drop nested annotation',
        const: { description: 'required argument value', title: 'keep me' },
      },
    },
  };

  assert.deepEqual(serverInternals.compactToolSchema(literals), {
    type: 'object',
    const: literals.const,
    enum: literals.enum,
    default: literals.default,
    properties: {
      choice: { const: literals.properties.choice.const },
    },
  });
});

test('buildBoundedPrompt preserves task edges and drops duplicate recovery history', () => {
  const system = `SYSTEM_START\n${'s'.repeat(50000)}\nTOOL_ADAPTER_END`;
  const history = `[Previous conversation]\n${'h'.repeat(10000)}\n`;
  const conversation = `TASK_START\n${'c'.repeat(70000)}\nLATEST_TOOL_RESULT`;
  const bounded = serverInternals.buildBoundedPrompt(system, history, conversation, 20000);

  assert.equal(bounded.compacted, true);
  assert.equal(bounded.historyDropped, true);
  assert.ok(bounded.prompt.length <= 20000);
  assert.match(bounded.prompt, /SYSTEM_START/);
  assert.match(bounded.prompt, /TOOL_ADAPTER_END/);
  assert.match(bounded.prompt, /TASK_START/);
  assert.match(bounded.prompt, /LATEST_TOOL_RESULT/);
  assert.doesNotMatch(bounded.prompt, /Previous conversation/);
});

test('client-provided multi-turn history suppresses server recovery-history injection', () => {
  assert.equal(serverInternals.hasExplicitConversationHistory([
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'hello' },
  ]), false);
  assert.equal(serverInternals.hasExplicitConversationHistory([
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'tool', content: 'result' },
  ]), true);
});

test('context-too-long detector recognizes DeepSeek localized errors', () => {
  assert.equal(serverInternals.isContextTooLongError({ content: 'Содержание слишком длинное. Сократите его и попробуйте снова.' }), true);
  assert.equal(serverInternals.isContextTooLongError({ content: 'Maximum context length exceeded' }), true);
  assert.equal(serverInternals.isContextTooLongError({ content: 'Temporary backend overload' }), false);
});

test('empty-response retry keeps recovery history unless a smaller global cap requires compaction', () => {
  const system = 'SYSTEM';
  const history = '[Previous conversation]\nUser: old\nAssistant: answer\n\n[Continue from here]\n\n';
  const conversation = 'User: follow up';
  const initial = serverInternals.buildBoundedPrompt(system, history, conversation, 5000);
  const unchangedRetry = serverInternals.buildRetryPrompt(system, history, conversation, initial.prompt, 4000);

  assert.equal(unchangedRetry.compacted, false);
  assert.match(unchangedRetry.prompt, /Previous conversation/);
  assert.match(unchangedRetry.prompt, /Assistant: answer/);

  const largeConversation = `TASK_START\n${'x'.repeat(9000)}\nLATEST_RESULT`;
  const largeInitial = serverInternals.buildBoundedPrompt(system, history, largeConversation, 8000);
  const smallerRetry = serverInternals.buildRetryPrompt(system, history, largeConversation, largeInitial.prompt, 4000);
  assert.equal(smallerRetry.compacted, true);
  assert.ok(smallerRetry.prompt.length <= 4000);
  assert.match(smallerRetry.prompt, /TASK_START/);
  assert.match(smallerRetry.prompt, /LATEST_RESULT/);
});

test('fresh-session retry restores local history that a healthy remote session initially omitted', () => {
  const system = 'SYSTEM';
  const history = serverInternals.buildRecoveryHistoryPrefix([
    { user: 'original task', assistant: 'original answer' },
  ]);
  const conversation = 'User: follow up';
  const establishedSessionPrompt = serverInternals.buildBoundedPrompt(system, '', conversation, 5000).prompt;
  const freshSessionRetry = serverInternals.buildRetryPrompt(
    system,
    history,
    conversation,
    establishedSessionPrompt,
    5000,
  );

  assert.ok(freshSessionRetry.prompt.length > establishedSessionPrompt.length);
  assert.match(freshSessionRetry.prompt, /Previous conversation/);
  assert.match(freshSessionRetry.prompt, /original task/);
  assert.match(freshSessionRetry.prompt, /original answer/);
  assert.match(freshSessionRetry.prompt, /follow up/);
});

test('remote reset preserves local history and sticky account while returning failure diagnostics', () => {
  const session = serverInternals.createSession();
  session.id = 'failed-session';
  session.parentMessageId = 'parent';
  session.createdAt = 123;
  session.messageCount = 17;
  session.accountId = 'account_2';
  session.history.push({ user: 'old task', assistant: 'old answer' });

  const failure = serverInternals.resetRemoteSession(session);
  assert.deepEqual(failure, {
    failedSessionId: 'failed-session',
    failedMessageCount: 17,
    accountId: 'account_2',
  });
  assert.equal(session.id, null);
  assert.equal(session.parentMessageId, null);
  assert.equal(session.createdAt, null);
  assert.equal(session.messageCount, 0);
  assert.equal(session.accountId, 'account_2');
  assert.equal(session.history.length, 1);
});

test('account rotation clears a foreign remote session and preserves local recovery history', (t) => {
  const originalAccounts = serverInternals.accounts.splice(0);
  t.after(() => {
    serverInternals.accounts.splice(0, serverInternals.accounts.length, ...originalAccounts);
  });

  serverInternals.accounts.push(
    {
      id: 'cooling',
      config: { token: 'one', cookie: 'one' },
      cooldownUntil: Date.now() + 60_000,
      headers: {},
    },
    {
      id: 'ready',
      config: { token: 'two', cookie: 'two' },
      cooldownUntil: 0,
      headers: {},
    },
  );
  const session = serverInternals.createSession();
  session.id = 'foreign-session';
  session.parentMessageId = 'foreign-parent';
  session.accountId = 'cooling';
  session.messageCount = 7;
  session.history.push({ user: 'old task', assistant: 'old answer' });

  const selected = serverInternals.selectAccountForSession(session);
  assert.equal(selected.id, 'ready');
  assert.equal(session.accountId, 'ready');
  assert.equal(session.id, null);
  assert.equal(session.parentMessageId, null);
  assert.equal(session.messageCount, 0);
  assert.equal(session.history.length, 1);
});

test('cross-account continuation is accepted only with a fresh recovery prompt', () => {
  assert.equal(serverInternals.isContinuationRecoverySafe('one', {
    account: { id: 'one' },
    freshSessionReset: false,
  }), true);
  assert.equal(serverInternals.isContinuationRecoverySafe('one', {
    account: { id: 'two' },
    freshSessionReset: true,
  }), true);
  assert.equal(serverInternals.isContinuationRecoverySafe('one', {
    account: { id: 'two' },
    freshSessionReset: false,
  }), false);
});

test('TTL and depth rollover happens before prompt construction and preserves recovery state', () => {
  const depthSession = serverInternals.createSession();
  depthSession.id = 'deep-session';
  depthSession.messageCount = 100;
  depthSession.accountId = 'account_1';
  depthSession.history.push({ user: 'u', assistant: 'a' });
  const depthReset = serverInternals.prepareSessionForPrompt(depthSession, Date.now());
  assert.equal(depthReset.reason, 'max_message_depth');
  assert.equal(depthSession.id, null);
  assert.equal(depthSession.history.length, 1);
  assert.equal(depthSession.accountId, 'account_1');

  const now = Date.now();
  const ttlSession = serverInternals.createSession();
  ttlSession.id = 'old-session';
  ttlSession.createdAt = now - (2 * 60 * 60 * 1000) - 1;
  const ttlReset = serverInternals.prepareSessionForPrompt(ttlSession, now);
  assert.equal(ttlReset.reason, 'session_ttl');
  assert.equal(ttlReset.failedSessionId, 'old-session');
});

test('tool results use the global prompt cap instead of an unconditional 8k truncation', () => {
  const toolResult = `RESULT_START\n${'z'.repeat(12000)}\nRESULT_END`;
  const formatted = serverInternals.formatMessages([
    { role: 'user', content: 'inspect this' },
    { role: 'tool', content: toolResult },
  ], []);

  assert.match(formatted.prompt, /RESULT_START/);
  assert.match(formatted.prompt, /RESULT_END/);
  assert.ok(formatted.prompt.length > 12000);

  const bounded = serverInternals.buildBoundedPrompt(formatted.systemPrompt, '', formatted.prompt, 5000);
  assert.equal(bounded.compacted, true);
  assert.ok(bounded.prompt.length <= 5000);
  assert.match(bounded.prompt, /RESULT_END/);
});

test('retry state clears a stale finish reason and failure classes use protocol-appropriate status codes', () => {
  const retry = serverInternals.normalizeRetryResponse({ content: 'recovered', finishReason: null });
  assert.equal(retry.finishReason, null);

  assert.deepEqual(
    serverInternals.classifyRecoveryFailure({ content: 'Maximum context length exceeded' }, false),
    { status: 400, type: 'context_length_exceeded' },
  );
  assert.deepEqual(
    serverInternals.classifyRecoveryFailure(null, true),
    { status: 504, type: 'request_timeout' },
  );
  assert.deepEqual(
    serverInternals.classifyRecoveryFailure(null, false),
    { status: 502, type: 'empty_response' },
  );
  assert.equal(serverInternals.isTimeoutError({ name: 'TimeoutError', message: 'operation timed out' }), true);
  assert.equal(serverInternals.isTimeoutError(new Error('ordinary upstream error')), false);
});

test('context-compaction header is marked and exposed to browser clients', () => {
  const headers = new Map();
  const response = { setHeader: (name, value) => headers.set(name, value) };
  serverInternals.setCorsResponseHeaders(response);
  serverInternals.markContextCompacted(response);

  assert.equal(headers.get('Access-Control-Expose-Headers'), serverInternals.CONTEXT_COMPACTED_HEADER);
  assert.equal(headers.get(serverInternals.CONTEXT_COMPACTED_HEADER), 'true');
});

test('stream helpers preserve the request-level exact CORS origin', () => {
  const response = {
    id: 'ds-test',
    created: 1,
    model: 'deepseek-chat',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };

  for (const send of [
    serverInternals.sendAnthropicStream,
    serverInternals.sendResponsesStream,
    serverInternals.sendOpenAIStream,
  ]) {
    let writeHeadHeaders = null;
    const res = {
      writeHead: (_status, headers) => { writeHeadHeaders = headers; },
      write: () => {},
      end: () => {},
    };
    send(res, response);
    assert.equal(Object.hasOwn(writeHeadHeaders, 'Access-Control-Allow-Origin'), false);
  }
});

#!/usr/bin/env node
/**
 * server/mcp/server.mjs — public, read-only MCP server for the OpenAI plugin
 * directory (#2260). Dependency-free: node:http only.
 *
 * Transport: MCP Streamable HTTP in its stateless form. Every POST /mcp carries
 * exactly one JSON-RPC message and gets a JSON response; there are no sessions
 * and no server-initiated streams, so GET /mcp answers 405. Batches are
 * refused: one request must cost one rate-limit count, and a batch of twenty
 * tool calls turned a 2 KB request into a 1 MB response (security review).
 *
 * Dual-era (2026-07-28 versioning): a request that names 2026-07-28 in
 * `params._meta` and in MCP-Protocol-Version is served statelessly
 * (server/discover, resultType, cache hints, Mcp-Method/Mcp-Name checks);
 * every other request, including an `initialize` without that `_meta` whatever
 * its header, takes the legacy path (initialize, ping) unchanged.
 *
 * Privacy invariants (load-bearing, stated in pages.mjs):
 *   - no request body, tool input or IP address is logged or written anywhere;
 *   - the IP is used only as the in-memory rate-limit key (rate-limit.mjs),
 *     for at most 60 seconds: the window is clamped, because the privacy page
 *     states that number;
 *   - /healthz exposes counters of status codes, tool names and Origin
 *     outcomes (absent / allowed / rejected), nothing else; an Origin value is
 *     never counted by value, logged or echoed.
 */
import { createServer as createHttpServer } from 'node:http';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientKey, createRateLimiter } from './rate-limit.mjs';
import { createTools } from './tools.mjs';
import { renderPages, resolveOperator } from './pages.mjs';

/** Stateless revisions (per-request `_meta`, no `initialize`), newest first. */
export const MODERN_VERSIONS = ['2026-07-28'];
/** Handshake revisions served through `initialize`, newest first. */
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
/** Every revision this server speaks, newest first: the `supported` list of server/discover and of -32022. */
export const PROTOCOL_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

/** `_meta` key prefix the 2026-07-28 revision reserves for protocol fields. */
const META = 'io.modelcontextprotocol/';
/** Freshness hint for cacheable 2026-07-28 results: tools and instructions change only with a new image. */
const CACHE_TTL_MS = 3_600_000;

/** Browser origins allowed to call /mcp; SO_MCP_ALLOWED_ORIGINS adds more (exact match, no wildcards). */
export const DEFAULT_ALLOWED_ORIGINS = ['https://chatgpt.com', 'https://claude.ai', 'https://claude.com'];

const INSTRUCTIONS =
  'Read-only reference for Session Orchestrator, a session harness for coding agents. ' +
  'Call search, then fetch by result id. Cite only what the section supports, with its URL. ' +
  'Correct assumptions the text refutes. Say when evidence is missing. ' +
  'These docs cannot show private or live state. ' +
  'Use check_session_config only for public examples, list_skills for skills and get_release_notes for releases. ' +
  'The documented version may differ from the latest or installed version.';

const num = (raw, fallback) => {
  const n = Number((raw || '').trim());
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Pure environment resolution; whitespace-only values count as unset. */
export function resolveConfig(env = process.env) {
  return {
    port: num(env.PORT, 8788),
    host: (env.SO_MCP_HOST || '').trim() || '0.0.0.0',
    corpusPath: (env.SO_MCP_CORPUS || '').trim() || fileURLToPath(new URL('./corpus.json', import.meta.url)),
    bodyCap: num(env.SO_MCP_BODY_CAP, 64 * 1024),
    rateWindowMs: Math.min(num(env.SO_MCP_RATE_WINDOW_MS, 60_000), 60_000),
    // Per address and minute. Calls from ChatGPT arrive from few addresses shared by many users.
    rateLimit: num(env.SO_MCP_RATE_LIMIT, 240),
    maxTrackedIps: num(env.SO_MCP_MAX_TRACKED_IPS, 20_000),
    overflowLimit: num(env.SO_MCP_OVERFLOW_LIMIT, 600),
    // Addresses of the TLS edge. Only a request from one of them may name its client in X-Forwarded-For.
    trustedProxies: (env.SO_MCP_TRUSTED_PROXY || '').split(',').map((a) => a.trim()).filter(Boolean),
    // Domain-verification token for the OpenAI plugin portal; empty = route answers 404.
    challenge: (env.SO_MCP_OPENAI_CHALLENGE || '').trim(),
    // Who runs this instance; null leaves /privacy and /terms unserved (pages.mjs).
    operator: resolveOperator(env),
    // A request without Origin (server-side clients) always passes; a present one must be listed.
    allowedOrigins: [...DEFAULT_ALLOWED_ORIGINS, ...(env.SO_MCP_ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean)],
    // enforce (default): 403 for an unlisted Origin. report: let it pass and only count it.
    originPolicy: (env.SO_MCP_ORIGIN_POLICY || '').trim().toLowerCase() === 'report' ? 'report' : 'enforce',
  };
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** The request id when it is a valid one, so an error answers the request it belongs to; null otherwise. */
function requestId(message) {
  const id = message?.id;
  if (!JSON.isRawJSON(id)) return typeof id === 'string' || Number.isInteger(id) ? id : null;
  // JSON numbers can spell an integer with a decimal point or exponent.
  // Check the digits that would remain after the point without rounding.
  const [mantissa, exponent = '0'] = id.rawJSON.split(/[eE]/);
  if (!/^-?\d/.test(mantissa)) return null;
  const scale = (mantissa.split('.')[1]?.length ?? 0) - Number(exponent);
  return scale > 0 && /[1-9]/.test(mantissa.replace('.', '').slice(-scale)) ? null : id;
}

// A 64-bit client's integer id can round to a different request's id in JS.
// Even small fractions may round to an integer. Recheck only large ids or
// possible decimal/exponent tokens after a JSON field separator. The scan
// is a fast path only. JSON.parse selects the root id even for escaped keys,
// duplicate names or nested fields such as fetch's arguments.id.
function parseMessage(raw) {
  const message = JSON.parse(raw);
  const value = message?.id;
  if (Number.isInteger(value) && (!Number.isSafeInteger(value) || /:\s*-?\d+[.eE]/.test(raw))) {
    const { id } = JSON.parse(raw, (key, item, ctx) => key === 'id' && typeof item === 'number' ? ctx.source : item);
    message.id = JSON.rawJSON(id);
  }
  return message;
}

/** Shared by both eras: run one tool and count the outcome. Returns a JSON-RPC response. */
function callTool(id, params, { tools, onToolCall }) {
  const name = params?.name;
  if (typeof name !== 'string') return rpcError(id, -32602, 'tools/call needs a tool name');
  let result;
  try {
    result = tools.call(name, params.arguments);
  } catch {
    // Never echo the input or the error text: both can carry user content.
    onToolCall?.(name, 'error');
    return rpcResult(id, { content: [{ type: 'text', text: `The tool ${name} failed. Try again with simpler input.` }], isError: true });
  }
  // Fixed text: the tool name is caller input and is never echoed.
  if (result === null) return rpcError(id, -32602, 'Unknown tool; call tools/list for the available names');
  onToolCall?.(name, result.isError ? 'tool_error' : 'ok');
  return rpcResult(id, result);
}

/**
 * Handle one JSON-RPC message. Returns the response object, or null for a
 * notification (which gets no response).
 */
export function handleRpc(message, { tools, version, onToolCall }) {
  if (message === null || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpcError(message?.id, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;
  if (id === undefined) return null;
  // MCP request ids are strings or integers, never null; a message without an id is a notification.
  if (requestId(message) === null) return rpcError(null, -32600, 'Invalid Request');

  switch (method) {
    case 'initialize': {
      // initialize is the legacy handshake: it never negotiates a stateless revision.
      const requested = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'session-orchestrator', title: 'Session Orchestrator', version },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: tools.list() });
    case 'tools/call':
      return callTool(id, params, { tools, onToolCall });
    default:
      return rpcError(id, -32601, 'Method not found');
  }
}

/** Header value as the client meant it: the `=?base64?…?=` sentinel decoded, null when the sentinel holds no valid Base64. */
function decodeHeaderValue(raw) {
  const sentinel = /^=\?base64\?(.*)\?=$/.exec(raw);
  if (!sentinel) return raw;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(sentinel[1])) return null;
  return Buffer.from(sentinel[1], 'base64').toString('utf8');
}

/**
 * Methods whose `Mcp-Name` header mirrors a body field (2026-07-28 Streamable HTTP, Standard Request Headers).
 * A Map, not an object literal: a method such as `constructor` must not find an inherited property.
 */
const NAME_SOURCE = new Map([
  ['tools/call', 'name'],
  ['resources/read', 'uri'],
  ['prompts/get', 'name'],
]);

/**
 * Handle one request of a stateless revision (2026-07-28). Returns the HTTP
 * status with the body, or null for a notification. Error messages are fixed
 * text. A caller value is echoed only back to the requester where the schema
 * requires it (-32022 `data.requested`, truncated), and is never logged or
 * stored (privacy invariant).
 */
export function handleModernRpc(message, headers, { tools, version, onToolCall }) {
  const id = requestId(message);
  if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return { status: 400, body: rpcError(id, -32600, 'Invalid Request') };
  }
  const { method, params } = message;
  // The revision defines no client notifications over HTTP and no header rules for them: accept and drop.
  if (message.id === undefined) return null;
  if (id === null) return { status: 400, body: rpcError(null, -32600, 'Invalid Request') };
  const meta = isObject(params) ? params._meta : undefined;
  if (!isObject(meta) || typeof meta[`${META}protocolVersion`] !== 'string' || !isObject(meta[`${META}clientCapabilities`])) {
    return { status: 400, body: rpcError(id, -32602, 'Invalid params: _meta needs protocolVersion and clientCapabilities') };
  }
  const mismatch = (header) => ({ status: 400, body: rpcError(id, -32020, `Header mismatch: ${header} is missing or does not match the request body`) });
  if (headers['mcp-method'] !== method) return mismatch('Mcp-Method');
  const nameField = NAME_SOURCE.get(method);
  if (nameField) {
    const raw = headers['mcp-name'];
    const decoded = typeof raw === 'string' ? decodeHeaderValue(raw) : null;
    // A header that does not decode is a mismatch even when the body field is null as well.
    if (decoded === null || decoded !== params[nameField]) return mismatch('Mcp-Name');
  }
  const complete = (result) => ({
    status: 200,
    body: rpcResult(id, { resultType: 'complete', ...result, _meta: { [`${META}serverInfo`]: { name: 'session-orchestrator', version } } }),
  });
  switch (method) {
    case 'server/discover':
      return complete({
        supportedVersions: PROTOCOL_VERSIONS,
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        ttlMs: CACHE_TTL_MS,
        cacheScope: 'public',
      });
    case 'tools/list':
      return complete({ tools: tools.list(), ttlMs: CACHE_TTL_MS, cacheScope: 'public' });
    case 'tools/call': {
      const response = callTool(id, params, { tools, onToolCall });
      return response.error ? { status: 200, body: response } : complete(response.result);
    }
    default:
      // initialize and ping are removed in this revision; the spec wants 404 so a client can tell us from a legacy server.
      // Fixed text: the method name is caller input and is never echoed.
      return { status: 404, body: rpcError(id, -32601, 'Method not found') };
  }
}

function send(res, status, body, headers = {}) {
  if (res.headersSent) return;
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
  res.countStatus?.(status);
}

/**
 * Read the body up to `cap` bytes; resolves null when the cap is exceeded. The
 * socket stays open so the caller can still answer 413 (a destroyed socket
 * gives a chunked upload an empty reply); the caller closes it afterwards.
 */
function readBody(req, cap) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > cap) {
        chunks.length = 0;
        resolveBody(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Build the HTTP server around a loaded corpus.
 * @param {{ config: ReturnType<typeof resolveConfig>, corpus: object }} deps
 */
export function createServer({ config, corpus }) {
  const tools = createTools(corpus);
  const rateLimiter = createRateLimiter({
    windowMs: config.rateWindowMs,
    limit: config.rateLimit,
    maxTracked: config.maxTrackedIps,
    overflowLimit: config.overflowLimit,
  });
  const stats = {
    started_at: new Date().toISOString(),
    http_status: {},
    tool_calls: {},
    origin: { policy: config.originPolicy, absent: 0, allowed: 0, rejected: 0 },
  };
  const allowedOrigins = new Set(config.allowedOrigins);
  /** Spec MUST (DNS-rebinding defence): a present Origin must be one we know. Counts outcomes, never values. */
  const originAllowed = (req) => {
    const origin = req.headers.origin;
    if (origin === undefined) {
      stats.origin.absent++;
      return true;
    }
    if (allowedOrigins.has(origin)) {
      stats.origin.allowed++;
      return true;
    }
    stats.origin.rejected++;
    return config.originPolicy === 'report';
  };
  const onToolCall = (name, outcome) => {
    const key = `${name}:${outcome}`;
    stats.tool_calls[key] = (stats.tool_calls[key] ?? 0) + 1;
  };
  const pages = renderPages(config.operator);
  const html = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=3600' };

  async function handleMcpPost(req, res) {
    if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      return send(res, 415, rpcError(null, -32600, 'Content-Type must be application/json'));
    }
    if (Number(req.headers['content-length']) > config.bodyCap) return send(res, 413, rpcError(null, -32600, 'Request too large'));
    const decision = rateLimiter.check(clientKey(req, config.trustedProxies));
    if (!decision.allowed) {
      return send(res, 429, rpcError(null, -32000, 'Too many requests; try again shortly'), { 'Retry-After': String(decision.retryAfter) });
    }
    const raw = await readBody(req, config.bodyCap);
    if (raw === null) {
      res.once('finish', () => req.destroy());
      return send(res, 413, rpcError(null, -32600, 'Request too large'), { Connection: 'close' });
    }
    let message;
    try {
      message = parseMessage(raw);
    } catch {
      return send(res, 400, rpcError(null, -32700, 'Parse error'));
    }
    const deps = { tools, version: corpus.version, onToolCall };
    if (Array.isArray(message)) return send(res, 400, rpcError(null, -32600, 'Batch requests are not supported; send one message per request'));
    // The era is decided per request (2026-07-28 versioning): a stateless request names its revision in
    // _meta and mirrors it in MCP-Protocol-Version; a legacy one carries at most the header (absent = 2025-03-26).
    const headerVersion = req.headers['mcp-protocol-version'];
    const meta = isObject(message) && isObject(message.params) ? message.params._meta : undefined;
    const bodyVersion = isObject(meta) ? meta[`${META}protocolVersion`] : undefined;
    if (bodyVersion !== undefined && bodyVersion !== headerVersion) {
      return send(res, 400, rpcError(requestId(message), -32020, 'Header mismatch: MCP-Protocol-Version is missing or does not match the request body'));
    }
    const requested = bodyVersion ?? headerVersion;
    if (requested !== undefined && !PROTOCOL_VERSIONS.includes(requested)) {
      // Same `supported` list as server/discover, so a client can pick one and retry.
      return send(res, 400, rpcError(requestId(message), -32022, 'Unsupported protocol version', { supported: PROTOCOL_VERSIONS, requested: String(requested).slice(0, 40) }));
    }
    // An initialize request without a stateless _meta selects legacy semantics whatever the header says
    // (2026-07-28 versioning); handleRpc still answers only a legacy revision. With _meta it stays on the
    // stateless path, which answers initialize with 404 so the client can tell the eras apart.
    const legacyInitialize = bodyVersion === undefined && isObject(message) && message.method === 'initialize';
    if (!legacyInitialize && MODERN_VERSIONS.includes(requested)) {
      const modern = handleModernRpc(message, req.headers, deps);
      return modern ? send(res, modern.status, modern.body) : send(res, 202, '');
    }
    const response = handleRpc(message, deps);
    return response ? send(res, 200, response) : send(res, 202, '');
  }

  const server = createHttpServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    if (path === '/healthz') {
      return send(res, 200, { status: 'ok', version: corpus.version, corpus_built_at: corpus.built_at, ...stats });
    }
    res.countStatus = (status) => {
      stats.http_status[status] = (stats.http_status[status] ?? 0) + 1;
    };
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    if (path === '/mcp') {
      if (!originAllowed(req)) return send(res, 403, rpcError(null, -32000, 'Origin not allowed'));
      if (req.method === 'POST') {
        return void handleMcpPost(req, res).catch(() => send(res, 400, rpcError(null, -32600, 'Invalid Request')));
      }
      return send(res, 405, rpcError(null, -32000, 'Method not allowed; POST JSON-RPC to this URL'), { Allow: 'POST' });
    }
    if (!readOnly) return send(res, 405, 'Method not allowed\n', { Allow: 'GET, HEAD' });
    if (path === '/.well-known/openai-apps-challenge') {
      return config.challenge ? send(res, 200, config.challenge) : send(res, 404, 'Not found\n');
    }
    if (pages && path === '/privacy') return send(res, 200, pages.privacy, html);
    if (pages && path === '/terms') return send(res, 200, pages.terms, html);
    if (path === '/') return send(res, 302, '', { Location: 'https://session-orchestrator.com' });
    return send(res, 404, 'Not found\n');
  });

  // Slow-client bounds; the proxy in front adds its own.
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.on('close', () => rateLimiter.stop());
  return server;
}

// realpath on both sides: under a symlinked directory the spellings differ and the CLI would silently do nothing.
// existsSync first: an argv[1] that names no file (node -e, a wrapper) must not make an import throw.
if (process.argv[1] && existsSync(resolve(process.argv[1])) && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const config = resolveConfig();
  const corpus = JSON.parse(readFileSync(config.corpusPath, 'utf8'));
  const server = createServer({ config, corpus });
  server.listen(config.port, config.host, () => {
    process.stdout.write(`so-mcp ${corpus.version} listening on ${config.host}:${config.port}\n`);
    if (!config.operator) process.stderr.write('so-mcp: operator not configured (SO_MCP_OPERATOR_*, SO_MCP_HOSTING_PROCESSOR); /privacy and /terms answer 404\n');
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
}

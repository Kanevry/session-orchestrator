#!/usr/bin/env node
/** Native, dependency-free MCP stdio transport. No shell, WSL, or jq required. */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isSessionConfigHeading } from './lib/config/section-extractor.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { canonicalizeSessions, isMeasuredSession } from './lib/sessions-canonical.mjs';
import { detectPlatform, resolveConfigFile, resolveEventsLedgerRoot } from './lib/platform.mjs';
import { execFileSync } from './lib/native-command.mjs';

// Report the installed package version on both transports.
function packageVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}
const SERVER_INFO = { name: 'session-orchestrator', version: packageVersion() };
/** Protocol revisions this server speaks, newest first (lifecycle: echo a supported request, else the newest). */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
// No global outputSchema. A default call still returns free text. Only the
// optional metrics summary has structuredContent and its matching JSON text.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const METRIC_VIEWS = ['summary', 'full', 'trends'];
const TOOLS = [
  {
    name: 'session_config',
    title: 'Read Session Config',
    description: 'Reads Session Config section from the project instruction file (CLAUDE.md or AGENTS.md alias)',
    inputSchema: { type: 'object', properties: {}, required: [] },
    annotations: READ_ONLY,
  },
  {
    name: 'session_metrics',
    title: 'Read session metrics',
    description: 'Last five measured sessions as a Markdown table (trends) or JSON with status and token counts (summary). Both omit IDs and free text.',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: METRIC_VIEWS, default: 'full',
          description: 'full (default) includes private JSONL and a token summary.' },
      },
      additionalProperties: false,
      required: [],
    },
    annotations: READ_ONLY,
  },
];
const textContent = (text) => ({ content: [{ type: 'text', text }] });
// MCP 2024-11-05 server/tools: a tool that cannot do its job answers inside the
// result with isError: true, not as a JSON-RPC protocol error (#2272).
const toolError = (text) => ({ ...textContent(text), isError: true });
const errorResponse = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** Resolve the caller's repository without passing native paths through a shell. */
export function resolveProjectRoot(cwd = process.cwd()) {
  try {
    // A hook's checkout must not override the local stdio client's cwd.
    // Preserve Git policy settings and discovery boundaries.
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|COMMON_DIR)$/i.test(key)));
    // Strip Git's line ending only. Trimming a pathname can select a sibling.
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, env, encoding: 'utf8', windowsHide: true, timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
  } catch {
    return null;
  }
}

function isFile(path, nonempty = false) {
  try {
    const stat = statSync(path);
    return stat.isFile() && (!nonempty || stat.size > 0);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

/** Read the same raw config body as the legacy shell tool (including comments). */
export function readSessionConfig(root, codexMcpClient = false) {
  // The host chooses precedence. Never accept a path in MCP arguments or
  // follow a CLI override. Preserve the tool error on an unreadable candidate.
  const names = ['CLAUDE.md', 'AGENTS.md'];
  if (resolveConfigFile(detectPlatform(root, { codexMcpClient })) === 'AGENTS.md') names.reverse();
  const file = names.map(name => join(root, name)).find(path => isFile(path, true));
  if (!file) return `No CLAUDE.md or AGENTS.md found at ${root}`;
  const body = [];
  let inSection = false;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (isSessionConfigHeading(line)) {
      inSection = true;
    } else if (line.startsWith('## ')) {
      inSection = false;
    } else if (inSection) {
      body.push(line);
    }
  }
  // Shell command substitution removes LF bytes, not spaces or CR bytes.
  return body.join('\n').replace(/\n+$/, '') || `No '## Session Config' section found in ${file}`;
}

// All views use the same identity, exclusion and window rules.
function metricsWindow(root) {
  const ledgerRoot = resolveEventsLedgerRoot(root);
  const file = ['.orchestrator', '.claude'].map((dir) => join(ledgerRoot, dir, 'metrics', 'sessions.jsonl'))
    .find((path) => isFile(path));
  if (!file) return { state: 'missing', entries: [], stubCount: 0 };
  const entries = [];
  let stubCount = 0;
  const parsed = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    // Preserve torn-write/non-record guards and actionable read errors.
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    parsed.push(record);
  }
  // Keep ID-less legacy measurements and original append order for the window.
  const canonical = new Set(canonicalizeSessions(parsed, { keepUnidentified: true }));
  for (const record of parsed) {
    if (!canonical.has(record)) continue;
    if (!isMeasuredSession(record)) { stubCount++; continue; }
    entries.push(record);
    if (entries.length > 5) entries.shift();
  }
  const state = entries.length ? 'measured' : stubCount ? 'unmeasured' : 'empty';
  return { state, entries, stubCount };
}

// Project only bounded values. A ledger may contain free text in any field.
// Missing measurements must remain distinguishable from measured zeroes.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function timestamp(value) {
  // Date.parse also accepts phrases and partial dates. Only use an explicit
  // timestamp with a zone, and never echo a ledger value as a date.
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  // Date.parse can roll 31 February into March. Check the original calendar
  // day before the zone offset can legitimately move it across midnight.
  const day = value.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).toISOString().startsWith(day) ? ms : null;
}

function timing(row) {
  const end = timestamp(row.completed_at);
  const start = timestamp(row.started_at);
  return {
    completedAt: end === null ? null : new Date(end).toISOString(),
    minutes: end !== null && start !== null && end >= start ? Math.round((end - start) / 60_000) : null,
  };
}

// Render the Phase 7 table from the same bounded fields as summary. Take
// the append window first, then order by completion time with unknowns last.
function trendTable(sessions) {
  if (sessions.length < 2) return 'Not enough history for trends (need 2+).';
  const time = row => row.completedAt === null ? -Infinity : Date.parse(row.completedAt);
  const rows = sessions.toReversed().sort((a, b) => time(b) - time(a));
  return [
    '| Session | Type | Duration | Waves | Agents | Files Changed |',
    '|---------|------|----------|-------|--------|---------------|',
    ...rows.map(({ completedAt, mode, minutes, waves, agents, files }) => {
      const cells = [completedAt?.split('T')[0], mode, minutes === null ? '' : minutes + 'm', waves, agents, files];
      return '| ' + cells.join(' | ') + ' |';
    }),
  ].join('\n');
}

function compactMetrics(root, view) {
  const { state, entries, stubCount } = metricsWindow(root);
  const sessions = entries.map(row => ({
    ...timing(row),
    mode: ['housekeeping', 'feature', 'deep'].includes(row.session_type) ? row.session_type : null,
    status: ['completed', 'abandoned', 'partial', 'failed', 'active'].includes(row.status) ? row.status : null,
    waves: count(row.total_waves),
    agents: count(row.total_agents),
    files: count(row.total_files_changed),
    input: count(row.total_token_input),
    output: count(row.total_token_output),
    agentsWithTokens: count(row.subagents_with_tokens),
  }));
  if (view === 'trends') return textContent(trendTable(sessions));
  const structuredContent = { state, excluded: stubCount, sessions };
  return { ...textContent(JSON.stringify(structuredContent)), structuredContent };
}

/** Read the last five canonical measured records, with exclusions and token coverage. */
export function readSessionMetrics(root) {
  const { state, entries, stubCount } = metricsWindow(root);
  if (state === 'missing') return 'No metrics found (checked .orchestrator/metrics/ and .claude/metrics/)';
  if (!entries.length) {
    return stubCount ? `No measured sessions (unmeasured records excluded: ${stubCount})`
      : 'No metrics found (file is empty)';
  }
  const record = entries.findLast((entry) => (entry.total_token_input !== null && entry.total_token_input !== undefined)
    || (entry.total_token_output !== null && entry.total_token_output !== undefined));
  const coverage = record?.subagents_with_tokens ?? 0;
  const summary = record
    ? `tokens: ${record.total_token_input ?? '?'} in / ${record.total_token_output ?? '?'} out`
      + ` (coverage: ${coverage} subagents)`
      + (coverage === 0 ? ' ⚠ partial — subagent token data missing; total is not a reliable cost estimate' : '')
      + ` [session: ${record.session_id ?? 'unknown'}]`
    : 'tokens: no token data in last 5 sessions (subagent telemetry not yet captured)';
  return entries.map((entry) => JSON.stringify(entry)).join('\n')
    + `\n\nunmeasured records excluded: ${stubCount}\n\n--- token summary ---\n${summary}`;
}

/** Handle one JSON-RPC line. null means a notification or blank line, not a reply. */
export function handleLine(line, options = {}) {
  if (!line.trim()) return null;
  let request;
  try { request = JSON.parse(line); } catch { return errorResponse(null, -32700, 'Parse error'); }
  // MCP 2025-03-26 basic: implementations MUST support receiving JSON-RPC
  // batches. Accepted under every revision (2025-06-18 removed batching, but
  // nothing there obliges a refusal). An empty array stays one Invalid Request.
  // BV-004 ceiling: batch support is independent of the negotiated version.
  // Revisit-Trigger: a future revision that requires rejecting batches.
  if (Array.isArray(request) && request.length) {
    const replies = request.map((message) => handleMessage(message, options)).filter(Boolean);
    return replies.length ? replies : null;
  }
  return handleMessage(request, options);
}

// Only synchronous tools are advertised. Guard both levels: a misplaced
// argument must not silently select the legacy full-record response.
function validMetricsRequest(params, args) {
  return Object.keys(params).every(key => ['name', 'arguments', '_meta'].includes(key))
    && args !== null && typeof args === 'object' && !Array.isArray(args)
    && Object.keys(args).every(key => key === 'view')
    && (args.view === undefined || METRIC_VIEWS.includes(args.view));
}

// Codex CLI 0.179.0 supplies no platform environment to its bundled server.
// The local client's name is a preference between the two built-in filenames,
// never a path, identity check or input to tool authorization.
function codexClientHint(params) {
  const client = params?.clientInfo;
  const capabilities = params?.capabilities;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)
      || ![params.protocolVersion, client?.name, client?.version].every(v => typeof v === 'string' && v.trim())) {
    return undefined;
  }
  return client.name === 'codex-mcp-client';
}

function handleMessage(request, { cwd = process.cwd(), resolveRoot = resolveProjectRoot, connection } = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return errorResponse(null, -32600, 'Invalid Request');
  }
  const hasId = Object.hasOwn(request, 'id');
  const validId = typeof request.id === 'string' || Number.isInteger(request.id);
  const id = hasId && validId ? request.id : null;
  if (request.jsonrpc !== '2.0' || typeof request.method !== 'string' || (hasId && !validId)) {
    return errorResponse(id, -32600, 'Invalid Request');
  }
  if (!hasId) return null;
  if (request.method.startsWith('notifications/')) return errorResponse(id, -32600, 'Invalid Request');
  let result;
  switch (request.method) {
    case 'initialize': {
      if (connection) connection.codexMcpClient ??= codexClientHint(request.params);
      const requested = request.params?.protocolVersion;
      result = {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} }, serverInfo: SERVER_INFO,
      };
      break;
    }
    case 'ping':
      // basic/utilities/ping: the receiver MUST answer with an empty result (#2272).
      result = {};
      break;
    case 'tools/list':
      result = { tools: TOOLS };
      break;
    case 'tools/call': {
      // A legacy client can call without initialization. Lock its choice too.
      if (connection) connection.codexMcpClient ??= false;
      const name = request.params?.name;
      if (typeof name !== 'string') return errorResponse(id, -32602, 'Invalid tool name');
      if (!TOOLS.some((tool) => tool.name === name)) return errorResponse(id, -32602, `Unknown tool: ${name}`);
      const args = request.params.arguments === undefined ? {} : request.params.arguments;
      if (name === 'session_metrics' && !validMetricsRequest(request.params, args)) {
        result = toolError('For session_metrics set view to trends, summary or full in arguments.');
        break;
      }
      try {
        const root = resolveRoot(cwd);
        if (!root) result = toolError('Error: not inside a git repository');
        else if (name === 'session_config') result = textContent(readSessionConfig(root, connection?.codexMcpClient));
        else if (args.view === 'summary' || args.view === 'trends') result = compactMetrics(root, args.view);
        else result = textContent(readSessionMetrics(root));
      } catch {
        result = toolError('Unable to read session data');
      }
      break;
    }
    default:
      return errorResponse(id, -32601, `Method not found: ${request.method}`);
  }
  return { jsonrpc: '2.0', id, result };
}

/** Start newline-delimited JSON-RPC on the supplied streams. */
export async function serve({ input = process.stdin, output = process.stdout, cwd = process.cwd() } = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const options = { cwd, connection: {} };
  for await (const line of lines) {
    const response = handleLine(line, options);
    if (response) output.write(`${JSON.stringify(response)}\n`);
  }
}

if (isMainModule(import.meta.url)) {
  serve().catch(() => {
    process.stderr.write('session-orchestrator: MCP stdio transport failed.\n');
    process.exitCode = 2;
  });
}

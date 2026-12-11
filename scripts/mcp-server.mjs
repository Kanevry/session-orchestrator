#!/usr/bin/env node
/** Native, dependency-free MCP stdio transport. No shell, WSL, or jq required. */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isSessionConfigHeading } from './lib/config/section-extractor.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { canonicalizeSessions, isMeasuredSession } from './lib/sessions-canonical.mjs';
import { resolveEventsLedgerRoot } from './lib/platform.mjs';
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
// Both tools only read files and run `git rev-parse`. No outputSchema: their
// results are free text (raw config body, JSONL lines plus a prose summary),
// not a stable JSON object, so there is no structuredContent to declare.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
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
    description: 'Reads the last 5 MEASURED session metrics entries from .orchestrator/metrics/sessions.jsonl (unmeasured records excluded)',
    inputSchema: { type: 'object', properties: {}, required: [] },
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
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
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
export function readSessionConfig(root) {
  const file = ['CLAUDE.md', 'AGENTS.md'].map((name) => join(root, name))
    .find((path) => isFile(path, true));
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

/** Read the last five canonical measured records, with exclusions and token coverage. */
export function readSessionMetrics(root) {
  const file = ['.orchestrator', '.claude'].map((dir) => join(resolveEventsLedgerRoot(root), dir, 'metrics', 'sessions.jsonl'))
    .find((path) => isFile(path));
  if (!file) return 'No metrics found (checked .orchestrator/metrics/ and .claude/metrics/)';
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
  // BV-004 ceiling: handled statelessly, so not gated on the negotiated version.
  // Revisit-Trigger: a future revision that requires rejecting batches.
  if (Array.isArray(request) && request.length) {
    const replies = request.map((message) => handleMessage(message, options)).filter(Boolean);
    return replies.length ? replies : null;
  }
  return handleMessage(request, options);
}

function handleMessage(request, { cwd = process.cwd(), resolveRoot = resolveProjectRoot } = {}) {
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
      const name = request.params?.name;
      if (typeof name !== 'string') return errorResponse(id, -32602, 'Invalid tool name');
      if (!TOOLS.some((tool) => tool.name === name)) return errorResponse(id, -32602, `Unknown tool: ${name}`);
      try {
        const root = resolveRoot(cwd);
        result = root
          ? textContent(name === 'session_config' ? readSessionConfig(root) : readSessionMetrics(root))
          : toolError('Error: not inside a git repository');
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
  for await (const line of lines) {
    const response = handleLine(line, { cwd });
    if (response) output.write(`${JSON.stringify(response)}\n`);
  }
}

if (isMainModule(import.meta.url)) {
  serve().catch(() => {
    process.stderr.write('session-orchestrator: MCP stdio transport failed.\n');
    process.exitCode = 2;
  });
}

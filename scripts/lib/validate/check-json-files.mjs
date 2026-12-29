#!/usr/bin/env node
// check-json-files.mjs — Validate hooks and mcpServers JSON file contents.
// Usage: check-json-files.mjs <plugin-root>
// Outputs lines of the form "  PASS: ..." / "  FAIL: ..."
// Exit 0 = all checks passed; exit 1 = at least one failure.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const [, , pluginRoot] = process.argv;

if (!pluginRoot) {
  console.error('Usage: check-json-files.mjs <plugin-root>');
  process.exit(1);
}

const PLUGIN_JSON = join(pluginRoot, '.claude-plugin', 'plugin.json');
const CONVENTIONAL_HOOKS = 'hooks/hooks.json';

let passed = 0;
let failed = 0;

function pass(msg) {
  console.log(`  PASS: ${msg}`);
  passed++;
}

function fail(msg) {
  console.log(`  FAIL: ${msg}`);
  failed++;
}

function isValidJson(filePath) {
  try {
    JSON.parse(readFileSync(filePath, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

// Read plugin.json to resolve configured paths
let pluginData = {};
if (existsSync(PLUGIN_JSON)) {
  try {
    pluginData = JSON.parse(readFileSync(PLUGIN_JSON, 'utf8'));
  } catch {
    // plugin.json invalid — proceed with empty data; path checks will use auto-discovery
  }
}

// ============================================================================
// Check 5: hooks file is valid JSON (if it's a .json file)
// ============================================================================
console.log('--- Check 5: hooks JSON validity ---');

const hooksPath = pluginData.hooks ?? '';
if (hooksPath && hooksPath.endsWith('.json')) {
  const hooksAbs = join(pluginRoot, hooksPath.replace(/^\.\//, ''));
  if (existsSync(hooksAbs)) {
    if (isValidJson(hooksAbs)) {
      pass('hooks file is valid JSON');
    } else {
      fail(`hooks file is not valid JSON: ${hooksPath}`);
    }
  } else {
    fail('hooks file not found (already reported above)');
  }
} else {
  const hooksAbs = join(pluginRoot, CONVENTIONAL_HOOKS);
  if (existsSync(hooksAbs)) {
    if (isValidJson(hooksAbs)) {
      pass(`hooks file is valid JSON (auto-discovered at ./${CONVENTIONAL_HOOKS})`);
    } else {
      fail(`hooks file is not valid JSON: ./${CONVENTIONAL_HOOKS}`);
    }
  } else {
    pass('hooks is not a JSON file or not specified (skipped)');
  }
}

// ============================================================================
// Check 5b: mcpServers file is valid JSON (if specified)
// ============================================================================
console.log('');
console.log('--- Check 5b: mcpServers JSON validity ---');

// mcpServers may also be an inline object or an array (plugins-reference §
// Component path forms); only a .json path string is a file to parse here.
const mcpPath = typeof pluginData.mcpServers === 'string' ? pluginData.mcpServers : '';
if (mcpPath && mcpPath.endsWith('.json')) {
  const mcpAbs = join(pluginRoot, mcpPath.replace(/^\.\//, ''));
  if (existsSync(mcpAbs)) {
    if (isValidJson(mcpAbs)) {
      pass('mcpServers file is valid JSON');
    } else {
      fail(`mcpServers file is not valid JSON: ${mcpPath}`);
    }
  } else {
    fail('mcpServers file not found (already reported above)');
  }
} else if (pluginData.mcpServers && typeof pluginData.mcpServers === 'object') {
  // Inline declaration: plugin.json already parsed above. Claude Code still loads a
  // root .mcp.json in addition, and the plugin directory scan refuses a server name
  // declared in both — so a root file beside the inline declaration is a failure.
  if (existsSync(join(pluginRoot, '.mcp.json'))) {
    fail('mcpServers is declared inline in plugin.json AND a root ./.mcp.json exists (Claude Code loads both)');
  } else {
    pass('mcpServers is declared inline in plugin.json (no root .mcp.json beside it)');
  }
} else {
  const mcpAbs = join(pluginRoot, '.mcp.json');
  if (existsSync(mcpAbs)) {
    if (isValidJson(mcpAbs)) {
      pass('mcpServers file is valid JSON (auto-discovered at ./.mcp.json)');
    } else {
      fail('mcpServers file is not valid JSON: ./.mcp.json');
    }
  } else {
    pass('mcpServers not found at conventional location (optional, skipped)');
  }
}

// Codex and Cursor may ship separate MCP files. Cursor also names a hook file.
for (const manifestRel of ['.codex-plugin/plugin.json', '.cursor-plugin/plugin.json']) {
  const manifestAbs = join(pluginRoot, manifestRel);
  if (!existsSync(manifestAbs)) continue;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestAbs, 'utf8'));
  } catch {
    // An unparsable manifest is the manifest validator's finding, not this check's.
    continue;
  }
  if (manifestRel === '.cursor-plugin/plugin.json' && typeof manifest?.hooks === 'string') {
    if (isValidJson(join(pluginRoot, manifest.hooks))) {
      pass(`${manifestRel} hooks file is valid JSON: ${manifest.hooks}`);
    } else {
      fail(`${manifestRel} hooks file is missing or not valid JSON: ${manifest.hooks}`);
    }
  }
  const foreignPath = typeof manifest?.mcpServers === 'string' ? manifest.mcpServers : '';
  if (!foreignPath.endsWith('.json')) continue;
  const foreignAbs = join(pluginRoot, foreignPath.replace(/^\.\//, ''));
  if (!existsSync(foreignAbs) || !isValidJson(foreignAbs)) {
    fail(`${manifestRel} mcpServers file is missing or not valid JSON: ${foreignPath}`);
    continue;
  }
  // Parsable is not measured: the manifest requires `mcpServers` and names this file to
  // declare servers, so `{}` declares nothing (the Codex contract checks the path only).
  const servers = JSON.parse(readFileSync(foreignAbs, 'utf8'))?.mcpServers;
  if (servers && typeof servers === 'object' && !Array.isArray(servers) && Object.keys(servers).length > 0) {
    pass(`${manifestRel} mcpServers file is valid JSON: ${foreignPath}`);
  } else {
    fail(`${manifestRel} mcpServers file is valid JSON but declares no server under mcpServers: ${foreignPath}`);
  }
}

console.log('');
console.log(`Results: ${passed} passed, ${failed} failed`);

process.exit(failed > 0 ? 1 : 0);

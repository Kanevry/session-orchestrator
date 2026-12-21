import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { transformSync } from 'esbuild';

import { TEXT_BYTE_LIMIT } from '../directory-preflight.mjs';

// zx ships a pre-bundled CommonJS module. Before its first vendor-extra.ts
// section the upstream bundle defines the lazy glob/fs/fetch initializers.
// That prefix has no references to declarations in the suffix. The suffix
// reads the following bindings (including fetch bindings populated at init).
// Only apply this partition to the audited input; measure other versions intact.
const ZX_SHA256 = 'a09103b0a526c55c37322d5262e84dff09b3a3609b5db7d88804a69d921a7b93';
const ZX_BINDINGS = [
  '__export', '__toCommonJS', '__toESM', '__privateAdd', '__privateGet', '__privateSet',
  '__async', '__forAwait', 'require_out4', 'require_ignore', '__spreadValues', '__spreadProps',
  '__yieldStar', 'require_lib', 'require_create_require', 'init_node', 'init_node_fetch_native_DfbY2q_x',
  'Mi', 'ut', 'qn', 'br', 'ye', 'dt', 'le', 'Mn', 'require_minimist',
];

export function vendorPartitions(repoRoot, result) {
  const oversized = Object.values(result.metafile.outputs).filter((o) => o.bytes >= TEXT_BYTE_LIMIT);
  const inputs = [...new Set(oversized.flatMap((o) => Object.keys(o.inputs)))];
  const find = (name) => inputs.find((input) => input === name || input.endsWith('/' + name));
  const entries = [];
  const plugins = [];
  const locales = find('node_modules/zod/v4/locales/index.js');
  const vendor = find('node_modules/zx/build/vendor-extra.cjs');
  if (locales) entries.push({ in: resolve(repoRoot, locales), out: 'scripts/_chunks/zod-locales' });
  if (locales && vendor && oversized.some((o) => o.inputs[locales] && o.inputs[vendor])) {
    const classic = find('node_modules/zod/v4/classic/external.js');
    if (classic) entries.push({ in: resolve(repoRoot, classic), out: 'scripts/_chunks/zod-classic' });
  }
  if (vendor) {
    const file = resolve(repoRoot, vendor);
    const source = readFileSync(file, 'utf8');
    if (createHash('sha256').update(source).digest('hex') === ZX_SHA256) {
      const cut = source.indexOf('// src/vendor-extra.ts');
      const prefix = source.slice(0, cut) + '\nexport {' + ZX_BINDINGS.join(', ') + '};';
      const define = Object.fromEntries(ZX_BINDINGS.map((name) => [name, '__cfVendor.' + name]));
      const suffix = transformSync(source.slice(cut), { define, loader: 'js' }).code;
      entries.push({ in: 'claude-full:zx-prefix', out: 'scripts/_chunks/zx-vendor' });
      plugins.push({ name: 'zx-vendor-partition', setup(builder) {
        builder.onResolve({ filter: /^claude-full:zx-prefix$/ }, () => ({ path: 'prefix', namespace: 'zx' }));
        builder.onLoad({ filter: /.*/, namespace: 'zx' }, () => ({ contents: prefix, resolveDir: dirname(file) }));
        builder.onLoad({ filter: /\/zx\/build\/vendor-extra\.cjs$/ }, ({ path }) => path === file ? {
          contents: '"use strict";const __cfVendor=require("claude-full:zx-prefix");\n' + suffix,
          resolveDir: dirname(file),
        } : undefined);
      } });
    }
  }
  return { entries, plugins };
}

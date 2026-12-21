import { isBuiltin } from 'node:module';
import { dirname, relative as nativeRelative, resolve, sep } from 'node:path';
import { parse } from '@babel/parser';
import { build } from 'esbuild';
import { syntaxNodes } from './claude-full-assets.mjs';

// esbuild metadata and ESM specifiers use '/', even with Windows paths.
const relative = (from, to) => nativeRelative(from, to).split(sep).join('/');

const options = { charset: 'utf8', platform: 'node', target: 'node24', format: 'esm', write: false, bundle: true, minify: true, logLevel: 'silent' };

// Test the generated module itself for top-level effects with esbuild's tree
// shaker. Its dependencies are considered separately, in evaluation order.
function purityProbe(bytes) {
  let body = Buffer.from(bytes).toString();
  const nodes = syntaxNodes(parse(body, { sourceType: 'module' }).program);
  const edits = [];
  function product(node) {
    if (node.type === 'NumericLiteral') return node.value;
    if (node.type === 'BinaryExpression' && node.operator === '*') return product(node.left) * product(node.right);
    return NaN;
  }
  for (const node of nodes) {
    // These operations allocate or freeze only a fresh literal. esbuild
    // still checks every argument (including computed keys) for effects.
    const arg = node.arguments?.[0];
    const collection = node.type === 'NewExpression' && ['Map', 'Set'].includes(node.callee.name) &&
      (!arg || (arg.type === 'ArrayExpression' && (node.callee.name === 'Set' ||
        arg.elements.every(e => e?.type === 'ArrayExpression'))));
    const fresh = arg && ['ObjectExpression', 'ArrayExpression'].includes(arg.type);
    const freeze = node.type === 'CallExpression' && node.callee.object?.name === 'Object' &&
      node.callee.property?.name === 'freeze' && (fresh || (arg?.type === 'NewExpression' && ['Map', 'Set'].includes(arg.callee.name)));
    const symbol = node.type === 'CallExpression' && node.callee.name === 'Symbol' && (!arg || arg.type === 'StringLiteral');
    if (collection || freeze || symbol || (node.type === 'CallExpression' && node.callee.name === '__claudeFullSourceUrl')) {
      edits.push({ start: node.start, end: node.start, text: '/* @__PURE__ */' });
    }
    if (node.type === 'BinaryExpression' && Number.isFinite(product(node))) {
      edits.push({ start: node.start, end: node.end, text: '(' + product(node) + ')' });
    }
  }
  let boundary = 0;
  for (const edit of edits.filter(e => {
    if (e.start < boundary) return false;
    boundary = e.end;
    return true;
  }).reverse()) body = body.slice(0, edit.start) + edit.text + body.slice(edit.end);
  return body;
}

async function pureModules(candidates, outputs, outDir) {
  const result = await build({
    ...options, outdir: outDir, entryPoints: candidates.map((file, i) => ({ in: String(i), out: String(i) })),
    plugins: [{ name: 'side-effects', setup(builder) {
      builder.onResolve({ filter: /.*/ }, ({ path, kind, namespace }) => {
        if (kind === 'entry-point') return { path, namespace: 'probe' };
        if (namespace === 'probe') return { path, namespace: 'chunk' };
        return { path, external: true, sideEffects: false };
      });
      builder.onLoad({ filter: /.*/, namespace: 'probe' }, ({ path }) => ({ contents: 'import "' + path + '";' }));
      builder.onLoad({ filter: /.*/, namespace: 'chunk' }, ({ path }) => ({ contents: purityProbe(outputs.get(candidates[Number(path)])) }));
    } }],
  });
  return new Set(result.outputFiles.filter((file) => !file.contents.length)
    .map((file) => candidates[parseInt(relative(outDir, file.path), 10)]));
}

export async function groupSharedChunks(repoRoot, outDir, result, outputs) {
  const meta = new Map(Object.entries(result.metafile.outputs).map(([f, value]) => [resolve(repoRoot, f), value]));
  const chunk = (f) => relative(outDir, f).startsWith('scripts/_chunks/');
  const candidates = [...outputs.keys()].filter(chunk);
  if (!candidates.length) return;
  const pure = await pureModules(candidates, outputs, outDir);
  const signatures = new Map();
  // Group only equal ordered initialization effects. This can include the
  // effectful module itself and the thin facades that re-export it.
  function signature(file, stack = new Set()) {
    if (stack.has(file)) return { depth: Infinity, effects: [] };
    if (signatures.has(file)) return signatures.get(file);
    let depth = 0;
    const effects = new Set();
    for (const dep of meta.get(file).imports) {
      if (dep.external || dep.kind !== 'import-statement') continue;
      const target = resolve(repoRoot, dep.path);
      const child = signature(target, new Set([...stack, file]));
      depth = Math.max(depth, child.depth + 1);
      for (const effect of child.effects) effects.add(effect);
      if (!pure.has(target)) effects.add(target);
    }
    const value = { depth, effects: [...effects] };
    signatures.set(file, value);
    return value;
  }
  const dynamic = new Set([...meta.values()].flatMap((m) => m.imports.filter((d) => d.kind === 'dynamic-import' && !d.external).map((d) => resolve(repoRoot, d.path))));
  const buckets = new Map();
  for (const file of candidates) {
    const sig = signature(file);
    if (!Number.isFinite(sig.depth)) continue;
    const effects = pure.has(file) ? sig.effects : [...sig.effects, file];
    const key = JSON.stringify(effects);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(file);
  }
  const groups = new Map();
  const membership = new Map();
  for (const members of buckets.values()) {
    let batch = [];
    let bytes = 0;
    function finish() {
      if (batch.length < 2) return;
      const file = resolve(outDir, 'scripts/_chunks/shared-' + groups.size + '.mjs');
      groups.set(file, batch);
      batch.forEach((member, i) => membership.set(member, { file, prefix: 'm' + i + '_' }));
    }
    for (const member of members.sort((a, b) => signature(a).depth - signature(b).depth || a.localeCompare(b))) {
      if (bytes + outputs.get(member).length > 240 * 1024) {
        finish();
        batch = [];
        bytes = 0;
      }
      batch.push(member);
      bytes += outputs.get(member).length;
    }
    finish();
  }
  // Contracting vertices of a DAG can introduce a cycle. Dissolve a group
  // if a dependency can lead out of that group and back into it.
  for (const [library, members] of groups) {
    const visited = new Set();
    const stack = [...members];
    while (stack.length) {
      const file = stack.pop();
      if (visited.has(file)) continue;
      visited.add(file);
      for (const dep of meta.get(file).imports) {
        if (dep.external || dep.kind !== 'import-statement') continue;
        const target = resolve(repoRoot, dep.path);
        const group = membership.get(target)?.file;
        if (group === library && !members.includes(file)) {
          groups.delete(library);
          for (const member of members) membership.delete(member);
          stack.length = 0;
          break;
        }
        stack.push(...(groups.get(group) ?? [target]));
      }
    }
  }
  // The compiler sometimes emits an entry that only renames a chunk's
  // exports. Reuse its public path if this preserves the exact static load
  // order. Dynamic imports must keep their original namespace.
  const promoted = new Map();
  const canonical = path => membership.get(path)?.file ?? path;
  function staticClosure(target) {
    const loaded = new Set([target]);
    for (const dep of loaded) {
      for (const member of groups.get(dep) ?? [dep]) {
        for (const edge of meta.get(member).imports) {
          if (!edge.external && edge.kind === 'import-statement') loaded.add(canonical(resolve(repoRoot, edge.path)));
        }
      }
    }
    return loaded;
  }
  for (const [file, info] of meta) {
    if (chunk(file) || !outputs.has(file) || !info.entryPoint || Object.keys(info.inputs).length || !info.exports.length) continue;
    if (!info.imports.length || info.imports.some(edge => edge.external || edge.kind !== 'import-statement')) continue;
    const target = resolve(repoRoot, info.imports[0].path);
    const impl = meta.get(target);
    if (!impl || !chunk(target) || !outputs.has(target) || impl.entryPoint || dynamic.has(target) || membership.has(target) ||
        !Object.hasOwn(impl.inputs, info.entryPoint) || impl.exports.length !== info.exports.length ||
        !Number.isFinite(signature(target).depth)) continue;
    // Additional side-effect imports must already run via the first import.
    const loaded = staticClosure(target);
    if (info.imports.some(edge => !loaded.has(canonical(resolve(repoRoot, edge.path))))) continue;
    const [head, ...rest] = parse(Buffer.from(outputs.get(file)).toString(), { sourceType: 'module' }).program.body;
    const tail = rest.pop();
    if (head?.type !== 'ImportDeclaration' || tail?.type !== 'ExportNamedDeclaration' || tail.source ||
        !rest.every(n => n.type === 'ImportDeclaration' && !n.specifiers.length)) continue;
    const names = new Map(tail.specifiers.map(s => [s.local?.name, s.exported?.name]));
    const aliases = new Map(head.specifiers.map(s => [s.imported?.name, names.get(s.local?.name)]));
    if (aliases.size !== impl.exports.length || !impl.exports.every(name => aliases.get(name))) continue;
    promoted.set(file, [target]);
    membership.set(target, { file, aliases });
  }
  if (!groups.size && !promoted.size) return;
  function exportList(file, reverse) {
    const { prefix, aliases } = membership.get(file);
    if (aliases) return [...aliases].map(([key, name]) => name + ' as ' + key).join(', ');
    return meta.get(file).exports.map((name) => reverse ? prefix + name + ' as ' + name : name + ' as ' + prefix + name).join(', ');
  }
  const rewritten = new Map();
  for (const file of [...outputs.keys(), ...groups.keys()]) {
    if (membership.has(file)) continue;
    const members = groups.get(file) ?? promoted.get(file) ?? [];
    const externalPath = (target) => './' + relative(dirname(file), target);
    const compiled = await build({
      ...options, entryPoints: [file], outfile: file,
      plugins: [{ name: 'shared-library', setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path, importer, kind, namespace }) => {
          if (kind === 'entry-point') return { path, namespace: groups.has(path) ? 'library' : 'source' };
          if (namespace === 'library') return { path, namespace: 'source' };
          if (namespace === 'facade') return { path, external: true };
          if (!path.startsWith('.')) return { path, external: true };
          const target = resolve(dirname(importer), path);
          if (members.includes(target)) return { path: target, namespace: 'source' };
          if (membership.has(target)) return { path: target, namespace: 'facade' };
          return { path: externalPath(target), external: true };
        });
        builder.onLoad({ filter: /.*/, namespace: 'source' }, ({ path }) => {
          // A lazy consumer needs the original namespace, including live
          // bindings, without moving evaluation into the entry's static imports.
          let contents = Buffer.from(outputs.get(path)).toString();
          if (/\bimport\s*['"(]/.test(contents)) {
            const ast = parse(contents, { sourceType: 'module', createImportExpressions: true });
            const edits = [];
            for (const node of syntaxNodes(ast.program)) {
              // Importing for side effects needs no bindings from the facade.
              if (node.type === 'ImportDeclaration' && !node.specifiers.length) {
                const target = resolve(dirname(path), node.source.value);
                const dep = membership.get(target);
                if (dep && !members.includes(target)) {
                  const url = './' + relative(dirname(path), dep.file);
                  edits.push({ start: node.source.start, end: node.source.end, expr: JSON.stringify(url) });
                }
              }
              if (node.type !== 'ImportExpression' || node.source.type !== 'StringLiteral') continue;
              const group = membership.get(resolve(dirname(path), node.source.value));
              if (!group) continue;
              const url = './' + relative(dirname(path), group.file);
              edits.push({ start: node.start, end: node.end, expr: 'import(' + JSON.stringify(url) + ').then(m=>m.ns_' + group.prefix + ')' });
            }
            for (const edit of edits.reverse()) contents = contents.slice(0, edit.start) + edit.expr + contents.slice(edit.end);
          }
          return { contents };
        });
        builder.onLoad({ filter: /.*/, namespace: 'library' }, () => ({
          contents: members.map((m) => {
            const from = ' from ' + JSON.stringify(m) + ';';
            const projection = 'export {' + exportList(m, false) + '}' + from;
            return dynamic.has(m) ? projection + 'export * as ns_' + membership.get(m).prefix + from : projection;
          }).join('\n'),
        }));
        builder.onLoad({ filter: /.*/, namespace: 'facade' }, ({ path }) => ({
          contents: 'export {' + exportList(path, true) + '} from ' + JSON.stringify(externalPath(membership.get(path).file)),
        }));
      } }],
    });
    rewritten.set(file, compiled.outputFiles[0].contents);
  }
  outputs.clear();
  for (const [path, data] of rewritten) outputs.set(path, data);
}

// Fold private chunks into their sole importer. Shared chunks keep their ESM
// identity (mutable exports and initialization run once across all entries).
export async function foldPrivateChunks(repoRoot, outDir, result, outputs, limit) {
  const consumers = new Map();
  for (const [path, meta] of Object.entries(result.metafile.outputs)) {
    for (const dep of meta.imports) {
      if (dep.external) continue;
      const file = resolve(repoRoot, dep.path);
      if (!consumers.has(file)) consumers.set(file, new Set());
      consumers.get(file).add(resolve(repoRoot, path));
    }
  }
  // esbuild hoists external static imports out of an inlined dynamic module.
  // Preserve lazy side effects unless the parent already imports those modules.
  const staticDeps = (path, seen = new Set()) => {
    const meta = result.metafile.outputs[relative(repoRoot, path)];
    for (const dep of meta.imports.filter((i) => i.kind === 'import-statement')) {
      const target = dep.external ? dep.path : resolve(repoRoot, dep.path);
      if (seen.has(target)) continue;
      seen.add(target);
      if (!dep.external) staticDeps(target, seen);
    }
    return seen;
  };
  // Chunks whose sole parent is an entry: the static dependencies the parent
  // does not load already are what folding would hoist.
  const candidates = [];
  for (const [file, parents] of consumers) {
    if (!relative(outDir, file).startsWith('scripts/_chunks/') || parents.size !== 1) continue;
    const [parent] = parents;
    // Only fold into retained entry modules, keeping the size test cumulative.
    if (relative(outDir, parent).startsWith('scripts/_chunks/')) continue;
    const loaded = staticDeps(parent);
    candidates.push({ file, parent, hoisted: loaded.has(file) ? [] : [...staticDeps(file)].filter((dep) => !loaded.has(dep)) });
  }
  // A hoisted module that is pure by the same probe the grouping uses (and its
  // whole static closure is in `hoisted`), or a Node builtin, has no top-level
  // effect; loading it early changes nothing observable. The folded module's
  // own body stays lazy in esbuild's inlined init. This returns the file slot
  // the --repo marketplace.json needs (#2410).
  const internal = [...new Set(candidates.flatMap((c) => c.hoisted))].filter((dep) => outputs.has(dep));
  const pure = internal.length ? await pureModules(internal, outputs, outDir) : new Set();
  const folded = new Map();
  for (const { file, parent, hoisted } of candidates) {
    if (!hoisted.every((dep) => outputs.has(dep) ? pure.has(dep) : isBuiltin(dep))) continue;
    const group = folded.get(parent) ?? [];
    if (group.reduce((n, f) => n + outputs.get(f).length, outputs.get(parent).length) + outputs.get(file).length > limit) continue;
    group.push(file);
    folded.set(parent, group);
  }
  for (const [parent, group] of folded) {
    const result = await build({
      entryPoints: [parent], outfile: parent, platform: 'node', target: 'node24', format: 'esm',
      write: false, bundle: true, minify: true, logLevel: 'silent',
      plugins: [{ name: 'private-chunks', setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path, importer }) => {
          if (!importer) return { path, namespace: 'output' };
          if (!path.startsWith('.')) return { path, external: true };
          const abs = resolve(dirname(importer), path);
          if (group.includes(abs)) return { path: abs, namespace: 'output' };
          return { path: './' + relative(dirname(parent), abs), external: true };
        });
        builder.onLoad({ filter: /.*/, namespace: 'output' }, ({ path }) => ({ contents: outputs.get(path), loader: 'js' }));
      } }],
    });
    outputs.set(parent, result.outputFiles[0].contents);
    for (const file of group) outputs.delete(file);
  }
}

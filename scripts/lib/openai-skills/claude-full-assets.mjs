import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isBuiltin } from 'node:module';
import { parse } from '@babel/parser';

const callee = (node) => node?.name ?? node?.property?.name;
const moduleProperty = (node) => node?.object?.type === 'MetaProperty' &&
  node.object.meta.name === 'import' && !node.computed && ['url', 'dirname', 'filename'].includes(node.property?.name);

export function* syntaxNodes(node) {
  yield node;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) yield* syntaxNodes(child);
    } else if (value?.type) yield* syntaxNodes(value);
  }
}

// Only follow unambiguous literal initializers. Paths passed in by an unknown
// caller remain undecided even if a similarly named file exists in the checkout.
function evaluate(node, bindings, context, seen = new Set()) {
  if (!node) return;
  if (moduleProperty(node)) {
    if (node.property.name === 'dirname') return dirname(context.source);
    if (node.property.name === 'filename') return context.source;
    return pathToFileURL(context.source);
  }
  if (node.type === 'TemplateLiteral') {
    const parts = node.expressions.map(expr => evaluate(expr, bindings, context, seen));
    if (parts.every(value => typeof value === 'string')) return node.quasis.map((q, i) => q.value.cooked + (parts[i] ?? '')).join('');
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const parts = [node.left, node.right].map(expr => evaluate(expr, bindings, context, seen));
    if (parts.every(value => typeof value === 'string')) return parts.join('');
  }
  if (node.type === 'MemberExpression' && node.property?.name === 'href') {
    return evaluate(node.object, bindings, context, seen)?.href;
  }
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'Identifier') {
    if (seen.has(node.name)) return;
    return evaluate(bindings.get(node.name), bindings, context, new Set([...seen, node.name]));
  }
  if (node.type === 'MemberExpression' && node.property.name === 'CLAUDE_PLUGIN_ROOT' &&
      node.object?.object?.name === 'process' && node.object?.property?.name === 'env') return context.root;
  if (node.type !== 'NewExpression' && node.type !== 'CallExpression') return;
  const fn = callee(node.callee);
  const helper = bindings.get(fn);
  if (helper?.type === 'ArrowFunctionExpression' && !seen.has(fn)) {
    const inner = new Map(bindings);
    helper.params.forEach((p, i) => {
      if (p.type === 'RestElement') inner.set(p.argument.name, node.arguments.slice(i));
      else inner.set(p.name, node.arguments[i]);
    });
    return evaluate(helper.body, inner, context, new Set([...seen, fn]));
  }
  if (fn === 'resolvePluginRoot') return context.root;
  const nodes = node.arguments.flatMap(arg => arg.type === 'SpreadElement' && Array.isArray(bindings.get(arg.argument.name))
    ? bindings.get(arg.argument.name) : [arg]);
  const args = nodes.map((arg) => evaluate(arg, bindings, context, seen));
  if (args.includes(undefined)) return;
  if (fn === 'pathToFileURL' && typeof args[0] === 'string' && isAbsolute(args[0])) return pathToFileURL(args[0]);
  if (fn === 'URL' && args[1] instanceof URL) return new URL(args[0], args[1]);
  if (fn === 'fileURLToPath' && args[0] instanceof URL) return fileURLToPath(args[0]);
  if (args.some((arg) => typeof arg !== 'string')) return;
  if (fn === 'dirname' && args.length) return dirname(args[0]);
  if (fn === 'join' && args.length) return join(...args);
  if (fn === 'resolve' && args.length && isAbsolute(args[0])) return resolve(...args);
}

// A single unknown basename in a fixed plugin directory has a finite set
// of tracked candidates. Never expand an unbounded directory or user path.
function directoryTargets(arg, valueOf, source, root, files) {
  const url = arg.property?.name === 'href' ? arg.object : arg;
  const template = url.type === 'NewExpression' && callee(url.callee) === 'URL' ? url.arguments[0] : url;
  if (template.type !== 'TemplateLiteral' || template.expressions.length !== 1) return [];
  const [prefix, suffix] = template.quasis.map(q => q.value.cooked);
  if (!/^\.\.?\//.test(prefix) || !prefix.endsWith('/') || !/^\.[cm]?js$/.test(suffix)) return [];
  let base = pathToFileURL(source);
  if (template !== url) {
    base = valueOf(url.arguments[1]);
    if (!(base instanceof URL) || base.protocol !== 'file:') return [];
  }
  const dir = relative(root, fileURLToPath(new URL(prefix, base)));
  return [...files].filter(f => dirname(f) === dir && f.endsWith(suffix));
}

// Follow local aliases of user/worktree paths. Unknown function returns and
// ambiguous variable declarations stay in class c.
function userPath(node, bindings, seen = new Set()) {
  if (!node) return false;
  if (node.type === 'Identifier') {
    if (seen.has(node.name)) return false;
    if (/^(?:repoRoot|projectDir|stateDir|sessionsDir|vaultDir|homeDir|stateMdPath|eventsFile|sessionLockPath|scopeFilePath|transcriptPath|ownerYaml)$/.test(node.name)) return true;
    return userPath(bindings.get(node.name), bindings, new Set([...seen, node.name]));
  }
  if (node.type === 'MemberExpression') return ['argv', 'opts', 'values'].includes(node.object.name);
  if (node.type === 'LogicalExpression') return userPath(node.left, bindings, seen) && userPath(node.right, bindings, seen);
  if (node.type !== 'CallExpression') return false;
  const fn = callee(node.callee);
  if (['homedir', 'cwd', 'activeDir', 'resolveStateDir'].includes(fn)) return true;
  return ['resolve', 'join', 'dirname', 'String'].includes(fn) && userPath(node.arguments[0], bindings, seen);
}

export function analyzeAssets(root, census, files) {
  const dynamic = [];
  const edges = [];
  const classes = { a: [], b: [], c: [] };
  const sources = new Map();
  const relocations = new Map();
  const targets = new Set();
  for (const file of census.closure.files) {
    const source = join(root, file);
    const body = readFileSync(source, 'utf8');
    const lines = body.split('\n');
    const sites = new Map();
    lines.forEach((line, i) => {
      if (/import\.meta\.url|readFileSync\(/.test(line)) sites.set(i + 1, new Set());
    });

    const ast = file.endsWith('.sh') ? [] : [...syntaxNodes(parse(body, { sourceType: 'unambiguous', attachComment: false, createImportExpressions: true }).program)];
    const bindings = new Map();
    for (const node of ast) {
      if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier') continue;
      bindings.set(node.id.name, bindings.has(node.id.name) ? undefined : node.init);
    }
    const factories = new Set(['createRequire']);
    for (const n of ast) {
      if (n.type === 'ImportDeclaration' && ['module', 'node:module'].includes(n.source.value)) {
        for (const spec of n.specifiers) if (spec.imported?.name === 'createRequire') factories.add(spec.local.name);
      }
    }
    const packageLoads = new Map();
    const edits = [];
    // The guard loader consumes specMap[*].specifier, and the probe runner
    // consumes PROBES[*].spec. Resolve those closed registries at their producers.
    const record = (node, value, reason) => {
      if (value instanceof URL) value = value.href;
      if (typeof value === 'string' && value.startsWith('file:')) value = fileURLToPath(value);
      const target = typeof value === 'string' && (isAbsolute(value) || /^\.\.?\//.test(value))
        ? relative(root, resolve(dirname(source), value)) : undefined;
      if (target && files.has(target)) { targets.add(target); edges.push([file, target]); }
      dynamic.push({ file, line: node.loc.start.line, ...(target && files.has(target) ? { target } : { reason }) });
      return target && files.has(target);
    };
    const reads = new Set();
    const userReads = new Set();
    for (const node of ast) {
      const line = node.loc.start.line;
      if (moduleProperty(node)) {
        const site = file + ':' + line;
        edits.push({ site, start: node.start, end: node.end, replacement: '__claudeFullSourceUrl(' + JSON.stringify(site) + ',' + JSON.stringify(node.property.name) + ',import.meta.url)' });
      }
      const valueOf = expr => evaluate(expr, bindings, { source, root });
      if (node.type === 'CallExpression' && callee(node.callee) === 'armGuard') {
        const arg = node.arguments[0];
        const specs = arg?.type === 'Identifier' ? bindings.get(arg.name) : arg;
        if (specs?.type !== 'ObjectExpression') record(node, undefined, 'unresolved armGuard registry');
        for (const prop of specs?.properties ?? []) {
          const spec = prop.value?.properties?.find(p => (p.key?.name ?? p.key?.value) === 'specifier');
          record(spec ?? prop, valueOf(spec?.value), 'unresolved guard specifier');
        }
      }
      const probeRegistry = file === 'scripts/lib/session-start-probes.mjs';
      const retention = file === 'scripts/lib/events-retention-banner.mjs';
      if ((retention || probeRegistry) && node.type === 'ObjectProperty' && node.key.name === 'spec') {
        record(node, valueOf(node.value), 'unresolved registry target');
      }
      if (node.type === 'ImportExpression' && node.source.type !== 'StringLiteral') {
        const arg = node.source;
        if (arg.type === 'TemplateLiteral' && arg.quasis[0].value.cooked.startsWith('data:')) continue;
        if (file === 'hooks/_lib/guard-source-loader.mjs' && arg.name === 'specifier') continue;
        if (retention && body.slice(arg.start, arg.end) === 'new URL(r.spec, import.meta.url).href') continue;
        if (probeRegistry && arg.object?.name === 'probe' && arg.property?.name === 'spec') continue;
        if (file === 'scripts/lib/env-check.mjs' && arg.name === 'name') {
          // Bundle packages probed by the shipped environment check. Public
          // callers may also probe packages supplied by their own environment.
          const calls = ast.filter(n => n.type === 'CallExpression' && callee(n.callee) === 'assertDepInstalled');
          const probes = [];
          for (const call of calls) {
            const name = valueOf(call.arguments[0]);
            if (typeof name === 'string') {
              const spec = JSON.stringify(name);
              dynamic.push({ file, line: call.loc.start.line, bundled: name });
              probes.push('name===' + spec + '?import(' + spec + '):');
            } else record(call, undefined, 'unresolved dependency probe');
          }
          edits.push({ start: node.start, end: node.end, replacement: '(' + probes.join('') + 'import(name))' });
          continue;
        }
        const value = valueOf(arg);
        if (typeof value === 'string' && isBuiltin(value)) continue;
        if (value === undefined) {
          const candidates = directoryTargets(arg, valueOf, source, root, files);
          if (candidates.length) {
            for (const f of candidates) record(node, join(root, f), 'unresolved directory target');
            // esbuild handles direct template imports with its native glob
            // dispatcher. URL-based imports retain their restored source URL.
            continue;
          }
        }
        if (record(node, value, 'unresolved import') && typeof value === 'string' && /^\.\.?\//.test(value)) {
          const site = file + ':' + line;
          edits.push({ start: arg.start, end: arg.end, replacement: 'new URL(' + JSON.stringify(value) +
            ',__claudeFullSourceUrl(' + JSON.stringify(site) + ',"url",import.meta.url))'});
        }
      }
      if (!['CallExpression', 'NewExpression'].includes(node.type)) continue;
      const requireFactory = expr => expr?.type === 'CallExpression' && factories.has(callee(expr.callee));
      if (requireFactory(node.callee) || requireFactory(bindings.get(node.callee.name))) {
        const arg = node.arguments[0];
        const value = valueOf(arg);
        if (typeof value !== 'string' || value.startsWith('.') || isAbsolute(value)) {
          const factory = requireFactory(node.callee) ? node.callee : bindings.get(node.callee.name);
          const base = valueOf(factory.arguments[0]);
          const filename = base instanceof URL ? fileURLToPath(base) : base;
          const target = typeof value === 'string' && typeof filename === 'string' && isAbsolute(filename)
            ? resolve(dirname(filename), value) : undefined;
          record(node, target, 'unresolved require');
        } else if (!isBuiltin(value)) {
          // Keep the synchronous require condition and lazy package evaluation,
          // including when the source shadows the CommonJS name "require".
          const name = '__claudeFullPackage' + packageLoads.size;
          packageLoads.set(name, value);
          edits.push({ start: node.start, end: node.end, replacement: name + '()' });
          dynamic.push({ file, line, bundled: value });
        }
      }
      const name = callee(node.callee);
      if (!['URL', 'readFileSync', 'join', 'resolve'].includes(name)) continue;
      if (name === 'readFileSync') {
        reads.add(line);
        const arg = node.arguments[0];
        if (arg?.type === 'NumericLiteral' || userPath(arg, bindings)) userReads.add(line);
      }
      let value = evaluate(name === 'readFileSync' ? node.arguments[0] : node, bindings, { root, source });
      if (value instanceof URL && value.protocol === 'file:') value = fileURLToPath(value);
      if (typeof value !== 'string' || !isAbsolute(value)) continue;
      const target = relative(root, value);
      if (!files.has(target)) continue;
      targets.add(target);
      edges.push([file, target]);
      // Version reads in the built edition use the shipped Claude manifest.
      if (target === 'package.json' && name === 'readFileSync' &&
          files.has('.claude-plugin/plugin.json') && /\.version\b/.test(body.slice(node.end, node.end + 30))) {
        const arg = node.arguments[0];
        edits.push({ start: arg.start, end: arg.end, replacement: '__claudeFullSourceUrl(".claude-plugin/plugin.json:0","asset",import.meta.url)' });
      }
      for (let i = line; i <= node.loc.end.line; i++) sites.get(i)?.add(target);
    }
    for (const [line, paths] of sites) {
      const site = file + ':' + line;
      if (paths.size) classes.a.push({ site, paths: [...paths].sort() });
      else if (userReads.has(line)) classes.b.push(site);
      else classes.c.push({ site, reason: reads.has(line) ? 'unresolved read argument' :
        edits.some((e) => e.site === site) ? 'module identity or computed path' : 'no literal file read on census line' });
    }
    if (edits.length) {
      let contents = body;
      // An enclosing asset rewrite subsumes edits to its URL argument.
      let boundary = 0;
      const disjoint = edits.sort((a, b) => a.start - b.start || b.end - a.end).filter((edit) => {
        if (edit.start < boundary) return false;
        boundary = edit.end;
        return true;
      });
      for (const { start, end, replacement } of disjoint.reverse()) contents = contents.slice(0, start) + replacement + contents.slice(end);
      for (const [name, pkg] of packageLoads) {
        contents += '\nimport ' + name + ' from ' + JSON.stringify('claude-full:require:' + pkg) + ';';
      }
      sources.set(source, contents);
    }
  }
  return { classes, targets, sources, relocations, dynamic, edges };
}

// esbuild chooses the actual output module only after tree shaking and splitting.
export function restoreSourceUrls(body, output, relocations) {
  let needsPath = false;
  let needsDir = false;
  const restored = body.replace(/__claudeFullSourceUrl\("([^"]+):(\d+)","(url|asset|dirname|filename)",import\.meta\.url\)/g, (_, file, line, property) => {
    if (file === output) return 'import.meta.' + property;
    const site = file + ':' + line;
    if (property !== 'asset') relocations.set(site, { site, property, output, fixed: true });
    const path = relative(dirname(output), file).split(sep).map(encodeURIComponent).join('/');
    const url = 'new URL(' + JSON.stringify(path) + ',import.meta.url)';
    if (property === 'asset') return url;
    if (property === 'url') return url + '.href';
    needsPath = true;
    const name = '__cfFileURLToPath(' + url + ')';
    if (property === 'filename') return name;
    needsDir = true;
    return '__cfDirname(' + name + ')';
  });
  return needsPath ? restored.replace(/^(#![^\n]*\n)?/, (head) =>
    head + (needsDir ? 'import {dirname as __cfDirname} from "node:path";\n' : '') + 'import {fileURLToPath as __cfFileURLToPath} from "node:url";\n') : restored;
}

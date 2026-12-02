import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import MagicString from 'magic-string';
import { build as viteBuild, parseAst } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const GAS_OUT_DIR = path.join(ROOT_DIR, 'gas');

interface AstNodeLike {
  type?: string;
  start?: number;
  end?: number;
  async?: boolean;
  operator?: string;
  bigint?: string;
  raw?: string;
  regex?: { pattern?: string; flags?: string };
  param?: unknown;
  key?: AstNodeLike;
  value?: AstNodeLike;
  argument?: AstNodeLike;
  callee?: AstNodeLike;
  arguments?: AstNodeLike[];
  object?: AstNodeLike;
  property?: AstNodeLike;
  computed?: boolean;
  name?: string;
  [k: string]: unknown;
}

function walkAst(
  node: unknown,
  parent: AstNodeLike | null,
  visitor: (n: AstNodeLike, p: AstNodeLike | null) => void,
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) {
      walkAst(item, parent, visitor);
    }
    return;
  }
  const obj = node as AstNodeLike;
  if (typeof obj.type === 'string') {
    visitor(obj, parent);
  }
  for (const key of Object.keys(obj)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const val = obj[key];
    if (val && typeof val === 'object') {
      walkAst(val, typeof obj.type === 'string' ? obj : parent, visitor);
    }
  }
}

/**
 * Google Apps Script `google.script.run` and `doGet`/`doPost` require synchronous
 * return values (returning a Promise serializes to `{}` or fails).
 * Because our GAS `fetch` / `gas_fetcher` executes synchronously over `UrlFetchApp`,
 * transforming `async`/`await` + `Promise.all`/`Promise.resolve` into synchronous code
 * keeps every module 100% compatible with both Node (`async`) and GAS (`sync`).
 */
export function transformAsyncToSyncJs(jsSource: string, filename = 'module.js'): string {
  const ast = parseAst(jsSource);
  const ms = new MagicString(jsSource);
  const removedRanges: Array<[number, number]> = [];

  const markRemove = (start: number, end: number, replacement = '') => {
    if (start < 0 || end <= start) return;
    // Prevent duplicate/overlapping edits
    for (const [rs, re] of removedRanges) {
      if (Math.max(rs, start) < Math.min(re, end)) {
        return;
      }
    }
    removedRanges.push([start, end]);
    if (replacement) {
      ms.overwrite(start, end, replacement);
    } else {
      ms.remove(start, end);
    }
  };

  walkAst(ast, null, (node, parent) => {
    // 1. Strip `async` modifier from functions / methods
    if (
      (node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression') &&
      node.async === true &&
      typeof node.start === 'number'
    ) {
      if (
        (parent?.type === 'MethodDefinition' || parent?.type === 'Property') &&
        parent.value === node &&
        typeof parent.start === 'number' &&
        typeof parent.key?.start === 'number'
      ) {
        const prefixSlice = jsSource.slice(parent.start, parent.key.start);
        const match = /\basync\b/.exec(prefixSlice);
        if (match) {
          const absStart = parent.start + match.index;
          markRemove(absStart, absStart + 5, '');
        }
      } else if (jsSource.slice(node.start, node.start + 5) === 'async') {
        markRemove(node.start, node.start + 5, '');
      }
    }

    // 2. Strip `await` operator
    if (node.type === 'AwaitExpression' && typeof node.start === 'number') {
      if (jsSource.slice(node.start, node.start + 5) === 'await') {
        markRemove(node.start, node.start + 5, '');
      }
    }

    // 3. Transform `Promise.all(arg)` and `Promise.resolve(arg)` into synchronous pass-through
    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      !node.callee.computed &&
      node.callee.object?.type === 'Identifier' &&
      node.callee.object.name === 'Promise' &&
      node.callee.property?.type === 'Identifier' &&
      typeof node.callee.start === 'number' &&
      typeof node.callee.end === 'number'
    ) {
      const propName = node.callee.property.name;
      const args = node.arguments ?? [];
      if (propName === 'all' && args.length === 1) {
        // Promise.all(x) -> (x)
        markRemove(node.callee.start, node.callee.end, '');
      } else if (propName === 'resolve') {
        if (args.length === 0 && typeof node.start === 'number' && typeof node.end === 'number') {
          markRemove(node.start, node.end, 'undefined');
        } else if (args.length === 1) {
          markRemove(node.callee.start, node.callee.end, '');
        }
      }
    }
  });

  const out = ms.toString();
  // Verify resulting JS parses cleanly
  try {
    parseAst(out);
  } catch (err) {
    throw new Error(
      `Async-to-sync AST transform produced invalid syntax in ${filename}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return out;
}

// Matches bidirectional, invisible format, control (except \t/\r/\n), and replacement characters
// that trigger GitHub's "bidirectional or hidden Unicode text" security warning.
const HIDDEN_OR_CONTROL_CHAR_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u0600-\u0605\u061C\u115F\u1160\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFF\u{E0000}-\u{E007F}\p{Cf}]/gu;

function escapeCharForJsLiteral(ch: string): string {
  const cp = ch.codePointAt(0)!;
  if (cp <= 0xffff) {
    return `\\u${cp.toString(16).padStart(4, '0')}`;
  }
  return `\\u{${cp.toString(16)}}`;
}

function sanitizeJsHiddenUnicode(jsSource: string, filename = 'bundle.js'): string {
  HIDDEN_OR_CONTROL_CHAR_RE.lastIndex = 0;
  if (!HIDDEN_OR_CONTROL_CHAR_RE.test(jsSource)) {
    return jsSource;
  }

  const ast = parseAst(jsSource);
  const ms = new MagicString(jsSource);
  const touchedRanges: Array<[number, number]> = [];

  const isTouched = (start: number, end: number) =>
    touchedRanges.some(([rs, re]) => Math.max(rs, start) < Math.min(re, end));

  walkAst(ast, null, (node) => {
    if (
      (node.type === 'Literal' || node.type === 'TemplateElement') &&
      typeof node.start === 'number' &&
      typeof node.end === 'number' &&
      node.end > node.start
    ) {
      const slice = jsSource.slice(node.start, node.end);
      HIDDEN_OR_CONTROL_CHAR_RE.lastIndex = 0;
      if (!HIDDEN_OR_CONTROL_CHAR_RE.test(slice)) return;
      if (isTouched(node.start, node.end)) return;
      touchedRanges.push([node.start, node.end]);

      const replaced = slice.replace(HIDDEN_OR_CONTROL_CHAR_RE, (ch, offset: number) => {
        let backslashCount = 0;
        for (let i = offset - 1; i >= 0 && slice[i] === '\\'; i--) {
          backslashCount++;
        }
        // If escaped by a literal odd backslash (e.g. `\<U+200B>`), keep valid syntax
        if (backslashCount % 2 === 1) {
          return escapeCharForJsLiteral(ch).slice(1);
        }
        return escapeCharForJsLiteral(ch);
      });
      ms.overwrite(node.start, node.end, replaced);
    }
  });

  // Strip any remaining hidden/bidi/control characters outside literals (e.g. comments)
  let out = ms.toString();
  HIDDEN_OR_CONTROL_CHAR_RE.lastIndex = 0;
  if (HIDDEN_OR_CONTROL_CHAR_RE.test(out)) {
    out = out.replace(HIDDEN_OR_CONTROL_CHAR_RE, '');
  }

  try {
    parseAst(out);
  } catch (err) {
    throw new Error(
      `Hidden Unicode sanitization produced invalid JS in ${filename}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return out;
}

function assertNoHiddenUnicode(content: string, label: string): void {
  HIDDEN_OR_CONTROL_CHAR_RE.lastIndex = 0;
  const match = HIDDEN_OR_CONTROL_CHAR_RE.exec(content);
  if (match) {
    const cp = match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
    throw new Error(`${label} contains hidden/bidi/control Unicode character U+${cp}`);
  }
}

function createGasEsbuildPlugin(): esbuild.Plugin {
  const cryptoShim = path.join(ROOT_DIR, 'src/gas/node_crypto_shim.ts');
  const bufferShim = path.join(ROOT_DIR, 'src/gas/node_buffer_shim.ts');
  const gasSecurity = path.join(ROOT_DIR, 'src/gas/gas_security.ts');
  const gasFetcher = path.join(ROOT_DIR, 'src/gas/gas_fetcher.ts');
  const gasCache = path.join(ROOT_DIR, 'src/gas/gas_cache.ts');
  const srcRoot = path.join(ROOT_DIR, 'src');

  return {
    name: 'gas-bundle-plugin',
    setup(build) {
      build.onResolve({ filter: /^(node:)?crypto$/ }, () => ({
        path: cryptoShim,
      }));
      build.onResolve({ filter: /^(node:)?buffer$/ }, () => ({
        path: bufferShim,
      }));
      build.onResolve({ filter: /^\.\/(security|fetcher|cache)(\.ts)?$/ }, (args) => {
        const importerNorm = path.normalize(args.importer);
        if (
          importerNorm.startsWith(path.join(srcRoot, 'server')) ||
          importerNorm.startsWith(path.join(srcRoot, 'gas'))
        ) {
          if (args.path.includes('security')) return { path: gasSecurity };
          if (args.path.includes('fetcher')) return { path: gasFetcher };
          if (args.path.includes('cache')) return { path: gasCache };
        }
        return undefined;
      });

      build.onLoad({ filter: /\.ts$/ }, async (args) => {
        const normalized = path.normalize(args.path);
        if (!normalized.startsWith(srcRoot)) return undefined;

        const rawTs = await fs.promises.readFile(normalized, 'utf8');
        const stripped = esbuild.transformSync(rawTs, {
          loader: 'ts',
          target: 'es2017',
          sourcefile: normalized,
        });
        const syncJs = transformAsyncToSyncJs(stripped.code, normalized);
        return {
          contents: syncJs,
          loader: 'js',
          resolveDir: path.dirname(normalized),
        };
      });
    },
  };
}

async function buildGasCodeGs(): Promise<string> {
  const polyfillsPath = path.join(ROOT_DIR, 'src/gas/polyfills.ts');
  const polyfillsRaw = await fs.promises.readFile(polyfillsPath, 'utf8');
  const polyfillsJs = sanitizeJsHiddenUnicode(
    esbuild.transformSync(polyfillsRaw, {
      loader: 'ts',
      target: 'es2017',
      format: 'iife',
      minify: false,
      charset: 'ascii',
      sourcefile: polyfillsPath,
    }).code,
    'polyfills.js',
  );

  const entryPath = path.join(ROOT_DIR, 'src/gas/index.ts');
  const bundleResult = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: '__StreamLensGas',
    platform: 'browser',
    mainFields: ['browser', 'module', 'main'],
    conditions: ['browser', 'import', 'default'],
    target: 'es2017',
    minify: false,
    charset: 'ascii',
    plugins: [createGasEsbuildPlugin()],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  if (!bundleResult.outputFiles || bundleResult.outputFiles.length === 0) {
    throw new Error('esbuild produced no output for Code.gs');
  }

  const coreBundleJs = sanitizeJsHiddenUnicode(bundleResult.outputFiles[0].text, 'coreBundle.js');

  // Verify no unresolved async functions, await expressions, or CommonJS require() leaks exist
  if (/\brequire\(["']node:/.test(coreBundleJs)) {
    throw new Error('Built Code.gs still references node:* modules via require()');
  }
  const bundledAst = parseAst(coreBundleJs);
  let asyncLeakCount = 0;
  walkAst(bundledAst, null, (node) => {
    if (
      (node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression') &&
      node.async === true
    ) {
      asyncLeakCount++;
    } else if (node.type === 'AwaitExpression') {
      asyncLeakCount++;
    }
  });
  if (asyncLeakCount > 0) {
    throw new Error(`Built Code.gs still contains ${asyncLeakCount} async/await node(s)`);
  }

  const wrapperFooter = `
function doGet(e) {
  return __StreamLensGas.doGet(e);
}

function doPost(e) {
  return __StreamLensGas.doPost(e);
}

function gasApiDispatch(req) {
  return __StreamLensGas.gasApiDispatch(req);
}

function gasProxyImageBase64(imageUrl) {
  return __StreamLensGas.gasProxyImageBase64(imageUrl);
}

function gasProxyImagesBatch(imageUrls) {
  return __StreamLensGas.gasProxyImagesBatch(imageUrls);
}

function gasHlsProxy(req) {
  return __StreamLensGas.gasHlsProxy(req);
}

function gasFetchBinaryBase64(req) {
  return __StreamLensGas.gasFetchBinaryBase64(req);
}
`.trim();

  const fullCodeGs = [
    '// Built for Google Apps Script V8 Runtime',
    '// Generated by scripts/build-gas.ts -- do not edit manually.',
    '',
    polyfillsJs.trim(),
    '',
    coreBundleJs.trim(),
    '',
    wrapperFooter,
    '',
  ].join('\n');

  const fullCodeAst = parseAst(fullCodeGs);
  const gasSyntaxIssues = new Set<string>();
  walkAst(fullCodeAst, null, (node, parent) => {
    if (node.type === 'ChainExpression') gasSyntaxIssues.add('ChainExpression (?.)');
    else if (node.type === 'LogicalExpression' && node.operator === '??') gasSyntaxIssues.add('Nullish coalescing (??)');
    else if (node.type === 'Literal' && node.bigint) gasSyntaxIssues.add(`BigInt literal (${node.raw ?? node.bigint})`);
    else if (node.type === 'Literal' && node.regex?.flags && /[sdvy]/.test(node.regex.flags)) {
      gasSyntaxIssues.add(`Unsupported regex flag (${node.regex.flags})`);
    } else if (node.type === 'CatchClause' && !node.param) gasSyntaxIssues.add('Optional catch binding');
    else if (node.type === 'SpreadElement' && parent?.type === 'ObjectExpression') gasSyntaxIssues.add('Object spread');
    else if (node.type === 'RestElement' && parent?.type === 'ObjectPattern') gasSyntaxIssues.add('Object rest');
    else if (
      node.type === 'PropertyDefinition' ||
      node.type === 'PrivateIdentifier' ||
      node.type === 'StaticBlock'
    ) {
      gasSyntaxIssues.add(node.type);
    }
  });
  if (gasSyntaxIssues.size > 0) {
    throw new Error(`Built Code.gs contains GAS-incompatible syntax: ${[...gasSyntaxIssues].join(', ')}`);
  }

  assertNoHiddenUnicode(fullCodeGs, 'gas/Code.gs');
  await fs.promises.writeFile(path.join(GAS_OUT_DIR, 'Code.gs'), fullCodeGs, 'utf8');
  return fullCodeGs;
}

async function buildGasIndexHtml(): Promise<string> {
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await viteBuild({
      root: ROOT_DIR,
      mode: 'production',
      logLevel: 'silent',
      build: {
        outDir: 'dist',
        emptyOutDir: true,
        assetsInlineLimit: 100000000,
        rolldownOptions: {
          output: {
            codeSplitting: false,
          },
        },
      },
    });
  } finally {
    if (prevNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prevNodeEnv;
    }
  }

  const distDir = path.join(ROOT_DIR, 'dist');
  let html = await fs.promises.readFile(path.join(distDir, 'index.html'), 'utf8');

  // Inline stylesheets
  html = html.replace(
    /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi,
    (_full, href: string) => {
      const relPath = href.replace(/^\//, '');
      const absCss = path.join(distDir, relPath);
      if (!fs.existsSync(absCss)) {
        throw new Error(`Missing built CSS asset: ${absCss}`);
      }
      const css = fs.readFileSync(absCss, 'utf8').replace(/<\/style/gi, '<\\/style');
      return `<style>${css}</style>`;
    },
  );

  // Collect & inline built module scripts cleanly at the end of <body>
  const inlinedScripts: string[] = [];
  html = html.replace(
    /<script\b([^>]*)src=["']([^"']+)["']([^>]*)><\/script>/gi,
    (_full, _pre: string, src: string) => {
      const relPath = src.replace(/^\//, '');
      const absJs = path.join(distDir, relPath);
      if (!fs.existsSync(absJs)) {
        throw new Error(`Missing built JS asset: ${absJs}`);
      }
      const rawJs = fs.readFileSync(absJs, 'utf8');
      const sanitizedJs = sanitizeJsHiddenUnicode(rawJs, relPath);
      const js = sanitizedJs.replace(/<\/script/gi, '<\\/script');
      inlinedScripts.push(`<script type="module">\n${js}\n</script>`);
      return '';
    },
  );

  if (inlinedScripts.length > 0) {
    const scriptBlock = inlinedScripts.join('\n');
    html = html.replace('</body>', () => `${scriptBlock}\n  </body>`);
  }

  if (/src=["']\/?assets\//i.test(html) || /href=["']\/?assets\//i.test(html)) {
    throw new Error('Uninlined local /assets/ reference found in Index.html');
  }

  assertNoHiddenUnicode(html, 'gas/Index.html');
  await fs.promises.writeFile(path.join(GAS_OUT_DIR, 'Index.html'), html, 'utf8');
  return html;
}

async function writeAppsScriptManifest(): Promise<void> {
  const manifest = {
    timeZone: 'Asia/Tokyo',
    dependencies: {},
    exceptionLogging: 'STACKDRIVER',
    runtimeVersion: 'V8',
    webapp: {
      executeAs: 'USER_DEPLOYING',
      access: 'ANYONE_ANONYMOUS',
    },
  };
  await fs.promises.writeFile(
    path.join(GAS_OUT_DIR, 'appsscript.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
}

async function main() {
  await fs.promises.mkdir(GAS_OUT_DIR, { recursive: true });
  await writeAppsScriptManifest();
  const [codeGs, indexHtml] = await Promise.all([buildGasCodeGs(), buildGasIndexHtml()]);
  console.log(
    `[build-gas] Generated gas/appsscript.json, gas/Code.gs (${(codeGs.length / 1024).toFixed(
      1,
    )} KB), gas/Index.html (${(indexHtml.length / 1024).toFixed(1)} KB)`,
  );
}

main().catch((err) => {
  console.error('[build-gas] Build failed:', err);
  process.exit(1);
});

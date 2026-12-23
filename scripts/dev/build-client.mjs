#!/usr/bin/env node
/**
 * Build the browser half into the exact shape the DSH web module table loads.
 *
 * Produces `dist/client.js`:
 *
 *   window.__ModuleLoader__.load({
 *     id: "<package name>",
 *     factory(require) { var module = { exports: {} }; var exports = module.exports; ...; return module.exports }
 *   });
 *   //# sourceMappingURL=client.js.map
 *
 * Platform facts this script relies on (DSH 0.2.2-rc.5, @deepseek-ai/dsh-client-modules):
 * - `id` must be the package name (or `<package name>/client`);
 * - only platform seed words and modules declared in `dsh.client.external` may
 *   be required at runtime (react, react/jsx-runtime, react-dom and
 *   react-dom/client are seed words);
 * - HMR polls exactly the file `exports["./client"]` resolves to, so a stable
 *   output path is what makes `--watch` hot-reload a running page;
 * - a `<bundle>.map` next to the bundle is served through the host's combo map route.
 */
import { build, context } from 'esbuild'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const watch = process.argv.includes('--watch')

/**
 * Platform seed words plus the shared UI primitives module this bundle declares
 * in `dsh.client.external`. Keep in sync with the host's static module table: a
 * specifier that is neither a seed word nor a declared `dsh.client` dependency
 * fails at runtime with "missed the module table". The Switch primitive is the
 * same shared component the built-in agent-team switch uses.
 */
const EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/dsh-client-ui-primitives/client',
]

const banner = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(pkg.name)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
`

const footer = `
    return module.exports;
  }
});
`

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: [path.join(root, 'client/index.tsx')],
  outfile: path.join(root, 'dist/client.js'),
  bundle: true,
  // CommonJS output turns externals into `require("<specifier>")`, which the
  // factory parameter resolves against the platform module table.
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  external: EXTERNALS,
  // Plain CSS stays a JS string; the client injects it with the platform's
  // `data-plugin` / `data-plugin-css` style bookkeeping (see client/index.tsx).
  loader: { '.css': 'text' },
  define: {
    'process.env.NODE_ENV': '"production"',
    global: 'globalThis',
  },
  banner: { js: banner },
  footer: { js: footer },
  sourcemap: 'external',
  sourcesContent: true,
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'info',
}

if (watch) {
  const ctx = await context(options)
  await ctx.watch()
  console.log('[build-client] watching client/ (DSH HMR polls dist/client.js every ~500ms)')
} else {
  await build(options)
}

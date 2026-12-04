/**
 * Minimal host declarations for the client half.
 *
 * The browser bundle is built by `scripts/dev/build-client.mjs` and loaded by
 * DSH's module table. It deliberately depends on no `@deepseek-ai/*` package at
 * build time: the platform supplies `react` and `react/jsx-runtime`, and every
 * host service is reached through the Cordis context as `any`. These
 * declarations only cover what the browser itself must know.
 */

/** esbuild `text` loader: `import css from './x.css'` yields the raw text. */
declare module '*.css' {
  const cssText: string
  export default cssText
}

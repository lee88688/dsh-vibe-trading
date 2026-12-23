/**
 * Minimal host declarations for the client half.
 *
 * The browser bundle is built by `scripts/dev/build-client.mjs` and loaded by
 * DSH's module table. The platform supplies `react` / `react/jsx-runtime` and
 * the official UI primitives module (declared in `dsh.client.external`); no
 * `@deepseek-ai/*` package is installed into this checkout. Every host service
 * is reached through the Cordis context as `any`. These declarations only cover
 * the external client modules and what the browser itself must know.
 */

/** esbuild `text` loader: `import css from './x.css'` yields the raw text. */
declare module '*.css' {
  const cssText: string
  export default cssText
}

/** The shared host Switch primitive used by the built-in agent-team switch. */
declare module '@deepseek-ai/dsh-client-ui-primitives/client' {
  import type { ReactElement } from 'react'

  export function Switch(props: {
    checked: boolean
    onChange: (next: boolean) => void
    label: string
    disabled?: boolean
    title?: string
    className?: string
    autoFocus?: boolean
    describedBy?: string
  }): ReactElement
}

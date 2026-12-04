/**
 * Styles for the backtest tab and the turnTail links.
 *
 * Injected as one `<style data-plugin-css>` node (same ownership pattern as the
 * status/settings styles), using DSK alias tokens so light/dark themes follow the
 * host without extra JS. The chart canvas paints from tokens read at build time;
 * the panel re-creates it when the theme attribute changes.
 */
import { PLUGIN_ID } from '../constants'

const CSS = `
.dvt-bt-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 12px;
  height: 100%;
  overflow: auto;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-size: 12px;
}
.dvt-bt-header { display: flex; flex-direction: column; gap: 2px; }
.dvt-bt-header__title { font-size: 14px; font-weight: 600; }
.dvt-bt-header__meta { color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dvt-bt-badges { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
.dvt-bt-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 18px;
}
.dvt-bt-badge--ok { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, transparent); }
.dvt-bt-badge--partial, .dvt-bt-badge--warn { color: var(--dsw-alias-state-warning-primary, #b45309); border-color: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #b45309) 45%, transparent); }
.dvt-bt-badge--error { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent); }
.dvt-bt-badge--called { color: var(--dsw-alias-label-secondary); }
.dvt-bt-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(88px, 1fr)); gap: 6px; }
.dvt-bt-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dvt-bt-metric__label { color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dvt-bt-metric__value { font-weight: 600; font-variant-numeric: tabular-nums; }
.dvt-bt-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.dvt-bt-control { display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); }
.dvt-bt-control select {
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
}
.dvt-bt-control--wide { flex: 1 1 100%; align-items: flex-start; }
.dvt-bt-toggles { display: flex; flex-wrap: wrap; gap: 4px 12px; }
.dvt-bt-toggle { display: inline-flex; align-items: center; gap: 4px; color: var(--dsw-alias-label-primary); }
.dvt-bt-toggle input { margin: 0; }
.dvt-bt-tag {
  padding: 0 4px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
}
.dvt-bt-chart {
  width: 100%;
  min-height: 720px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  overflow: hidden;
}
.dvt-bt-note, .dvt-bt-warn, .dvt-bt-error {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
}
.dvt-bt-error {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
}
.dvt-bt-warn { color: var(--dsw-alias-state-warning-primary, #b45309); }
.dvt-bt-warnings { margin: 6px 0 0; padding-left: 18px; color: var(--dsw-alias-label-secondary); }
.dvt-bt-details { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 6px; }
.dvt-bt-details > summary { cursor: pointer; color: var(--dsw-alias-label-secondary); }
.dvt-bt-tablewrap { overflow: auto; max-height: 280px; margin-top: 6px; }
.dvt-bt-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.dvt-bt-table th, .dvt-bt-table td {
  padding: 4px 6px;
  text-align: left;
  white-space: nowrap;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dvt-bt-table th { position: sticky; top: 0; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); font-weight: 500; }
.dvt-bt-num { text-align: right; }
.dvt-bt-up { color: var(--dsw-alias-state-success-primary); }
.dvt-bt-down { color: var(--dsw-alias-state-error-primary); }
.dvt-bt-tabtitle { font-size: 12px; }

.dvt-bt-tail { display: flex; flex-direction: column; gap: 6px; margin: 6px 0 2px; }
.dvt-bt-tail__title { color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dvt-bt-tail__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
}
.dvt-bt-tail__name { font-weight: 500; }
.dvt-bt-tail__metrics { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dvt-bt-tail__failure { color: var(--dsw-alias-state-error-primary); font-size: 11px; }
.dvt-bt-link {
  margin-left: auto;
  height: 24px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dvt-bt-link:hover { background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.12)); }
`

/** Inject (or refresh) the chart stylesheet exactly once per document. */
export function ensureBacktestStyles(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): void {
  if (doc === undefined) return
  const id = 'dsh-vibe-trading/backtest.css'
  let style = doc.querySelector<HTMLStyleElement>(`style[data-plugin-css="${id}"]`)
  if (style === null) {
    style = doc.createElement('style')
    style.dataset.pluginCss = id
    style.dataset.plugin = PLUGIN_ID
    doc.head.appendChild(style)
  }
  if (style.textContent !== CSS) style.textContent = CSS
}

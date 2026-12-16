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
.dvt-bt-badge--partial, .dvt-bt-badge--warn { color: var(--dsw-alias-state-warn-primary, #b45309); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b45309) 45%, transparent); }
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
  flex: 0 0 auto;
  min-height: 688px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  overflow: hidden;
}
.dvt-bt-chart-error {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
  border-radius: 8px;
  color: var(--dsw-alias-state-error-primary);
}
.dvt-bt-chart-error__text { flex: 1; min-width: 0; }
.dvt-bt-note, .dvt-bt-warn, .dvt-bt-error {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
}
.dvt-bt-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
}
.dvt-bt-error__text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.dvt-bt-error .dvt-bt-reset, .dvt-bt-chart-error .dvt-bt-reset { margin-left: 0; }
.dvt-bt-warn { color: var(--dsw-alias-state-warn-primary, #b45309); }
.dvt-bt-warnings { margin: 6px 0 0; padding-left: 18px; color: var(--dsw-alias-label-secondary); }
.dvt-bt-details { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 6px; }
.dvt-bt-details > summary { cursor: pointer; color: var(--dsw-alias-label-secondary); }
.dvt-bt-reset {
  margin-left: 8px;
  padding: 0 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11px;
  line-height: 18px;
  cursor: pointer;
}
.dvt-bt-reset:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1, #fafafa); }
.dvt-bt-dd-toolbar { display: flex; justify-content: flex-end; margin-top: 4px; }
.dvt-bt-dd-toolbar .dvt-bt-reset { margin-left: 0; }
.dvt-bt-ddrow { cursor: pointer; }
.dvt-bt-ddrow:hover { background: var(--dsw-alias-bg-layer-1, #fafafa); }
.dvt-bt-ddrow:focus-visible { outline: 2px solid var(--dsw-alias-link, #3b82f6); outline-offset: -2px; }
.dvt-bt-ddrow.is-active { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); }
.dvt-bt-evidence {
  max-width: 360px;
  color: var(--dsw-alias-label-secondary);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 10px;
  white-space: normal !important;
}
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

/* Turn-tail artifact card: mirrors the host's native "edited files" card
   (16px radius, tinted 8px/10px header, 20px glyph, 13px/500 title, 11px rows). */
.dvt-bt-card {
  margin: 4px 0 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 16px;
  background: var(--dsw-alias-bg-base);
  overflow: hidden;
  container-type: inline-size;
}
.dvt-bt-card__header {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-width: 0;
  padding: 8px 10px;
  border: 0;
  background: var(--dsw-alias-card-fill, #fafafa);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dvt-bt-card__header:hover { background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08)); }
.dvt-bt-card__icon {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.dvt-bt-card__headings {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.dvt-bt-card__title {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
}
.dvt-bt-card__label { flex: none; }
.dvt-bt-card__sep { flex: none; color: var(--dsw-alias-label-secondary); font-weight: 400; }
.dvt-bt-card__name {
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-primary);
  font-weight: 400;
  text-overflow: ellipsis;
}
.dvt-bt-card__state { flex: none; color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 400; }
.dvt-bt-card__metrics {
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dvt-bt-card__row .dvt-bt-card__metrics { flex: 1; margin-left: 0; }
.dvt-bt-card__action {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 2px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  white-space: nowrap;
}
.dvt-bt-card__header .dvt-bt-card__action,
.dvt-bt-card__header .dvt-bt-card__chevron { margin-left: auto; }
.dvt-bt-card__header:hover .dvt-bt-card__action,
.dvt-bt-card__row:hover .dvt-bt-card__action { color: var(--dsw-alias-label-primary); }
.dvt-bt-card__chevron {
  display: inline-flex;
  flex: none;
  color: var(--dsw-alias-label-secondary);
  transition: transform 0.15s ease;
}
.dvt-bt-card[data-open='false'] .dvt-bt-card__chevron { transform: rotate(-90deg); }
.dvt-bt-card__rows { display: flex; flex-direction: column; }
.dvt-bt-card__row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-width: 0;
  padding: 7px 14px;
  border: 0;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dvt-bt-card__row:hover { background: var(--dsw-alias-card-fill, #fafafa); }
.dvt-bt-card__dot { flex: none; width: 6px; height: 6px; border-radius: 999px; background: var(--dsw-alias-label-secondary); }
.dvt-bt-card__dot--ok { background: var(--dsw-alias-state-success-primary); }
.dvt-bt-card__dot--error { background: var(--dsw-alias-state-error-primary); }
.dvt-bt-card__rowname {
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dvt-bt-card__row .dvt-bt-card__action { margin-left: auto; }
.dvt-bt-card__status {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.12));
  font-size: 10px;
  line-height: 16px;
}
.dvt-bt-card__status--error { color: var(--dsw-alias-state-error-primary); }
.dvt-bt-card__status--called { color: var(--dsw-alias-label-secondary); }
.dvt-bt-card__more {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 7px 14px;
  border: 0;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11px;
  text-align: left;
  cursor: pointer;
}
.dvt-bt-card__more:hover { background: var(--dsw-alias-card-fill, #fafafa); }
.dvt-bt-card__more[aria-expanded='true'] .dvt-bt-card__chevron { transform: rotate(180deg); }
.dvt-bt-card__failure { padding: 6px 14px 8px; color: var(--dsw-alias-state-error-primary); font-size: 11px; }
@container (max-width: 320px) {
  .dvt-bt-card__action { display: none; }
}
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

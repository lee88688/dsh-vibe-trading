/**
 * Same-turn advisory used after a successful `backtest` call.
 *
 * Writing `chart_spec.json` is easy to forget while focusing on strategy
 * correctness. When the strategy clearly uses indicators and the sidecar is
 * missing or unusable, append one short line to the tool result so the model can
 * fix it before finishing — without a separate turn or a hidden state machine.
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'

import { analyzeStrategySource } from './spec.js'
import { CHART_SPEC_FILE, readChartSpec } from './declaration.js'

const MAX_HINT_CHARS = 320

function clip(value: string): string {
  return value.length <= MAX_HINT_CHARS ? value : `${value.slice(0, MAX_HINT_CHARS - 1)}…`
}

/**
 * Build the chart advisory for one backtest run.
 * @param runDir - run directory from the backtest tool arguments, when present.
 * @returns a model-visible one-liner, or `null` when no advisory is needed.
 */
export async function chartSpecHint(runDir: unknown): Promise<string | null> {
  if (typeof runDir !== 'string' || runDir.trim() === '') return null
  const dir = path.resolve(runDir)
  let sidecar
  try {
    sidecar = await readChartSpec(dir)
  } catch {
    return null
  }
  if (sidecar.present) {
    if (sidecar.error !== null) {
      return clip(
        `[chart] ${CHART_SPEC_FILE} 无法使用（${sidecar.error}）。请用 vt_call("write_file") 修复，或在结束时删除该文件。`,
      )
    }
    if (sidecar.warnings.length > 0) {
      return clip(
        `[chart] ${CHART_SPEC_FILE} 有警告：${sidecar.warnings[0]}。请用 vt_call("write_file") 修正声明。`,
      )
    }
    return null
  }

  let strategy: string
  try {
    strategy = await fsp.readFile(path.join(dir, 'code/signal_engine.py'), 'utf8')
  } catch {
    return null
  }
  const analyzed = analyzeStrategySource(strategy, { strategyFile: 'code/signal_engine.py' })
  if (analyzed.spec.mode === 'default' || analyzed.spec.indicators.length === 0) return null
  const shown = typeof runDir === 'string' && runDir.trim() !== '' ? runDir.trim() : dir
  return clip(
    `[chart] 该策略含指标，但 ${shown} 下没有 ${CHART_SPEC_FILE}；Web 图表将回退到源码推断。`
      + ' 请先 vt_load_skill("vibe-trading-chart")，再用 vt_call("write_file") 写声明（不需要重跑回测）。',
  )
}

/**
 * Append the chart advisory to a successful `backtest` tool result.
 *
 * Shared by the direct `backtest` core tool and the `vt_call("backtest", ...)`
 * gateway path so a backtest invoked either way gets the same one-line hint
 * before the call-id footer.
 */
export async function appendChartSpecHint(
  toolName: string,
  callArgs: any,
  result: any,
  text: string,
): Promise<string> {
  if (toolName !== 'backtest' || result?.isError === true) return text
  const hint = await chartSpecHint(callArgs?.run_dir).catch(() => null)
  return hint === null ? text : `${text}\n\n${hint}`
}

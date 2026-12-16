/**
 * Chart-indicator inference from a strategy's `code/signal_engine.py`.
 *
 * Vibe-Trading never persists indicator series: the engine only receives the
 * strategy's target weights, and indicators stay local to the generated code.
 * This analyzer recovers the *declared* intent from source text:
 *
 * - standard pandas idioms (`rolling(N).mean()`, `x / x.shift(N)`, `pct_change`,
 *   `ewm(span=N)`) with numeric/constant windows, computed by the chart from the
 *   same saved OHLCV — exact for recognized expressions;
 * - named indicators (`rsi`, `macd`, `kdj`, `boll`, `atr`) that only appear as
 *   identifiers, with library-default parameters (labeled as inferred);
 * - an optional literal `CHART_INDICATORS = [...]` declaration, when present.
 *
 * Heuristics never affect execution: this module only reads text.
 */
import { indicatorId, normalizeDeclaredIndicators } from './declaration.js'
import type { ChartIndicator, ChartSpec } from './types.js'

interface Found {
  indicator: ChartIndicator
  line: number
  text: string
  rank: number
}

const MAX_INDICATORS = 8
const CONSTANT = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?)\s*(?:#.*)?$/
const SELF_CONSTANT = /^\s*self\.([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?)\s*(?:#.*)?$/
const DICT_ENTRY = /["']([A-Za-z_][A-Za-z0-9_]*)["']\s*:\s*(-?\d+(?:\.\d+)?)/g
const ROLLING = /\.rolling\(([\s\S]*?)\)\s*\.\s*(mean|std|max|min)\s*\(/g
const SHIFT = /\.shift\(\s*([^)]+)\)/g
const PCT_CHANGE = /\.pct_change\(\s*([^)]*)\)/g
const EWM = /\.ewm\(\s*span\s*=\s*([^,)]+)/g
const ARG_KEYWORD = /^(?:window|min_periods|period|periods|lookback|span)\s*=\s*/i
const NUMERIC_WRAPPER = /^(?:int|float|round)\(\s*([\s\S]*)\)$/
const DICT_LOOKUP = /^(?:self\.)?[A-Za-z_][A-Za-z0-9_]*\s*\[\s*["']([^"']+)["']\s*\]$/
const GETTER_LOOKUP = /^(?:self\.)?[A-Za-z_][A-Za-z0-9_]*\.get\(\s*["']([^"']+)["']\s*[,)]/

const NAMED: Array<{
  pattern: RegExp
  build: () => Omit<ChartIndicator, 'id' | 'source' | 'evidence'>
  rank: number
}> = [
  {
    pattern: /\brsi\b/i,
    build: () => ({ kind: 'rsi', label: 'RSI14', window: 14, pane: 'separate' }),
    rank: 20,
  },
  {
    pattern: /\bmacd\b/i,
    build: () => ({
      kind: 'macd',
      label: 'MACD(12,26,9)',
      params: { fast: 12, slow: 26, signal: 9 },
      pane: 'separate',
    }),
    rank: 20,
  },
  {
    pattern: /\bkdj\b/i,
    build: () => ({ kind: 'kdj', label: 'KDJ(9,3,3)', window: 9, params: { n: 9, k: 3, d: 3 }, pane: 'separate' }),
    rank: 20,
  },
  {
    pattern: /\bboll(?:inger)?\b/i,
    build: () => ({ kind: 'boll', label: 'BOLL(20,2)', window: 20, params: { width: 2 }, pane: 'overlay' }),
    rank: 20,
  },
  {
    pattern: /\batr\b/i,
    build: () => ({ kind: 'atr', label: 'ATR14', window: 14, pane: 'separate' }),
    rank: 20,
  },
]

/** Resolve a rolling/ewm argument (number literal, `int(P["w"])`, `self.NAME`, or `NAME`). */
function resolveNumber(token: string | undefined, constants: Map<string, number>): number | null {
  if (token === undefined) return null
  let trimmed = token.trim().replace(ARG_KEYWORD, '')
  for (let depth = 0; depth < 3; depth += 1) {
    const wrapped = NUMERIC_WRAPPER.exec(trimmed)
    if (wrapped === null) break
    trimmed = wrapped[1]!.trim()
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const value = Number(trimmed)
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : null
  }
  const lookup = DICT_LOOKUP.exec(trimmed) ?? GETTER_LOOKUP.exec(trimmed)
  if (lookup !== null) {
    const value = constants.get(lookup[1]!)
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : null
  }
  const name = /^(?:self\.)?([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed)
  if (name === null) return null
  const value = constants.get(name[1]!)
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : null
}

/** Drop a trailing `# comment` that is not inside a string literal. */
function stripComment(line: string): string {
  let quote: string | null = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!
    if (quote !== null) {
      if (char === '\\') index += 1
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#') return line.slice(0, index)
  }
  return line
}

/**
 * Collect numeric names from literals, `self.x = N`, dict entries, function
 * defaults, and local aliases (`w = int(P["ma_window"])`), resolving a few
 * passes so a parameter is found regardless of declaration order.
 */
function collectConstants(logical: Array<{ text: string; lineNo: number }>): Map<string, number> {
  const constants = new Map<string, number>()
  const texts = logical.map((entry) => entry.text)
  const DEF = /^\s*(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(([\s\S]*)\)\s*(?:->[^:]+)?:/
  const PARAM_DEFAULT = /([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=,)]+)?=\s*(-?\d+(?:\.\d+)?)/g
  for (const line of texts) {
    if (line.trim() === '') continue
    const match = CONSTANT.exec(line) ?? SELF_CONSTANT.exec(line)
    if (match !== null) {
      const value = Number(match[2])
      if (Number.isFinite(value)) constants.set(match[1]!, value)
    }
    DICT_ENTRY.lastIndex = 0
    for (let entry = DICT_ENTRY.exec(line); entry !== null; entry = DICT_ENTRY.exec(line)) {
      const value = Number(entry[2])
      if (Number.isFinite(value) && !constants.has(entry[1]!)) constants.set(entry[1]!, value)
    }
    const definition = DEF.exec(line)
    if (definition !== null) {
      PARAM_DEFAULT.lastIndex = 0
      for (let param = PARAM_DEFAULT.exec(definition[1]!); param !== null; param = PARAM_DEFAULT.exec(definition[1]!)) {
        const value = Number(param[2])
        if (Number.isFinite(value) && value > 0 && !constants.has(param[1]!)) constants.set(param[1]!, value)
      }
    }
  }
  const ALIAS = /^\s*(?:self\.)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false
    for (const line of texts) {
      if (line.trim() === '') continue
      const match = ALIAS.exec(line)
      if (match === null || constants.has(match[1]!)) continue
      const value = resolveNumber(match[2], constants)
      if (value !== null && value > 0) {
        constants.set(match[1]!, value)
        changed = true
      }
    }
    if (!changed) break
  }
  return constants
}

/** Indicator id from kind/window/params; stable across reloads and shared with declarations. */
function idOf(kind: ChartIndicator['kind'], window: number | undefined, params?: Record<string, number>): string {
  return indicatorId(kind, window, params)
}

/**
 * Collapse physical lines into logical statements so a call split over several
 * lines (`close.rolling(\n self.window\n).mean()`) is analyzed as one expression.
 * Comments are dropped before depth counting so a `# (` cannot unbalance it.
 */
function collectLogicalLines(lines: string[]): Array<{ text: string; lineNo: number }> {
  const out: Array<{ text: string; lineNo: number }> = []
  let buffer = ''
  let startLine = 0
  let depth = 0
  for (let index = 0; index < lines.length; index += 1) {
    const stripped = stripComment(lines[index]!).trim()
    if (buffer === '' && stripped === '') continue
    if (buffer === '') {
      buffer = stripped
      startLine = index + 1
    } else {
      buffer += ` ${stripped}`
    }
    for (const char of stripped) {
      if (char === '(' || char === '[' || char === '{') depth += 1
      else if (char === ')' || char === ']' || char === '}') depth -= 1
    }
    if (depth <= 0) {
      out.push({ text: buffer, lineNo: startLine })
      buffer = ''
      depth = 0
    }
  }
  if (buffer !== '') out.push({ text: buffer, lineNo: startLine })
  return out
}

/**
 * Extract the `[...]` literal assigned to `CHART_INDICATORS`, matching brackets
 * while skipping strings and `#` comments. Handles the one-line form
 * (`CHART_INDICATORS = [{"kind": "ma", "window": 20}]`) as well as the
 * multi-line form the regex used to require.
 */
function findDeclaredList(source: string): string | null {
  const candidate = /CHART_INDICATORS\s*=\s*\[/g
  let match: RegExpExecArray | null
  let start = -1
  while ((match = candidate.exec(source)) !== null) {
    // Ignore a commented-out assignment (`# CHART_INDICATORS = [...]`).
    const lineStart = source.lastIndexOf('\n', match.index) + 1
    if (source.slice(lineStart, match.index).includes('#')) continue
    start = match.index + match[0].length - 1
    break
  }
  if (start < 0) return null
  let depth = 0
  let quote: string | null = null
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]!
    if (quote !== null) {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '#') {
      const newline = source.indexOf('\n', index)
      if (newline < 0) return null
      index = newline
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '[' || char === '{' || char === '(') depth += 1
    else if (char === ']' || char === '}' || char === ')') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  return null
}

/** Parse the literal `CHART_INDICATORS = [...]` declaration, keeping its warnings. */
function parseDeclared(source: string): { indicators: ChartIndicator[]; warnings: string[] } | null {
  const body = findDeclaredList(source)
  if (body === null) return null
  const converted = body
    .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, inner: string) => JSON.stringify(inner.replace(/\\'/g, "'")))
    .replace(/\bTrue\b/g, 'true')
    .replace(/\bFalse\b/g, 'false')
    .replace(/\bNone\b/g, 'null')
    .replace(/,\s*([\]}])/g, '$1')
  let parsed: unknown
  try {
    parsed = JSON.parse(converted)
  } catch {
    return { indicators: [], warnings: ['CHART_INDICATORS 不是合法字面量，已回退到源码推断'] }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null
  const normalized = normalizeDeclaredIndicators(parsed)
  return {
    indicators: normalized.indicators,
    warnings: normalized.warnings.map((warning) => `CHART_INDICATORS ${warning}`),
  }
}

/**
 * Analyze a strategy source file.
 *
 * @param source - `code/signal_engine.py` text.
 * @param options - `defaults` shows MA5/MA20 when nothing is recognized (the
 *   chart always needs something to draw when the user toggles overlays).
 * @returns the spec and a short machine-readable note for diagnostics.
 */
export function analyzeStrategySource(
  source: string,
  options: { strategyFile?: string | null; defaults?: boolean } = {},
): { spec: ChartSpec; note: string; warnings: string[] } {
  const physical = source.split(/\r?\n/)
  const logical = collectLogicalLines(physical)
  const constants = collectConstants(logical)
  const textByLine = new Map(logical.map((entry) => [entry.lineNo, entry.text]))

  const found: Found[] = []
  const push = (indicator: ChartIndicator, line: number, rank: number): void => {
    if (found.some((entry) => entry.indicator.id === indicator.id)) return
    const text = textByLine.get(line) ?? ''
    found.push({ indicator, line, text: text.slice(0, 200), rank })
  }

  for (const { text: line, lineNo } of logical) {
    if (line.trim() === '') continue

    ROLLING.lastIndex = 0
    for (let match = ROLLING.exec(line); match !== null; match = ROLLING.exec(line)) {
      const args = match[1]!.trim()
      const firstArg = args.split(',')[0]
      const window = resolveNumber(firstArg, constants)
      if (window === null) continue
      const method = match[2]
      if (method === 'mean') {
        push(
          { id: idOf('ma', window), kind: 'ma', label: `MA${window}`, window, pane: 'overlay', source: 'inferred' },
          lineNo,
          30,
        )
      } else if (method === 'std') {
        push(
          {
            id: idOf('volatility', window),
            kind: 'volatility',
            label: `波动率${window}`,
            window,
            pane: 'separate',
            source: 'inferred',
          },
          lineNo,
          25,
        )
      }
    }

    // A shifted price inside a division/return expression is a momentum/return
    // indicator (`close / close.shift(N)`, `own / own.shift(LOOKBACK) - 1`).
    SHIFT.lastIndex = 0
    const shifted: number[] = []
    for (let match = SHIFT.exec(line); match !== null; match = SHIFT.exec(line)) {
      const window = resolveNumber(match[1], constants)
      if (window !== null) shifted.push(window)
    }
    if (shifted.length > 0 && (line.includes('/') || line.includes('pct'))) {
      for (const window of shifted) {
        if (window < 2) continue
        push(
          {
            id: idOf('momentum', window),
            kind: 'momentum',
            label: `动量${window}`,
            window,
            pane: 'separate',
            source: 'inferred',
          },
          lineNo,
          40,
        )
      }
    }

    PCT_CHANGE.lastIndex = 0
    for (let match = PCT_CHANGE.exec(line); match !== null; match = PCT_CHANGE.exec(line)) {
      const window = resolveNumber(match[1], constants) ?? 1
      if (window < 2) continue
      push(
        {
          id: idOf('momentum', window),
          kind: 'momentum',
          label: `动量${window}`,
          window,
          pane: 'separate',
          source: 'inferred',
        },
        lineNo,
        40,
      )
    }

    EWM.lastIndex = 0
    for (let match = EWM.exec(line); match !== null; match = EWM.exec(line)) {
      const window = resolveNumber(match[1], constants)
      if (window === null) continue
      push(
        { id: idOf('ema', window), kind: 'ema', label: `EMA${window}`, window, pane: 'overlay', source: 'inferred' },
        lineNo,
        35,
      )
    }
  }

  for (const named of NAMED) {
    const hit = logical.find((entry) => named.pattern.test(entry.text))
    if (hit === undefined) continue
    const base = named.build()
    const window = base.window
    push(
      {
        ...base,
        id: idOf(base.kind, window, base.params),
        source: 'inferred',
        approx: true,
      },
      hit.lineNo,
      named.rank,
    )
  }

  const declared = parseDeclared(source)
  let indicators: ChartIndicator[]
  let mode: ChartSpec['mode']
  const warnings: string[] = []
  if (declared !== null && declared.indicators.length > 0) {
    indicators = declared.indicators
    mode = 'declared'
    warnings.push(...declared.warnings)
  } else {
    if (declared !== null) warnings.push(...declared.warnings)
    const ranked = found.sort((left, right) => right.rank - left.rank || left.line - right.line)
    if (ranked.length > MAX_INDICATORS) {
      // A declared list has its own cap warning from `normalizeDeclaredIndicators`;
      // reaching this branch means the source inference list is the one used.
      warnings.push(`从策略源码识别的指标超过 ${MAX_INDICATORS} 条，已忽略 ${ranked.length - MAX_INDICATORS} 条`)
    }
    indicators = ranked.slice(0, MAX_INDICATORS).map((entry) => ({
      ...entry.indicator,
      evidence: { line: entry.line, text: entry.text.slice(0, 200) },
    }))
    mode = indicators.length > 0 ? 'inferred' : 'default'
  }

  if (indicators.length === 0 && options.defaults !== false) {
    indicators = [
      { id: 'ma:5', kind: 'ma', label: 'MA5', window: 5, pane: 'overlay', source: 'default' },
      { id: 'ma:20', kind: 'ma', label: 'MA20', window: 20, pane: 'overlay', source: 'default' },
    ]
    mode = 'default'
  }

  const note =
    mode === 'declared'
      ? '策略文件声明了 CHART_INDICATORS'
      : mode === 'inferred'
        ? '从策略源码识别的指标（与策略同数据、同公式；未识别的自定义公式不在内）'
        : '未从策略源码识别到指标，显示默认 MA5/MA20 参考线'

  return {
    spec: {
      mode,
      indicators,
      strategyFile: options.strategyFile ?? null,
      ...(mode === 'declared' ? { declaredIn: 'signal_engine.py' as const } : {}),
    },
    note,
    warnings,
  }
}

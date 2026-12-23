/**
 * Client-half contract tests for the composer status chip.
 *
 * `dist/client.js` is the built browser bundle: it calls
 * `window.__ModuleLoader__.load` at top level and renders React elements. These
 * tests execute the real artifact in a vm context with a minimal
 * loader/document/React stand-in, so the half the host actually loads (style
 * injection, slot registration, chip markup) is covered without a browser or a
 * React dependency. Run `pnpm build:client` first (the `prepare` script does).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const clientSource = new URL('../dist/client.js', import.meta.url)
const source = await readFile(clientSource, 'utf8').catch(() => {
  throw new Error('dist/client.js is missing — run `pnpm build:client` first')
})

const PLUGIN_ID = '@monsterlee/dsh-vibe-trading'
const CHIP_SLOT = 'conversation.input.left'
const GATE_SLOT = 'conversation.chat.turnTail'
const CONFIG_SLOT = 'plugins.bundle.config'
const CONFIG_ROW_SLOT = 'plugins.row.config'
const TAB_SLOT = 'sidebar.right.pane.tab'
const TAB_TITLE_SLOT = 'sidebar.right.pane.tab.title'
const MODE_OPTIONS_SLOT = 'conversation.input.model.options'
const MODE_PANE_SLOT = 'conversation.input.model.pane'
const STYLE_ID = 'dsh-vibe-trading/status.css'
const SETTINGS_STYLE_ID = 'dsh-vibe-trading/settings.css'
const BACKTEST_STYLE_ID = 'dsh-vibe-trading/backtest.css'
const CONFIG_ENTRY_ID = 'dsh-vibe-trading'
const TAB_ID = '@monsterlee/dsh-vibe-trading/backtest'
const TAB_KIND = 'vibe-trading-backtest'
const RESOURCE = 'dsh-resource://vibe-trading-backtest/run/'
/** DSH 0.3.0 keys the row-page config seat by `<bundle name>#<row id>`. */
const CONFIG_ROW_KEY = `${PLUGIN_ID}#${CONFIG_ENTRY_ID}`

/** The smallest DOM the plugin needs: <style> hosts and their idempotency lookup. */
function fakeDocument() {
  const styles = []
  return {
    styles,
    head: {
      appendChild(node) {
        styles.push(node)
      },
    },
    createElement(tagName) {
      return { tagName, dataset: {}, textContent: '' }
    },
    querySelector(selector) {
      const match = /^style\[data-plugin-css="(.+)"\]$/.exec(selector)
      if (match === null) return null
      return styles.find((style) => style.dataset.pluginCss === match[1]) ?? null
    },
  }
}

/** Style sheet by id (the plugin injects one for the chip and one for the page). */
function styleById(document, id) {
  return document.styles.find((style) => style.dataset.pluginCss === id)
}

/** Minimal `configForms` service plus the write log a test inspects. */
function fakeConfigForms({ status = 'ready', writable = true, value = {} } = {}) {
  const calls = []
  const snapshot = { status, writable, value, revision: 3, base: {}, user: {} }
  const form = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: (ops) => {
      calls.push(ops)
      return Promise.resolve(true)
    },
  }
  return {
    calls,
    form,
    service: {
      served: true,
      /** Set by `whileServed`: the callback the host re-invokes on re-serve. */
      register: undefined,
      /** Set by `whileServed`; calling it models the document going away. */
      cleanup: undefined,
      get(entryId) {
        assert.equal(entryId, CONFIG_ENTRY_ID)
        return form
      },
      whileServed(namespaces, register) {
        assert.deepEqual([...namespaces], [CONFIG_ENTRY_ID])
        this.register = register
        this.cleanup = register(new Set([CONFIG_ENTRY_ID]))
        return this.cleanup
      },
    },
  }
}

/** Execute client.js the way the host bundle loader does, but inside this process. */
function loadClient({
  withDocument = true,
  configForms = undefined,
  document: providedDocument = undefined,
  fetch: providedFetch = undefined,
  statefulHooks = false,
} = {}) {
  const document = providedDocument ?? (withDocument ? fakeDocument() : undefined)
  let registration
  const context = vm.createContext({
    console,
    // lightweight-charts probes the browser at module init; the chart itself is
    // never constructed here (effects stay unrun), so a minimal stand-in is enough.
    navigator: { userAgent: 'node-test' },
    ...(withDocument ? { document } : {}),
    ...(providedFetch ? { fetch: providedFetch } : {}),
    window: {
      __ModuleLoader__: {
        load(definition) {
          registration = definition
        },
      },
    },
  })
  const execute = () => {
    vm.runInContext(source, context, { filename: 'client.js' })
    assert.equal(registration.id, PLUGIN_ID)
    return registration
  }
  execute()

  const hooks = { values: [], cursor: 0 }
  const react = {
    createElement: (type, props, ...children) => {
      // Render function components the way React does so the gate panel's
      // <details> groups are visible to the assertions below.
      if (typeof type === 'function') return type({ ...(props ?? {}), children: children.flat() })
      return { type, props: props ?? {}, children: children.flat() }
    },
    // By default state stays at its initial value, so each call renders one
    // snapshot. The pending-state test opts in to persistent slots and resets
    // the cursor before re-rendering the pane after a setter ran.
    useState: (initial) => {
      if (!statefulHooks) return [typeof initial === 'function' ? initial() : initial, () => {}]
      const index = hooks.cursor++
      if (!(index in hooks.values)) hooks.values[index] = typeof initial === 'function' ? initial() : initial
      return [
        hooks.values[index],
        (next) => {
          hooks.values[index] = typeof next === 'function' ? next(hooks.values[index]) : next
        },
      ]
    },
    useEffect: () => {},
  }
  const jsxRuntime = {
    jsx: (type, props) => react.createElement(type, props),
    jsxs: (type, props) => react.createElement(type, props),
    Fragment: Symbol.for('react.fragment'),
  }
  const primitives = {
    // Mirrors the public Switch contract: a controlled button with role=switch.
    Switch: ({ checked, onChange, label, disabled, title, className, describedBy }) =>
      react.createElement(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked,
          'aria-label': label,
          'aria-describedby': describedBy,
          title,
          disabled,
          className,
          'data-official-switch': 'true',
          onClick: () => onChange(!checked),
        },
        react.createElement('span', { className: 'switch-thumb' }),
      ),
  }
  const modules = new Map([
    ['react', react],
    ['react/jsx-runtime', jsxRuntime],
    ['@deepseek-ai/dsh-client-ui-primitives/client', primitives],
  ])
  const instantiate = (definition) =>
    definition.factory((specifier) => {
      const found = modules.get(specifier)
      assert.ok(found, `unexpected require("${specifier}") in the built client bundle`)
      return found
    })
  const plugin = instantiate(registration)

  const registered = new Map()
  /** Real host registrations are keyed by slot + key (or id); catch duplicates. */
  const keyed = new Map()
  const entries = []
  const tabs = []
  const opened = []
  const slots = {
    inject(name, factory) {
      // The host invokes the factory once the slot is declared and keeps its
      // return value as the per-registration disposer (renderer `inject`).
      const disposeRegistered = factory()
      return () => {
        if (typeof disposeRegistered === 'function') disposeRegistered()
      }
    },
    register(meta, component) {
      const slotKey = `${meta.name}\u0000${meta.key ?? meta.id ?? ''}`
      if (keyed.has(slotKey)) {
        throw new Error(`duplicate slot registration: ${meta.name} (${meta.key ?? meta.id ?? 'no key'})`)
      }
      const entry = { meta, component }
      keyed.set(slotKey, entry)
      entries.push(entry)
      // Slot names repeat (gate footer + backtest links share turnTail); keep the
      // first under the plain name and every duplicate under `name::identity`.
      const identity = meta.id ?? meta.key
      const key = registered.has(meta.name) ? `${meta.name}::${identity}` : meta.name
      registered.set(key, entry)
      return () => {
        keyed.delete(slotKey)
        const index = entries.indexOf(entry)
        if (index !== -1) entries.splice(index, 1)
        if (registered.get(key) === entry) registered.delete(key)
      }
    },
  }
  const applyContext = (extra = {}) => {
    const ctx = {
      slots,
      ...extra,
      effect(fn) {
        const disposed = fn()
        return typeof disposed === 'function' ? disposed : () => {}
      },
      get(name) {
        if (name === 'sidebarRight') {
          return {
            openResource(address, options) {
              opened.push({ address, options })
            },
          }
        }
        return undefined
      },
      inject(services, factory) {
        if (services.includes('configForms') && configForms) {
          return factory({ slots, configForms: configForms.service, effect: ctx.effect, inject: ctx.inject })
        }
        if (services.includes('sidebarRightTabs') && services.includes('sidebarRight')) {
          return factory({
            slots,
            effect: ctx.effect,
            inject: ctx.inject,
            sidebarRightTabs: {
              register(meta) {
                tabs.push(meta)
                return () => {}
              },
            },
            sidebarRight: {
              openResource(address, options) {
                opened.push({ address, options })
              },
            },
          })
        }
        return undefined
      },
    }
    return ctx
  }
  return {
    plugin,
    document,
    registered,
    keyed,
    entries,
    tabs,
    opened,
    slots,
    applyContext,
    configForms,
    context,
    execute,
    instantiate,
    react,
    resetHooks: () => {
      hooks.cursor = 0
    },
  }
}

/** Load and apply the client half, returning everything a test may inspect. */
function mount(options = {}) {
  const harness = loadClient(options)
  harness.plugin.apply(harness.applyContext(options.configForms))
  return harness
}

const projection = (requested) => () => ({ requested, gate: {} })

test('client half registers the composer chip, gate footer and model-menu switch', () => {
  const { plugin, registered, applyContext } = loadClient()
  // Spread first: the module runs in a vm realm, so its arrays are not cross-realm deep-equal.
  assert.deepEqual([...plugin.inject], ['slots'])
  plugin.apply(applyContext())
  assert.deepEqual([...registered.keys()], [
    CHIP_SLOT,
    GATE_SLOT,
    MODE_OPTIONS_SLOT,
    MODE_PANE_SLOT,
    `${GATE_SLOT}::vibe-trading-backtest`,
    TAB_SLOT,
    TAB_TITLE_SLOT,
  ])
  assert.equal(registered.get(CHIP_SLOT).meta.id, 'vibe-trading-status')
  assert.equal(registered.get(GATE_SLOT).meta.id, 'vibe-trading-gate')
  assert.equal(registered.get(MODE_OPTIONS_SLOT).meta.id, 'vibe-trading')
  assert.equal(registered.get(MODE_PANE_SLOT).meta.key, 'vibe-trading')
})

test('chip stylesheet is injected once and refreshed in place on re-apply', () => {
  const sharedDocument = fakeDocument()
  const firstHarness = loadClient({ document: sharedDocument })
  firstHarness.plugin.apply(firstHarness.applyContext())
  const first = styleById(sharedDocument, STYLE_ID)
  // A reload drops the old registration before applying the new module, so
  // re-apply is modelled with a second harness over the same document.
  const secondHarness = loadClient({ document: sharedDocument })
  secondHarness.plugin.apply(secondHarness.applyContext())

  assert.equal(sharedDocument.styles.length, 3, 'chip sheet + settings sheet + chart sheet, each once')
  assert.equal(styleById(sharedDocument, STYLE_ID), first)
  assert.equal(first.tagName, 'style')
  assert.equal(first.dataset.plugin, PLUGIN_ID)
  assert.equal(first.dataset.pluginCss, STYLE_ID)
  assert.ok(styleById(sharedDocument, SETTINGS_STYLE_ID), 'the settings page ships its own sheet')
  assert.ok(styleById(sharedDocument, BACKTEST_STYLE_ID), 'the backtest tab ships its own sheet')
})

test('phone-width rule hides the label and keeps the glyph state visible', () => {
  const css = styleById(mount().document, STYLE_ID).textContent
  assert.match(css, /\.dvt-status\s*\{[^}]*display: inline-flex;/)
  assert.match(css, /\.dvt-status\[data-active='true'\] \.dvt-status__glyph\s*\{[^}]*state-success-primary/)
  assert.match(
    css,
    /@media \(max-width: 560px\) \{\s*\.dvt-status \{\s*padding: 0 6px;\s*\}\s*\.dvt-status__label \{\s*display: none;\s*\}\s*\}/,
  )
})

test('active state lights the glyph and names itself for assistive tech', () => {
  const Chip = mount().registered.get(CHIP_SLOT).component
  const tree = Chip({ useProjection: projection('on') })

  assert.equal(tree.type, 'div')
  assert.equal(tree.props.className, 'dvt-status')
  assert.equal(tree.props['data-active'], 'true')
  assert.equal(tree.props.role, 'img')
  assert.equal(tree.props['aria-label'], 'Vibe Trading 已启用')
  assert.match(tree.props.title, /已在本会话启用/)

  const [glyph, label] = tree.children
  assert.equal(glyph.props.className, 'dvt-status__glyph')
  assert.equal(glyph.props['aria-hidden'], true)
  assert.equal(label.props.className, 'dvt-status__label')
  assert.deepEqual(label.children, ['Vibe Trading'])
})

test('inactive and missing projections render the muted, label-named state', () => {
  const Chip = mount().registered.get(CHIP_SLOT).component
  for (const useProjection of [projection('off'), projection(null), undefined]) {
    const tree = Chip(useProjection === undefined ? {} : { useProjection })
    assert.equal(tree.props['data-active'], 'false')
    assert.equal(tree.props['aria-label'], 'Vibe Trading 未启用')
    assert.equal(tree.children[1].children.join(''), 'Vibe Trading')
  }
})

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return Array.isArray(node.children) ? node.children.map(textOf).join('') : ''
}

test('gate footer renders three groups for a turn with panel data', () => {
  const Gate = mount().registered.get(GATE_SLOT).component
  const gate = {
    unverified: 2,
    details: [
      { value: '55.55%', context: '模拟组合的收益率为 55.55%', reason: 'numeric_claim_unavailable' },
      { value: '8.88%', context: '最大回撤为 8.88%。', reason: 'numeric_claim_unavailable' },
    ],
    passed: 0,
    suppressed: 0,
  }
  const tree = Gate({
    turn: { turn: 1, start: undefined },
    seq: 5,
    openFile() {},
    useProjection: () => ({ requested: 'on', gate: { '1': gate } }),
  })
  const text = textOf(tree)
  assert.ok(tree, 'panel must render')
  assert.match(text, /本轮有 2 处数字未通过核实/)
  assert.match(text, /未核实 \/ 未汇报（2）/)
  assert.match(text, /55\.55%/)
  assert.match(text, /模拟组合的收益率为 55\.55%/)
  assert.match(text, /无可用证据/)
  assert.match(text, /已汇报且通过（0）/)
  assert.match(text, /自动豁免（0，无需 report）/)
})

function findNode(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return null
}

test('gate footer lays the unverified figures out as a table', () => {
  const Gate = mount().registered.get(GATE_SLOT).component
  const tree = Gate({
    turn: { turn: 4 },
    seq: 7,
    openFile() {},
    useProjection: () => ({
      requested: 'on',
      gate: {
        '4': {
          unverified: 1,
          details: [{ value: '55.55%', context: '收益率为 55.55%', reason: 'numeric_claim_unavailable' }],
        },
      },
    }),
  })
  const scroll = findNode(tree, (node) => node.props?.className === 'dvt-gate__scroll')
  assert.ok(scroll, 'the table sits in a horizontal scroll region')
  assert.equal(scroll.props.role, 'region')
  assert.equal(scroll.props.tabIndex, 0)
  const table = scroll.children[0]
  assert.equal(table.type, 'table')
  assert.equal(table.props.className, 'dvt-gate__table')
  assert.match(textOf(tree), /数字上下文原因/)
  assert.equal(findNode(tree, (node) => node.type === 'th' && node.children[0] === '上下文').children[0], '上下文')
  const reason = findNode(tree, (node) => node.props?.className === 'dvt-gate__reason')
  assert.equal(reason.children[0], '无可用证据')
  assert.equal(reason.props.title, 'numeric_claim_unavailable')
})

test('gate footer maps concrete reason codes to labels and keeps unknown ones verbatim', () => {
  const Gate = mount().registered.get(GATE_SLOT).component
  // The gate reports concrete causes in `reason` (worker/grounding_adapter.py
  // `_issue_detail`); legacy codes stay labelled too.
  const labelled = [
    ['not_in_referenced_call', '引用未包含该数值'],
    ['unknown_call_id', '引用调用不存在'],
    ['ambiguous_field_ref', '字段归属不唯一'],
    ['field_ref_needs_call_id', '需写明调用 ID'],
    ['tail_risk_needs_field_ref', '需写明风险字段'],
    ['no_evidence', '无匹配证据'],
    ['undeclared', '未声明来源'],
    ['symbol_not_surfaced', '未写明标的'],
    ['source_not_surfaced', '未写明数据源'],
    ['currency_not_surfaced', '未写明币种'],
    ['numeric_claim_unavailable', '无可用证据'],
    ['figure_undeclared', '未声明依据'],
    ['derivation_result_mismatch', '推导结果不符'],
    ['identity_mismatch', '身份/口径不符'],
    ['symbol_mismatch', '标的代码不符'],
    ['value_mismatch', '数值不符'],
  ]
  const details = labelled.map(([reason], index) => ({
    value: `v${index}`,
    context: '上下文',
    reason,
  }))
  details.push({ value: 'raw', context: '上下文', reason: 'brand_new_reason' })
  const tree = Gate({
    turn: { turn: 5 },
    seq: 11,
    openFile() {},
    useProjection: () => ({ requested: 'on', gate: { '5': { unverified: details.length, details } } }),
  })
  const cells = []
  const collect = (node) => {
    if (node === null || typeof node !== 'object') return
    if (node.props?.className === 'dvt-gate__reason') {
      cells.push({ label: node.children[0], title: node.props.title })
    }
    for (const child of node.children ?? []) collect(child)
  }
  collect(tree)
  assert.equal(cells.length, details.length)
  for (const [index, [reason, label]] of labelled.entries()) {
    assert.deepEqual(cells[index], { label, title: reason }, `${reason} is labelled`)
  }
  assert.deepEqual(
    cells.at(-1),
    { label: 'brand_new_reason', title: 'brand_new_reason' },
    'unmapped reasons stay verbatim',
  )
})

test('a long unverified value keeps the full text in the cell title', () => {
  const harness = mount()
  const Gate = harness.registered.get(GATE_SLOT).component
  const value = '贵州茅台（600519.SH）腾讯行情，人民币，最近一个交易日'
  const tree = Gate({
    turn: { turn: 6 },
    seq: 9,
    openFile() {},
    useProjection: () => ({
      requested: 'on',
      gate: { '6': { unverified: 1, details: [{ value, context: '上下文', reason: 'unsourced_symbol_figures' }] } },
    }),
  })
  const cell = findNode(tree, (node) => node.props?.className === 'dvt-gate__value')
  assert.ok(cell, 'the value column renders')
  assert.equal(cell.children[0], value)
  assert.equal(cell.props.title, value, 'the full text stays available on hover')
  const css = styleById(harness.document, STYLE_ID).textContent
  assert.match(css, /\.dvt-gate__value \{[^}]*text-overflow: ellipsis/)
})

test('narrow panels keep one row per figure and scroll horizontally', () => {
  const css = styleById(mount().document, STYLE_ID).textContent
  assert.match(css, /table-layout:\s*fixed/)
  assert.match(css, /\.dvt-gate__scroll \{[^}]*overflow-x:\s*auto/)
  assert.match(css, /@container\s*\(max-width:\s*520px\)/)
  assert.match(css, /@media\s*\(max-width:\s*640px\)/)
  assert.match(css, /width:\s*max-content/)
  assert.match(css, /min-width:\s*100%/)
  assert.match(css, /white-space:\s*nowrap/)
  // One-row layout: the cells must never be turned into stacked blocks.
  assert.doesNotMatch(css, /\.dvt-gate__context\s*\{[^}]*display:\s*(?:block|inline-block)/)
})

test('gate footer stays absent for turns without a gate outcome', () => {
  const Gate = mount().registered.get(GATE_SLOT).component
  for (const useProjection of [() => ({ requested: 'on', gate: {} }), undefined]) {
    const tree = Gate({ turn: { turn: 2, start: undefined }, seq: 9, openFile() {}, ...(useProjection ? { useProjection } : {}) })
    assert.equal(tree, null)
  }
})

test('applying without a document (preload) still registers the slots', () => {
  const { plugin, registered, applyContext } = loadClient({ withDocument: false })
  assert.doesNotThrow(() => plugin.apply(applyContext()))
  assert.equal(registered.size, 7, 'chip + gate footer + model-menu row/pane + backtest links + tab body/title')
})

/* ------------------------------------------------------------------------- */
/* Model-menu Vibe Trading switch                                              */
/* ------------------------------------------------------------------------- */

function modeMenuProps(overrides = {}) {
  return {
    sessionId: 'session-1',
    locked: false,
    useSession: (selector) => selector({ subagent: null }),
    useSessions: (selector) => selector({ byId: { 'session-1': { origin: 'user' } } }),
    useProjection: () => ({ requested: 'off', started: false, gate: {}, backtests: {} }),
    openPane: () => {},
    reportFailure: () => {},
    ...overrides,
  }
}

test('the model-menu summary shows the mode and opens the Vibe Trading pane', () => {
  const Summary = mount().registered.get(MODE_OPTIONS_SLOT).component
  const panes = []
  const on = Summary(
    modeMenuProps({
      useProjection: () => ({ requested: 'on', started: true, gate: {}, backtests: {} }),
      openPane: (pane) => panes.push(pane),
    }),
  )
  assert.equal(on.type, 'button')
  assert.equal(on.props.role, 'menuitem')
  assert.equal(on.props.type, 'button')
  assert.equal(on.props['data-model-menu-pane'], 'vibe-trading')
  assert.equal(on.props.disabled, false)
  assert.match(textOf(on), /Vibe Trading/)
  assert.match(textOf(on), /开启/)
  on.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(panes)), [{ key: 'vibe-trading', title: 'Vibe Trading' }])

  const off = Summary(modeMenuProps({ locked: true }))
  assert.equal(off.props.disabled, true)
  assert.match(textOf(off), /关闭/)
  assert.equal(Summary(modeMenuProps({ useProjection: () => undefined })), null)
  assert.equal(
    Summary(modeMenuProps({ useProjection: () => ({ requested: 'on', gate: {}, backtests: {} }) })),
    null,
    'a v6 projection from a not-yet-reloaded host hides the switch instead of offering a dead route',
  )
})

test('the model-menu entries stay hidden for subagent sessions', () => {
  const harness = mount()
  const Summary = harness.registered.get(MODE_OPTIONS_SLOT).component
  const Pane = harness.registered.get(MODE_PANE_SLOT).component
  const addressed = modeMenuProps({ useSession: (selector) => selector({ subagent: { address: 'child' } }) })
  assert.equal(Summary(addressed), null)
  assert.equal(Pane(addressed), null)
  const listed = modeMenuProps({
    useSessions: (selector) => selector({ byId: { 'session-1': { origin: 'subagent' } } }),
  })
  assert.equal(Summary(listed), null)
  assert.equal(Pane(listed), null)
})

test('the switch can always enable, but disabling after the first turn is locked with a reason', () => {
  const Pane = mount().registered.get(MODE_PANE_SLOT).component
  const switchOf = (tree) => findNode(tree, (node) => node.type === 'button' && node.props?.role === 'switch')

  const freshOn = Pane(
    modeMenuProps({ useProjection: () => ({ requested: 'on', started: false, gate: {}, backtests: {} }) }),
  )
  const freshSwitch = switchOf(freshOn)
  assert.equal(freshSwitch.props['data-official-switch'], 'true', 'the switch is the shared official primitives component')
  assert.equal(freshSwitch.props['aria-checked'], true)
  assert.equal(freshSwitch.props.disabled, false)
  assert.equal(freshSwitch.props['aria-label'], 'Vibe Trading')
  assert.equal(freshSwitch.props['aria-describedby'], 'dvt-mode-description')
  assert.match(textOf(freshOn), /开始对话前可以再次开启或关闭/)

  const startedOn = Pane(
    modeMenuProps({
      useProjection: () => ({ requested: 'on', started: true, gate: {}, backtests: {} }),
      reportFailure: (message) => {
        throw new Error(`locked switch must not report: ${message}`)
      },
    }),
  )
  const lockedSwitch = switchOf(startedOn)
  assert.equal(lockedSwitch.props['aria-checked'], true)
  assert.equal(lockedSwitch.props.disabled, true)
  assert.match(lockedSwitch.props.title, /不能关闭/)
  assert.match(textOf(startedOn), /已经开始对话，不能关闭 Vibe Trading/)
  assert.doesNotThrow(() => lockedSwitch.props.onClick())

  const startedOff = Pane(
    modeMenuProps({ useProjection: () => ({ requested: 'off', started: true, gate: {}, backtests: {} }) }),
  )
  const enableSwitch = switchOf(startedOff)
  assert.equal(enableSwitch.props['aria-checked'], false)
  assert.equal(enableSwitch.props.disabled, false)
  assert.match(textOf(startedOff), /仍可开启；开启后本会话将不能关闭/)
})

test('the switch posts the session mode request and reports a rejected outcome', async () => {
  const calls = []
  const harness = loadClient({
    fetch: async (url, init) => {
      calls.push([url, init])
      return {
        ok: false,
        status: 409,
        async json() {
          return { ok: false, error: { code: 'enable-failed', message: '尚未初始化' } }
        },
      }
    },
  })
  harness.plugin.apply(harness.applyContext())
  const Pane = harness.registered.get(MODE_PANE_SLOT).component
  const toasts = []
  const tree = Pane(
    modeMenuProps({
      sessionId: 'session-9',
      useProjection: () => ({ requested: 'off', started: true, gate: {}, backtests: {} }),
      reportFailure: (message) => toasts.push(message),
    }),
  )
  const toggle = findNode(tree, (node) => node.type === 'button' && node.props?.role === 'switch')
  toggle.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'api/vibe-trading.mode')
  assert.equal(calls[0][1].method, 'POST')
  assert.deepEqual(JSON.parse(calls[0][1].body), { sessionId: 'session-9', enabled: true })
  assert.deepEqual(toasts, ['Vibe Trading 开启失败：尚未初始化'])
})

test('the switch is disabled and shows a loading state while the mode request is in flight', async () => {
  const responses = []
  const harness = loadClient({
    statefulHooks: true,
    fetch: () => new Promise((resolve) => responses.push(resolve)),
  })
  harness.plugin.apply(harness.applyContext())
  const Pane = harness.registered.get(MODE_PANE_SLOT).component
  const switchOf = (tree) => findNode(tree, (node) => node.type === 'button' && node.props?.role === 'switch')
  const render = (props) => {
    harness.resetHooks()
    return Pane(props)
  }

  const idleProps = modeMenuProps({
    useProjection: () => ({ requested: 'off', started: false, gate: {}, backtests: {} }),
  })
  const idle = render(idleProps)
  assert.equal(idle.props['aria-busy'], undefined)
  assert.equal(switchOf(idle).props.disabled, false)
  assert.equal(switchOf(idle).props.className, 'dvt-mode-switch')

  switchOf(idle).props.onClick()
  assert.equal(responses.length, 1)
  const loading = render(idleProps)
  const loadingSwitch = switchOf(loading)
  assert.equal(loading.props['aria-busy'], 'true')
  assert.equal(loadingSwitch.props.disabled, true)
  assert.equal(loadingSwitch.props['aria-checked'], false, 'the switch must not optimistically flip while the worker starts')
  assert.match(loadingSwitch.props.className, /dvt-mode-switch--pending/)
  assert.match(loadingSwitch.props.title, /正在开启 Vibe Trading/)
  assert.match(textOf(loading), /正在开启 Vibe Trading（首次需要启动运行环境，请稍候）…/)
  assert.ok(findNode(loading, (node) => node.type === 'p' && node.props?.role === 'status'))
  // A second click while pending is ignored: the host write is still in flight.
  loadingSwitch.props.onClick()
  assert.equal(responses.length, 1)

  responses[0]({ ok: true, status: 200, json: async () => ({ ok: true, enabled: true }) })
  await new Promise((resolve) => setImmediate(resolve))
  const enabled = render({
    ...idleProps,
    useProjection: () => ({ requested: 'on', started: false, gate: {}, backtests: {} }),
  })
  assert.equal(enabled.props['aria-busy'], undefined)
  assert.equal(switchOf(enabled).props.disabled, false)
  assert.doesNotMatch(switchOf(enabled).props.className, /dvt-mode-switch--pending/)

  switchOf(enabled).props.onClick()
  assert.equal(responses.length, 2)
  const closing = render({
    ...idleProps,
    useProjection: () => ({ requested: 'on', started: false, gate: {}, backtests: {} }),
  })
  const closingSwitch = switchOf(closing)
  assert.equal(closing.props['aria-busy'], 'true')
  assert.equal(closingSwitch.props.disabled, true)
  assert.equal(closingSwitch.props['aria-checked'], true)
  assert.match(closingSwitch.props.className, /dvt-mode-switch--pending/)
  assert.match(textOf(closing), /正在关闭 Vibe Trading…/)

  responses[1]({ ok: true, status: 200, json: async () => ({ ok: true, enabled: false }) })
  await new Promise((resolve) => setImmediate(resolve))
  const disabled = render({
    ...idleProps,
    useProjection: () => ({ requested: 'off', started: false, gate: {}, backtests: {} }),
  })
  assert.equal(disabled.props['aria-busy'], undefined)
  assert.equal(switchOf(disabled).props.disabled, false)
  assert.doesNotMatch(switchOf(disabled).props.className, /dvt-mode-switch--pending/)
})

test('the model-menu switch styles ship in the plugin stylesheet', () => {
  const css = styleById(mount().document, STYLE_ID).textContent
  assert.match(css, /\.dvt-mode-summary\s*\{[^}]*height: 34px/)
  assert.match(css, /\.dvt-mode-pane\s*\{[^}]*display: flex/)
  assert.match(css, /\.dvt-mode-description\s*\{[^}]*color: var\(--dsw-alias-label-secondary\)/)
  // Switch track/thumb styling is owned by the shared official primitive; the
  // plugin sheet only extends the row hit target.
  assert.match(css, /\.dvt-mode-row \.dvt-mode-switch\s*\{[^}]*position: static/)
  assert.match(css, /\.dvt-mode-switch::after\s*\{[^}]*inset: 0/)
  assert.doesNotMatch(css, /\.dvt-mode-switch__thumb/)
  assert.doesNotMatch(css, /\.dvt-mode-switch\s*\{[^}]*background:/)
  assert.match(css, /\.dvt-mode-row \.dvt-mode-switch--pending\[aria-checked\]\s*\{[^}]*opacity: 1/)
  assert.match(css, /\.dvt-mode-switch--pending > span\s*\{[^}]*visibility: hidden/)
  assert.match(css, /\.dvt-mode-switch--pending::before\s*\{[^}]*animation: dvt-mode-spin/)
  assert.match(css, /@keyframes dvt-mode-spin\s*\{[^}]*rotate\(360deg\)/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/)
})

/* ------------------------------------------------------------------------- */
/* Backtest chart: turnTail links + right-Sidebar resource tab                */
/* ------------------------------------------------------------------------- */

test('the backtest resource type, body and title are registered on the official sidebar', () => {
  const { tabs, registered } = mount()
  assert.equal(tabs.length, 1)
  const type = tabs[0]
  assert.equal(type.id, TAB_ID)
  assert.equal(type.kind, TAB_KIND)
  assert.deepEqual([...type.patterns], ['dsh-resource://vibe-trading-backtest/**'])
  assert.equal(type.priority, 'extension')
  assert.equal(type.title(`${RESOURCE}dir%2Frun-1`), '回测 · dir/run-1')
  assert.equal(type.title(`${RESOURCE}session-1%2Falpha%2Frun-1`), '回测 · alpha/run-1')

  const body = registered.get(TAB_SLOT)
  assert.ok(body, 'the tab pane body is registered under the tab id')
  assert.equal(body.meta.key, TAB_ID)
  const title = registered.get(TAB_TITLE_SLOT)
  assert.ok(title, 'the tab title is registered under the tab id')
  const rendered = title.component({ useTabInfo: () => ({ tab: { navigation: { address: `${RESOURCE}alpha` } } }) })
  assert.match(textOf(rendered), /回测 · alpha/)
  assert.equal(rendered.props.title, 'alpha', 'the full run key stays in the tooltip')

  // The body without tab info reports the missing resource instead of fetching.
  const panel = body.component({})
  assert.match(textOf(panel), /正在读取回测产物/)
})

test('the turnTail link renders once per folded backtest and opens the resource tab', () => {
  const { registered, opened } = mount()
  const entry = registered.get(`${GATE_SLOT}::vibe-trading-backtest`)
  assert.ok(entry, 'the backtest turnTail entry is registered after the gate footer')
  assert.equal(entry.meta.id, 'vibe-trading-backtest')
  assert.equal(entry.meta.order, 30)
  const Tail = entry.component

  assert.equal(
    Tail({ turn: { turn: 2 }, useProjection: () => ({ requested: 'on', gate: {}, backtests: {} }) }),
    null,
    'no link for a turn without backtests',
  )
  const ref = {
    run: 'dir/alpha',
    title: 'AAA.SH · BBB.SH',
    status: 'ok',
    metrics: { totalReturn: 0.2, maxDrawdown: -0.1, sharpe: 1.5 },
  }
  const tree = Tail({
    turn: { turn: 2 },
    useProjection: () => ({ backtests: { '2': [ref] } }),
  })
  const text = textOf(tree)
  assert.match(text, /回测结果/)
  assert.match(text, /dir\/alpha/)
  assert.match(text, /收益 20\.00%/)
  assert.match(text, /回撤 -10\.00%/)
  assert.match(text, /Sharpe 1\.50/)
  const button = findNode(tree, (node) => node.type === 'button')
  assert.match(textOf(button), /查看图表/)

  // The registered inject face turns the click into the official openResource call.
  const face = entry.meta.inject()
  // The vm realm object is compared as plain JSON, like the options below.
  assert.deepEqual(JSON.parse(JSON.stringify(face.openBacktest('dir/alpha'))), { ok: true })
  assert.equal(opened.length, 1)
  assert.equal(opened[0].address, `${RESOURCE}dir%2Falpha`)
  // The bundle runs in a vm realm: compare plain JSON, not cross-realm objects.
  assert.deepEqual(JSON.parse(JSON.stringify(opened[0].options)), { params: { run: 'dir/alpha' } })
})

test('multiple runs expand into native-looking artifact rows', () => {
  const Tail = mount().registered.get(`${GATE_SLOT}::vibe-trading-backtest`).component
  const rows = [
    { run: 'dir/one', title: 'AAA.SH', status: 'ok', metrics: { totalReturn: 0.1 } },
    { run: 'dir/two', title: 'BBB.SH', status: 'error' },
    { run: 'dir/three', title: 'CCC.SH', status: 'ok' },
    { run: 'dir/four', title: 'DDD.SH', status: 'ok' },
    { run: 'dir/five', title: 'EEE.SH', status: 'ok' },
    { run: 'dir/six', title: 'FFF.SH', status: 'ok' },
  ]
  const tree = Tail({ turn: { turn: 5 }, useProjection: () => ({ backtests: { '5': rows } }) })
  const text = textOf(tree)
  assert.match(text, /回测结果（6）/)
  assert.match(text, /部分未完成/)
  assert.match(text, /dir\/one/)
  assert.match(text, /dir\/two/)
  assert.match(text, /失败/)
  const rowButtons = []
  const collect = (node) => {
    if (node === null || typeof node !== 'object') return
    if (node.type === 'button' && node.props?.className === 'dvt-bt-card__row') rowButtons.push(node)
    for (const child of node.children ?? []) collect(child)
  }
  collect(tree)
  assert.equal(rowButtons.length, 4, 'native cards preview four rows')
  assert.match(textOf(rowButtons[0]), /查看图表/)
  const more = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__more')
  assert.ok(more, 'a "全部 N 个" footer expands the rest')
  assert.match(textOf(more), /全部 6 个/)
})

test('the chart stylesheet ships tab, table and card classes', () => {
  const css = styleById(mount().document, BACKTEST_STYLE_ID).textContent
  assert.match(css, /\.dvt-bt-chart\s*\{[^}]*min-height:\s*688px/)
  assert.match(css, /\.dvt-bt-metrics\s*\{[^}]*grid-template-columns/)
  assert.match(css, /\.dvt-bt-card\s*\{[^}]*border-radius:\s*16px/)
  assert.match(css, /\.dvt-bt-card__header\s*\{[^}]*padding:\s*8px 10px/)
  assert.match(css, /\.dvt-bt-card__row/)
  assert.match(css, /\.dvt-bt-table\s*\{[^}]*border-collapse/)
  // DSH theme tokens: the warning alias is `state-warn-primary`, not `warning`.
  assert.match(css, /--dsw-alias-state-warn-primary/)
  assert.doesNotMatch(css, /--dsw-alias-state-warning-primary/)
  assert.match(css, /\.dvt-bt-chart-error\b/)
  assert.match(css, /\.dvt-bt-ddrow:focus-visible\b/)
})

/* ------------------------------------------------------------------------- */
/* Profile settings page                                                      */
/* ------------------------------------------------------------------------- */

/** Render the registered settings page against one form snapshot. */
function renderSettingsPage(configForms) {
  const { plugin, registered, applyContext } = loadClient({ configForms })
  plugin.apply(applyContext(configForms))
  const entry = registered.get(CONFIG_SLOT)
  assert.ok(entry, 'the bundle config page is registered once the namespace is served')
  // DSH 0.3.0 keys the bundle seat by the bundle package name and the row seat
  // by `<bundle name>#<row id>`; the 0.2.x row-id key no longer renders.
  assert.equal(entry.meta.key, PLUGIN_ID)
  const rowEntry = registered.get(CONFIG_ROW_SLOT)
  assert.ok(rowEntry, 'the row config page is registered for the row seat')
  assert.equal(rowEntry.meta.key, CONFIG_ROW_KEY)
  return entry.component({ view: 'page' })
}

test('the settings page registers only while the host serves this row', () => {
  const offline = {
    calls: [],
    service: {
      get: () => {
        throw new Error('must not be read when the namespace is not served')
      },
      whileServed: () => () => {},
    },
  }
  const { plugin, registered, applyContext } = loadClient({ configForms: offline })
  plugin.apply(applyContext(offline))
  assert.equal(registered.has(CONFIG_SLOT), false)
  assert.equal(registered.has(CONFIG_ROW_SLOT), false)
})

test('both plugin-page config seats use the 0.3.0 keys', () => {
  const configForms = fakeConfigForms({ value: {} })
  const { plugin, registered, slots, applyContext } = loadClient({ configForms })
  const injected = []
  const originalInject = slots.inject
  slots.inject = (name, factory) => {
    injected.push(name)
    return originalInject(name, factory)
  }
  plugin.apply(applyContext(configForms))
  assert.ok(injected.includes(CONFIG_SLOT), 'bundle config seat is waited for')
  assert.ok(injected.includes(CONFIG_ROW_SLOT), 'row config seat is waited for')
  assert.equal(registered.get(CONFIG_SLOT).meta.key, PLUGIN_ID)
  assert.equal(registered.get(CONFIG_ROW_SLOT).meta.key, CONFIG_ROW_KEY)
})

test('the plugin registers exactly the two 0.3.0 config seats and no old-key seat', () => {
  const configForms = fakeConfigForms({ value: {} })
  const harness = loadClient({ configForms })
  harness.plugin.apply(harness.applyContext(configForms))
  const seats = [...harness.keyed.keys()].filter(
    (key) => key.startsWith(CONFIG_SLOT) || key.startsWith(CONFIG_ROW_SLOT),
  )
  assert.deepEqual(
    seats.sort(),
    [`${CONFIG_SLOT}\u0000${PLUGIN_ID}`, `${CONFIG_ROW_SLOT}\u0000${CONFIG_ROW_KEY}`].sort(),
  )
  assert.equal(seats.some((key) => key.endsWith(`\u0000${CONFIG_ENTRY_ID}`)), false)
})

test('re-executing client.js in the same realm (HMR/reload) does not throw', () => {
  const harness = loadClient()
  // The host runs the file as a classic script and swaps in a new revision on
  // HMR; a top-level const would leave a lexical binding behind and make the
  // second run throw SyntaxError.
  assert.equal(vm.runInContext('typeof PLUGIN_ID', harness.context), 'undefined')
  const second = harness.execute()
  const plugin = harness.instantiate(second)
  assert.doesNotThrow(() => plugin.apply(harness.applyContext()))
  assert.ok(harness.registered.get(CHIP_SLOT), 'the chip registers again after reload')
  assert.ok(harness.registered.get(GATE_SLOT), 'the gate footer registers again after reload')
})

test('the settings page unregisters both seats when the document goes away', () => {
  const configForms = fakeConfigForms({ value: {} })
  const harness = loadClient({ configForms })
  harness.plugin.apply(harness.applyContext(configForms))
  assert.ok(harness.registered.get(CONFIG_SLOT), 'bundle seat registered while served')
  assert.ok(harness.registered.get(CONFIG_ROW_SLOT), 'row seat registered while served')
  assert.equal(typeof configForms.service.cleanup, 'function')
  configForms.service.cleanup()
  assert.equal(harness.registered.has(CONFIG_SLOT), false)
  assert.equal(harness.registered.has(CONFIG_ROW_SLOT), false)
})

test('the settings page registers again when the document is served again', () => {
  const configForms = fakeConfigForms({ value: {} })
  const harness = loadClient({ configForms })
  harness.plugin.apply(harness.applyContext(configForms))
  configForms.service.cleanup()
  assert.equal(harness.registered.has(CONFIG_SLOT), false)
  const cleanup = configForms.service.register(new Set([CONFIG_ENTRY_ID]))
  assert.equal(harness.registered.get(CONFIG_SLOT).meta.key, PLUGIN_ID)
  assert.equal(harness.registered.get(CONFIG_ROW_SLOT).meta.key, CONFIG_ROW_KEY)
  cleanup()
  assert.equal(harness.registered.has(CONFIG_SLOT), false)
})

test('a failing second config seat rolls back the first registration', () => {
  const configForms = fakeConfigForms({ value: {} })
  const harness = loadClient({ configForms })
  const originalInject = harness.slots.inject
  harness.slots.inject = (name, factory) => {
    if (name === CONFIG_ROW_SLOT) throw new Error('row seat unavailable')
    return originalInject(name, factory)
  }
  assert.throws(() => harness.plugin.apply(harness.applyContext(configForms)), /row seat unavailable/)
  assert.equal(harness.registered.has(CONFIG_SLOT), false, 'bundle seat disposed after the row failure')
  assert.equal(harness.registered.has(CONFIG_ROW_SLOT), false)
})

test('the settings page answers the row summary view with one line, not a form', () => {
  const configForms = fakeConfigForms({ value: {} })
  const harness = loadClient({ configForms })
  harness.plugin.apply(harness.applyContext(configForms))
  const page = harness.registered.get(CONFIG_ROW_SLOT).component
  const summary = page({ view: 'summary' })
  assert.equal(summary.type, 'span')
  assert.match(textOf(summary), /数字核实门禁/)
  assert.equal(findNode(summary, (node) => node.type === 'input'), null)
})

test('the row config seat renders the full form for the page view', () => {
  const configForms = fakeConfigForms({ value: { verification: { enabled: true } } })
  const harness = loadClient({ configForms })
  harness.plugin.apply(harness.applyContext(configForms))
  const page = harness.registered.get(CONFIG_ROW_SLOT).component
  const tree = page({ view: 'page', form: configForms.form })
  assert.equal(tree.props.className, 'dvt-config')
  assert.ok(findNode(tree, (node) => node.type === 'input' && node.props.type === 'checkbox'))
  assert.match(textOf(tree), /数字核实门禁/)
})

test('the settings page renders the gate, skills and worker controls', () => {
  const configForms = fakeConfigForms({
    value: {
      minimumVersion: '0.1.19',
      packageMode: 'pinned',
      verification: { enabled: true, maxRevisions: 2, onFailure: 'disclose' },
      skills: { mode: 'short' },
      worker: { idleMinutes: 30 },
    },
  })
  const tree = renderSettingsPage(configForms)
  const text = textOf(tree)
  assert.match(text, /数字核实门禁/)
  assert.match(text, /启用数字核实门禁/)
  assert.match(text, /identity 门禁/)
  assert.match(text, /修订预算/)
  assert.match(text, /技能目录/)
  assert.match(text, /worker 空闲退出/)
  assert.match(text, /修改后立即生效/)
  // The page explains when each change lands: immediate vs next activation.
  assert.match(text, /不打断进行中的会话/)
  assert.match(text, /下次激活时生效/)
  assert.match(text, /选项不在证据账本里|不在证据账本里/)
})

test('a toggle writes one nested operation for the row setting', async () => {
  const configForms = fakeConfigForms({ value: { verification: { enabled: true } } })
  const tree = renderSettingsPage(configForms)
  const toggle = findNode(tree, (node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.ok(toggle, 'the first control is the gate switch')
  toggle.props.onChange({ target: { checked: false } })
  await Promise.resolve()
  // The module runs in a vm realm; compare plain JSON, not cross-realm arrays.
  assert.deepEqual(JSON.parse(JSON.stringify(configForms.calls[0])), [
    { op: 'set', path: ['verification', 'enabled'], value: false },
  ])
})

test('the page reports an unavailable settings document instead of fake controls', () => {
  const tree = renderSettingsPage(fakeConfigForms({ status: 'unavailable' }))
  assert.match(textOf(tree), /未提供这一行的设置/)
})

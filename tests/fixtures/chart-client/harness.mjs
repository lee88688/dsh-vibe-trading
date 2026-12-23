/**
 * Browser-free test harness for the built client bundle.
 *
 * Executes `dist/client.js` in a vm context (same loader wrapper shape the host
 * uses) with a small React hooks runtime: state updates schedule re-renders,
 * effects commit with cleanup, refs point at rendered host nodes, and unmount
 * runs every cleanup. That is enough to exercise the backtest turnTail card
 * and right-Sidebar tab through the real bundle, including fetch/abort/retry,
 * collapse state, effective symbol, keyboard focus and incremental chart views.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const clientSource = new URL('../../../dist/client.js', import.meta.url)
const source = await readFile(clientSource, 'utf8').catch(() => {
  throw new Error('dist/client.js is missing — run `pnpm build:client` first')
})

export const PLUGIN_ID = '@monsterlee/dsh-vibe-trading'
export const TAB_ID = '@monsterlee/dsh-vibe-trading/backtest'
export const GATE_SLOT = 'conversation.chat.turnTail'
export const TAB_SLOT = 'sidebar.right.pane.tab'
export const TAB_TITLE_SLOT = 'sidebar.right.pane.tab.title'
export const BACKTEST_TAIL_KEY = `${GATE_SLOT}::vibe-trading-backtest`

const ELEMENT = Symbol.for('dvt.test.element')
const FRAGMENT = Symbol.for('dvt.test.fragment')

function flattenChildren(value) {
  if (!Array.isArray(value)) return value === undefined ? [] : [value]
  const out = []
  for (const entry of value.flat(Infinity)) {
    if (entry === null || entry === undefined || typeof entry === 'boolean') continue
    out.push(entry)
  }
  return out
}

function depsChanged(previous, next) {
  if (previous === undefined || next === undefined) return true
  if (previous.length !== next.length) return true
  for (let index = 0; index < next.length; index += 1) {
    if (!Object.is(previous[index], next[index])) return true
  }
  return false
}

/** Minimal React hooks runtime (useState/useRef/useEffect/useMemo). */
export function createReactRuntime() {
  let fibers = new Map()
  let current = null
  let rootElement = null
  let currentTree = null
  let mounted = false
  let dirty = false
  let scheduled = false
  let rendering = false
  let refs = new Map()

  function scheduleRender() {
    if (!mounted) return
    dirty = true
    if (rendering || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      flush()
    })
  }

  function cleanupFiber(fiber) {
    for (const hook of fiber.hooks) {
      if (hook?.kind === 'effect' && typeof hook.cleanup === 'function') {
        const cleanup = hook.cleanup
        hook.cleanup = undefined
        try {
          cleanup()
        } catch {
          /* keep unmounting the rest */
        }
      }
    }
  }

  function renderElement(element, path) {
    if (element === null || element === undefined || typeof element === 'boolean') return null
    if (typeof element === 'string' || typeof element === 'number') return element
    if (Array.isArray(element)) {
      const out = []
      element.forEach((child, index) => {
        const rendered = renderElement(child, `${path}[${index}]`)
        if (Array.isArray(rendered)) out.push(...rendered)
        else if (rendered !== null) out.push(rendered)
      })
      return out
    }
    if (typeof element !== 'object') return element
    if (element.type === FRAGMENT) return renderElement(element.children ?? [], `${path}#frag`)
    if (typeof element.type === 'function') {
      let fiber = fibers.get(path)
      if (fiber === undefined) {
        fiber = { path, hooks: [], visited: true, index: 0 }
        fibers.set(path, fiber)
      } else {
        fiber.visited = true
      }
      fiber.index = 0
      const previousFiber = current
      current = fiber
      let output
      try {
        output = element.type(element.props ?? {})
      } finally {
        current = previousFiber
      }
      return renderElement(output, `${path}>`)
    }
    const node = { type: element.type, props: element.props ?? {}, children: [] }
    node.clientWidth = 800
    node.clientHeight = 400
    const ref = element.props?.ref
    if (ref !== null && ref !== undefined && typeof ref === 'object') pendingRefs.set(ref, node)
    const rawChildren = element.children ?? element.props?.children ?? []
    const renderedChildren = renderElement(rawChildren, `${path}.c`)
    node.children = Array.isArray(renderedChildren)
      ? renderedChildren
      : renderedChildren === null
        ? []
        : [renderedChildren]
    return node
  }

  let pendingRefs = new Map()

  function renderPass() {
    rendering = true
    for (const fiber of fibers.values()) fiber.visited = false
    pendingRefs = new Map()
    let tree
    try {
      tree = renderElement(rootElement, 'root')
    } finally {
      rendering = false
    }
    // Commit refs: detach nodes that disappeared, attach the current ones.
    for (const [ref, node] of refs) {
      if (pendingRefs.get(ref) !== node) ref.current = null
    }
    for (const [ref, node] of pendingRefs) ref.current = node
    refs = pendingRefs
    // Unmount fibers that were not rendered this pass.
    for (const [path, fiber] of [...fibers]) {
      if (fiber.visited) continue
      cleanupFiber(fiber)
      fibers.delete(path)
    }
    currentTree = tree
    // Commit effects in declaration/mount order.
    for (const fiber of [...fibers.values()]) {
      if (!fiber.visited) continue
      for (const hook of fiber.hooks) {
        if (hook?.kind !== 'effect') continue
        if (!hook.initial && !depsChanged(hook.deps, hook.nextDeps)) continue
        if (typeof hook.cleanup === 'function') {
          const cleanup = hook.cleanup
          hook.cleanup = undefined
          try {
            cleanup()
          } catch {
            /* cleanup errors must not block the next effect */
          }
        }
        hook.cleanup = undefined
        hook.deps = hook.nextDeps
        hook.initial = false
        const result = hook.create()
        if (typeof result === 'function') hook.cleanup = result
      }
    }
  }

  function flush(limit = 40) {
    let passes = 0
    while (mounted && dirty && passes < limit) {
      dirty = false
      passes += 1
      renderPass()
    }
    if (passes >= limit && dirty) throw new Error('test renderer: too many re-renders')
  }

  function useState(initial) {
    const fiber = current
    if (fiber === null) throw new Error('useState called outside a component render')
    const index = fiber.index++
    let slot = fiber.hooks[index]
    if (slot === undefined || slot.kind !== 'state') {
      const value = typeof initial === 'function' ? initial() : initial
      slot = { kind: 'state', value }
      slot.set = (next) => {
        const previous = slot.value
        const resolved = typeof next === 'function' ? next(previous) : next
        if (Object.is(resolved, previous)) return
        slot.value = resolved
        scheduleRender()
      }
      fiber.hooks[index] = slot
    }
    return [slot.value, slot.set]
  }

  function useRef(initial) {
    const fiber = current
    if (fiber === null) throw new Error('useRef called outside a component render')
    const index = fiber.index++
    let slot = fiber.hooks[index]
    if (slot === undefined || slot.kind !== 'ref') {
      slot = { kind: 'ref', current: initial }
      fiber.hooks[index] = slot
    }
    return slot
  }

  function useEffect(create, deps) {
    const fiber = current
    if (fiber === null) throw new Error('useEffect called outside a component render')
    const index = fiber.index++
    let slot = fiber.hooks[index]
    if (slot === undefined || slot.kind !== 'effect') {
      slot = { kind: 'effect', create, deps: undefined, nextDeps: deps, initial: true, cleanup: undefined }
      fiber.hooks[index] = slot
    } else {
      slot.create = create
      slot.nextDeps = deps
    }
  }

  function useMemo(create, deps) {
    const fiber = current
    if (fiber === null) throw new Error('useMemo called outside a component render')
    const index = fiber.index++
    let slot = fiber.hooks[index]
    if (slot === undefined || slot.kind !== 'memo' || depsChanged(slot.deps, deps)) {
      slot = { kind: 'memo', value: create(), deps }
      fiber.hooks[index] = slot
    }
    return slot.value
  }

  function useCallback(callback, deps) {
    return useMemo(() => callback, deps)
  }

  async function settle() {
    for (let index = 0; index < 30; index += 1) {
      await Promise.resolve()
      flush()
      if (!dirty && !scheduled) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        flush()
        if (!dirty && !scheduled) return
      }
    }
  }

  return {
    hooks: {
      useState,
      useRef,
      useEffect,
      useLayoutEffect: useEffect,
      useMemo,
      useCallback,
    },
    mount(component, props = {}) {
      mounted = true
      rootElement = { type: component, props }
      dirty = true
      flush()
      return {
        get tree() {
          return currentTree
        },
        get error() {
          return undefined
        },
        setProps(nextProps) {
          rootElement = { type: component, props: nextProps }
          dirty = true
          flush()
        },
        async act(fn) {
          const result = fn?.()
          await settle()
          return result
        },
        settle,
        unmount() {
          if (!mounted) return
          mounted = false
          for (const fiber of fibers.values()) cleanupFiber(fiber)
          fibers.clear()
          for (const ref of refs.keys()) ref.current = null
          refs.clear()
          currentTree = null
        },
      }
    },
  }
}

export function createReactModule(runtime) {
  const createElement = (type, props, ...children) => {
    const merged = { ...(props ?? {}) }
    const raw = children.length > 0 ? children : merged.children
    const flat = flattenChildren(raw)
    if (flat.length > 0) merged.children = flat.length === 1 ? flat[0] : flat
    return { $$typeof: ELEMENT, type, props: merged, children: flat }
  }
  const react = {
    createElement,
    ...runtime.hooks,
    Fragment: FRAGMENT,
  }
  const jsx = (type, props) => createElement(type, props, props?.children)
  return {
    react,
    jsxRuntime: { jsx, jsxs: jsx, Fragment: FRAGMENT },
  }
}

export function createFakeDocument() {
  const styles = []
  return {
    styles,
    head: {
      appendChild(node) {
        styles.push(node)
      },
    },
    body: {},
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

/**
 * Load the built client bundle and expose its applied registrations.
 * `fetch` is provided per test; abort/controller/timeout globals are real Node ones.
 */
export function loadClient({ fetch: fetchImpl, document: providedDocument, MutationObserver: MutationObserverImpl } = {}) {
  const document = providedDocument ?? createFakeDocument()
  const reactRuntime = createReactRuntime()
  const { react, jsxRuntime } = createReactModule(reactRuntime)
  let registration
  const context = vm.createContext({
    console,
    navigator: { userAgent: 'node-test' },
    document,
    window: {
      __ModuleLoader__: {
        load(definition) {
          registration = definition
        },
      },
    },
    fetch: fetchImpl,
    AbortController,
    AbortSignal,
    DOMException,
    setTimeout,
    clearTimeout,
    ...(MutationObserverImpl === undefined ? {} : { MutationObserver: MutationObserverImpl }),
  })
  vm.runInContext(source, context, { filename: 'client.js' })
  assert.equal(registration.id, PLUGIN_ID)
  const modules = new Map([
    ['react', react],
    ['react/jsx-runtime', jsxRuntime],
    [
      '@deepseek-ai/dsh-client-ui-primitives/client',
      {
        // Public contract of the shared host Switch (the mode pane renders it
        // alongside the chart components but these tests never open that pane).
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
              onClick: () => onChange(!checked),
            },
            react.createElement('span', { className: 'switch-thumb' }),
          ),
      },
    ],
  ])
  const plugin = registration.factory((specifier) => {
    const found = modules.get(specifier)
    assert.ok(found, `unexpected require("${specifier}") in the built client bundle`)
    return found
  })

  const registered = new Map()
  const keyed = new Map()
  const tabs = []
  const slots = {
    inject(name, factory) {
      const dispose = factory()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    register(meta, component) {
      const slotKey = `${meta.name}\u0000${meta.key ?? meta.id ?? ''}`
      if (keyed.has(slotKey)) throw new Error(`duplicate slot registration: ${meta.name} (${meta.key ?? meta.id ?? 'no key'})`)
      const entry = { meta, component }
      keyed.set(slotKey, entry)
      const identity = meta.id ?? meta.key
      const lookup = registered.has(meta.name) ? `${meta.name}::${identity}` : meta.name
      registered.set(lookup, entry)
      return () => {
        keyed.delete(slotKey)
        if (registered.get(lookup) === entry) registered.delete(lookup)
      }
    },
  }

  const applyContext = ({ sidebarRight, getSidebar } = {}) => {
    const opened = []
    const right =
      sidebarRight !== undefined
        ? sidebarRight
        : {
            openResource(address, options) {
              opened.push({ address, options })
            },
          }
    const ctx = {
      slots,
      effect(fn) {
        const dispose = fn()
        return typeof dispose === 'function' ? dispose : () => {}
      },
      get(name) {
        if (name === 'sidebarRight') {
          if (typeof getSidebar === 'function') return getSidebar(name)
          return right
        }
        return undefined
      },
      inject(services, factory) {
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
            sidebarRight: right,
          })
        }
        return undefined
      },
    }
    return { ctx, opened }
  }

  const apply = (options) => {
    const { ctx, opened } = applyContext(options)
    plugin.apply(ctx)
    return { ctx, opened }
  }

  return {
    plugin,
    document,
    registered,
    keyed,
    tabs,
    slots,
    apply,
    applyContext,
    reactRuntime,
  }
}

/* ------------------------------------------------------------------------- */
/* Tree query helpers                                                         */
/* ------------------------------------------------------------------------- */

export function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

export function nodesOf(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) nodesOf(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) nodesOf(child, predicate, out)
  return out
}

export function findNode(node, predicate) {
  return nodesOf(node, predicate)[0] ?? null
}

export function byClass(tree, className) {
  return nodesOf(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(className))
}

export function byTag(tree, tagName) {
  return nodesOf(tree, (node) => node.type === tagName)
}

/** Rendered React keys (props.key) for duplicate-key regressions. */
export function keysOf(nodes) {
  return nodes.map((node) => node.props?.key)
}

export function jsonResponse(body, { status = 200, ok = status >= 200 && status < 300 } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return { status, ok, text: async () => text }
}

/** URL stress helper: find a select by its aria-label. */
export function selectByLabel(tree, label) {
  return findNode(tree, (node) => node.type === 'select' && node.props?.['aria-label'] === label)
}

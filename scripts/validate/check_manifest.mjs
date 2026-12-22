#!/usr/bin/env node
/**
 * Local manifest/structure validation for the dsh-vibe-trading bundle.
 * Run from the repository root: node scripts/validate/check_manifest.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const failures = []
const checks = []

function check(name, fn) {
  try {
    fn()
    checks.push(['PASS', name])
  } catch (error) {
    checks.push(['FAIL', `${name}: ${error.message}`])
    failures.push(name)
  }
}

function must(condition, message) {
  if (!condition) throw new Error(message)
}

function fileExists(relative) {
  const target = path.join(root, relative)
  must(statSync(target).isFile(), `${relative} is not a file`)
  return target
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseSemver(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text ?? '').trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

function compareSemver(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

/** Enough semver for `engines.node`'s `^x.y.z` / `>=x.y.z` / `a || b` shapes. */
function satisfiesNodeRange(version, range) {
  const current = parseSemver(version)
  if (!current) return false
  return String(range)
    .split('||')
    .map((part) => part.trim())
    .some((part) => {
      const caret = /^\^(.+)$/.exec(part)
      if (caret) {
        const floor = parseSemver(caret[1])
        return floor !== null && current[0] === floor[0] && compareSemver(current, floor) >= 0
      }
      const lower = /^>=(.+)$/.exec(part)
      if (lower) {
        const floor = parseSemver(lower[1])
        return floor !== null && compareSemver(current, floor) >= 0
      }
      return false
    })
}

/**
 * Remove JS comments while keeping string/template contents, so static checks
 * cannot be satisfied by a slot name that only appears in a comment. A full
 * parser is overkill here; the scanner only needs to track quotes and the two
 * comment forms, and preserves newlines so diagnostics keep their line shape.
 */
function stripJsComments(source) {
  let out = ''
  let index = 0
  let quote = ''
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (quote) {
      out += char
      if (char === '\\') {
        out += next ?? ''
        index += 2
        continue
      }
      if (char === quote) quote = ''
      index += 1
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      out += char
      index += 1
      continue
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') {
        out += ' '
        index += 1
      }
      continue
    }
    if (char === '/' && next === '*') {
      out += '  '
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        out += source[index] === '\n' ? '\n' : ' '
        index += 1
      }
      if (index < source.length) {
        out += '  '
        index += 2
      }
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** Minimal YAML frontmatter reader for SKILL.md files (top-level scalar keys). */
function parseSkillFrontmatter(text) {
  if (!text.startsWith('---')) return null
  const end = text.indexOf('\n---', 3)
  if (end < 0) return null
  const meta = {}
  for (const line of text.slice(3, end).split(/\r?\n/)) {
    if (line.trim() === '' || /^\s/.test(line) || !line.includes(':')) continue
    const index = line.indexOf(':')
    const key = line.slice(0, index).trim()
    const value = line.slice(index + 1).trim().replace(/^['"]|['"]$/g, '')
    if (key !== '') meta[key] = value
  }
  return meta
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

check('package.json manifest', () => {
  must(pkg.name === '@monsterlee/dsh-vibe-trading', `unexpected name ${pkg.name}`)
  must(/^\d+\.\d+\.\d+/.test(pkg.version), 'version must be semver')
  must(pkg.type === 'module', 'type must be module')
  must(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch missing')
  // Host compatibility: DSH app-boot evaluates `engines.dsh` alone (peers are
  // ignored) with `semver.satisfies(version, range, { includePrerelease: true })`,
  // so a lower-bound range keeps accepting every later prerelease/stable host.
  // A mismatch skips this bundle at profile load instead of failing loudly at
  // runtime, and `workspace:` ranges are always unmet.
  must(pkg.engines && typeof pkg.engines === 'object' && !Array.isArray(pkg.engines), 'engines must be an object')
  const dshRange = pkg.engines.dsh
  must(typeof dshRange === 'string' && dshRange.trim() !== '', 'engines.dsh missing')
  must(!dshRange.includes('workspace:'), 'engines.dsh cannot use workspace: ranges')
  must(
    /^>=\s*\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(dshRange.trim()),
    `engines.dsh must be a single lower bound (>=x.y.z[-pre]); got ${JSON.stringify(dshRange)}`,
  )
  // Node must at least match the DSH host's own floor (`^24.22.3 || >=26.13.1`
  // on 0.3.x); a plain range keeps the shape readable while refusing old Nodes.
  const nodeRange = pkg.engines.node
  must(typeof nodeRange === 'string' && nodeRange.trim() !== '', 'engines.node missing')
  must(
    /^(?:\^|>=)\d+\.\d+\.\d+(?:\s*\|\|\s*(?:\^|>=)\d+\.\d+\.\d+)?$/.test(nodeRange.trim()),
    `engines.node must be a simple semver range; got ${JSON.stringify(nodeRange)}`,
  )
  const main = pkg.main ?? pkg.exports?.['.']
  must(main, 'main/exports "." missing')
  must(main.endsWith('.js'), 'main must point at built JavaScript')
  fileExists(main.replace(/^\.\//, ''))
  must(pkg.exports?.['./locale/*.json'], 'exports "./locale/*.json" missing')
  must(pkg.exports?.['./icon'], 'exports "./icon" missing')
  for (const entry of ['cordis.patch.yml', 'toolsets.json', 'icon.svg']) {
    fileExists(entry)
  }
  for (const entry of pkg.files ?? []) {
    if (entry.includes('*')) continue
    const cleaned = entry.replace(/\/$/, '')
    must(statSync(path.join(root, cleaned)), `files entry missing: ${entry}`)
  }
  const iconSize = statSync(path.join(root, 'icon.svg')).size
  must(iconSize > 0 && iconSize < 256 * 1024, `icon size ${iconSize} out of range`)
})

check('package publishing metadata', () => {
  const files = (pkg.files ?? []).map((entry) => String(entry).replace(/\/+$/, ''))
  for (const required of ['skills', 'THIRD-PARTY-NOTICES.md']) {
    must(files.includes(required), `package.json "files" must include ${required}`)
  }
  const typecheck = pkg.scripts?.typecheck
  must(
    typeof typecheck === 'string' && typecheck.includes('tsconfig.client.json'),
    'package.json typecheck must include tsconfig.client.json (the client half is typechecked too)',
  )
})

check('chart dependencies stay build-time and are noticed', () => {
  const dev = pkg.devDependencies ?? {}
  for (const name of ['lightweight-charts', '@types/react']) {
    must(
      typeof dev[name] === 'string' && dev[name].trim() !== '',
      `package.json devDependencies.${name} missing (chart and client types must stay build-time only)`,
    )
  }
  const runtimeDeps = Object.keys(pkg.dependencies ?? {})
  must(
    runtimeDeps.length === 0,
    `package.json must not declare runtime dependencies (found: ${runtimeDeps.join(', ')}); the client bundle is built, not installed`,
  )
  const notices = readFileSync(path.join(root, 'THIRD-PARTY-NOTICES.md'), 'utf8')
  for (const name of ['lightweight-charts', 'fancy-canvas']) {
    must(notices.includes(name), `THIRD-PARTY-NOTICES.md must cover ${name}`)
  }
})

check('cordis.patch.yml shape', () => {
  const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  must(patch.includes('- insert:'), 'missing insert block')
  must(patch.includes('id: dsh-vibe-trading'), 'missing plugin row id')
  must(patch.includes("name: '@monsterlee/dsh-vibe-trading'"), 'missing plugin row name')
  // Regression guard: overriding a host capability row (sandbox-policy and
  // friends) replaces its config wholesale and deadlocked profile activation.
  const overrides = patch
    .split(/\r?\n/)
    .filter((line) => /^\s+-\s+id:|^- id:/.test(line))
    .map((line) => line.replace(/^.*id:\s*/, '').trim())
    .filter((id) => id && id !== 'dsh-vibe-trading')
  must(overrides.length === 0, `patch must not override host rows: ${overrides.join(', ')}`)
  must(!/^\s*-\s*id:\s*sandbox-policy/m.test(patch), 'patch must not override sandbox-policy')
})

check('locale files', () => {
  for (const file of ['locale/en.json', 'locale/zh.json']) {
    const locale = JSON.parse(readFileSync(path.join(root, file), 'utf8'))
    must(locale.meta?.title, `${file} meta.title missing`)
    must(locale.meta?.description, `${file} meta.description missing`)
    // The plugin page renders meta.detail as the bundle detail document; an
    // invalid path or a missing file fails the whole page, so validate both.
    if (locale.meta?.detail !== undefined) {
      const detail = locale.meta.detail
      must(typeof detail === 'string' && detail.endsWith('.md'), `${file} meta.detail must be a .md path`)
      must(
        !detail.includes('\\') && !detail.split('/').some((part) => part === '' || part === '.' || part === '..'),
        `${file} meta.detail must be a clean relative path`,
      )
      fileExists(detail)
    }
  }
})

check('toolsets match the worker tool surface', () => {
  const toolsets = JSON.parse(readFileSync(path.join(root, 'toolsets.json'), 'utf8'))

  // The tracked worker-surface snapshot is the source of truth for a fresh
  // clone. The full measurement artifact under scripts/env/ is generated and
  // git-ignored, so CI and contributors cannot depend on it.
  const surfaceFile = path.join(root, 'scripts/validate/worker-surface.json')
  must(existsSync(surfaceFile), 'missing scripts/validate/worker-surface.json (run pnpm capture:surface)')
  const captured = JSON.parse(readFileSync(surfaceFile, 'utf8'))
  const registry = new Set(captured.registry_names ?? [])
  must(registry.size > 80, 'worker surface artifact looks incomplete')

  const virtual = new Set(toolsets.virtualTools ?? [])
  for (const name of virtual) {
    must(!registry.has(name), `${name} is already in the registry; it must not be a virtual tool`)
  }

  const known = (name) => registry.has(name) || virtual.has(name)
  // The MCP surface snapshot is tracked for the same reason; the full handshake
  // capture (scripts/env/mcp-tools.json) stays git-ignored.
  const mcpFile = path.join(root, 'scripts/validate/mcp-surface.json')
  const legacyMcpFile = path.join(root, 'scripts/env/mcp-tools.json')
  const mcpPath = existsSync(mcpFile) ? mcpFile : legacyMcpFile
  must(existsSync(mcpPath), 'missing scripts/validate/mcp-surface.json (run pnpm capture:mcp)')
  const mcpNames = new Set(JSON.parse(readFileSync(mcpPath, 'utf8')).tool_names ?? [])
  must(mcpNames.size > 0, 'MCP surface artifact looks incomplete')
  const surface = () => mcpNames
  const seen = new Set()
  const add = (name, source) => {
    must(known(name), `${source}: unknown tool ${name}`)
    must(!seen.has(name), `${source}: duplicate tool ${name}`)
    seen.add(name)
  }
  const local = toolsets.localTools ?? []
  for (const entry of local) {
    must(entry && typeof entry.name === 'string' && entry.name, 'localTools entry needs a name')
    must(!seen.has(entry.name), `localTools: duplicate tool ${entry.name}`)
    must(!registry.has(entry.name) && !virtual.has(entry.name), `localTools: ${entry.name} is a worker tool`)
    seen.add(entry.name)
  }
  for (const item of toolsets.staticCore) add(item, 'staticCore')
  for (const [group, names] of Object.entries(toolsets.groups)) {
    must(Array.isArray(names) && names.length > 0, `group ${group} is empty`)
    for (const item of names) add(item, `group ${group}`)
  }
  // Gateway-replaced and excluded tools may be MCP-surface-only names.
  for (const item of toolsets.replacedByGateway) {
    must(surface().has(item) || registry.has(item), `replacedByGateway: unknown tool ${item}`)
    seen.add(item)
  }
  for (const item of toolsets.excluded) {
    // An excluded tool documents a deliberate omission; the upstream surface may
    // legitimately drop it in a later release, so only its name is required here.
    must(typeof item === 'string' && item.length > 0, 'excluded entry needs a name')
    if (surface().has(item) || registry.has(item)) seen.add(item)
  }
  // A DSH replacement is either a bare tool name or `{tool, note}`; the note is
  // what the generated tool-surface doc shows for non-obvious replacements
  // (skill writing, background jobs), so it must be a real string when present.
  for (const [item, target] of Object.entries(toolsets.replacedByDsh ?? {})) {
    must(surface().has(item) || registry.has(item), `replacedByDsh: unknown tool ${item}`)
    const replacement = typeof target === 'string' ? target : target?.tool
    must(
      typeof replacement === 'string' && replacement.trim() !== '',
      `replacedByDsh: ${item} needs a replacement tool name`,
    )
    if (target && typeof target === 'object') {
      must(
        target.note === undefined || (typeof target.note === 'string' && target.note.trim() !== ''),
        `replacedByDsh: ${item} note must be a non-empty string`,
      )
    }
    seen.add(item)
  }
  // Credential-gated tools are advertised conditionally: the plugin drops them
  // from the catalog when the worker reports the credential missing. Each entry
  // must therefore name an advertised tool and document what it needs.
  for (const [name, requirement] of Object.entries(toolsets.credentialGated ?? {})) {
    must(known(name), `credentialGated: unknown tool ${name}`)
    must(
      typeof requirement === 'string' && requirement.trim() !== '',
      `credentialGated: ${name} needs a non-empty requirement string`,
    )
    must(seen.has(name), `credentialGated: ${name} is not advertised, so the gate can never apply`)
  }
  for (const [reason, entry] of Object.entries(toolsets.dropped ?? {})) {
    for (const item of entry.tools ?? []) {
      must(surface().has(item) || registry.has(item), `dropped/${reason}: unknown tool ${item}`)
      must(!seen.has(item), `dropped tool ${item} is also exposed (${reason})`)
      seen.add(item)
    }
  }
  for (const name of toolsets.registryOnly ?? []) {
    must(!surface().has(name), `${name} is on the MCP surface; it does not need registryOnly`)
  }

  // Every virtual tool must be reachable somewhere (static core or a group).
  for (const name of virtual) {
    must(seen.has(name), `virtual tool ${name} is not assigned to staticCore or a group`)
  }

  // Report registry tools that are intentionally hidden, and require a recorded
  // reason for each one (toolsets.hidden). A registry tool must never disappear
  // from the advertised surface without an explicit entry.
  const hidden = [...registry].filter((name) => !seen.has(name))
  const hiddenDoc = new Set()
  for (const [reason, entry] of Object.entries(toolsets.hidden ?? {})) {
    must(entry && typeof entry.why === 'string' && entry.why, `hidden/${reason} needs a why`)
    for (const item of entry.tools ?? []) {
      must(typeof item === 'string' && item.length > 0, `hidden/${reason}: entry needs a name`)
      must(!hiddenDoc.has(item), `hidden/${reason}: ${item} is documented twice`)
      must(registry.has(item), `hidden/${reason}: ${item} is not a registry tool`)
      hiddenDoc.add(item)
    }
  }
  const undocumented = hidden.filter((name) => !hiddenDoc.has(name))
  must(undocumented.length === 0, `hidden tools without a documented reason: ${undocumented.join(', ')}`)
  const stale = [...hiddenDoc].filter((name) => !hidden.includes(name))
  must(stale.length === 0, `hidden doc lists tools that are not hidden: ${stale.join(', ')}`)
  console.log(`INFO  hidden registry tools (documented): ${hidden.length}`)
})

check('worker script present', () => {
  const worker = fileExists('worker/vibe_trading_worker.py')
  must(statSync(worker).size > 500, 'worker script looks empty')
})

check('prompt assets present', () => {
  for (const file of ['prompt/vibe-trading.md', 'prompt/bridge.md']) fileExists(file)
})

check('plugin skill assets', () => {
  const skillsDir = path.join(root, 'skills')
  must(existsSync(skillsDir) && statSync(skillsDir).isDirectory(), 'skills/ directory missing')
  const dirs = readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  must(dirs.length > 0, 'skills/ contains no plugin skill')
  for (const dir of dirs) {
    const skillFile = path.join(skillsDir, dir, 'SKILL.md')
    must(existsSync(skillFile), `skills/${dir}/SKILL.md missing`)
    const meta = parseSkillFrontmatter(readFileSync(skillFile, 'utf8'))
    must(meta !== null, `skills/${dir}/SKILL.md must start with YAML frontmatter`)
    must(typeof meta.name === 'string' && meta.name !== '', `skills/${dir}/SKILL.md frontmatter needs name`)
    must(meta.name === dir, `skills/${dir}/SKILL.md frontmatter name must be ${dir}`)
    must(
      typeof meta.description === 'string' && meta.description !== '',
      `skills/${dir}/SKILL.md frontmatter needs description`,
    )
    must(typeof meta.category === 'string' && meta.category !== '', `skills/${dir}/SKILL.md frontmatter needs category`)
  }
  must(dirs.includes('vibe-trading-chart'), 'skills/vibe-trading-chart/SKILL.md missing')
})

check('client half (composer chip) declared', () => {
  const client = pkg.dsh?.client
  must(client, 'dsh.client missing')
  must(client.platform === 'web', 'dsh.client.platform must be web')
  must(client.immediately === true, 'dsh.client.immediately must be true')
  must(
    Array.isArray(client.inject) && client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'),
    'dsh.client.inject must order after dsh-client-ui-conversation',
  )
  must(
    Array.isArray(client.inject) && client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'),
    'dsh.client.inject must order after dsh-client-ui-sidebar-right (backtest chart tab)',
  )
  must(
    pkg.exports?.['./client'] === './dist/client.js',
    'exports "./client" must point at the built ./dist/client.js (run `pnpm build:client`)',
  )
  const file = fileExists('dist/client.js')
  const source = readFileSync(file, 'utf8')
  const rowId = /^\s*-\s+id:\s*(\S+)/m.exec(readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8'))?.[1]
  must(rowId, 'cannot read the plugin row id from cordis.patch.yml')
  // The bundle is generated by scripts/dev/build-client.mjs: exactly one
  // `window.__ModuleLoader__.load({ id, factory })` wrapper with every module
  // statement inside the factory. The host runs it as a classic script in the
  // page realm and re-runs it on HMR/reload, so nothing may be declared at the
  // top level; the wrapper shape plus the two-run test in tests/client.test.mjs
  // guard that (the old hand-written client.js needed an explicit IIFE).
  must(
    /^window\.__ModuleLoader__\.load\(\{/.test(source.trimStart()),
    'dist/client.js must start with one window.__ModuleLoader__.load({...}) wrapper so HMR/reload cannot leak top-level declarations',
  )
  must(
    (source.match(/__ModuleLoader__\.load\(/g) ?? []).length === 1,
    'dist/client.js must register through exactly one __ModuleLoader__.load call',
  )
  // Backtest chart wiring must survive the bundle: the resource kind the sidebar
  // type claims, the exact chart route it fetches, and the openResource call.
  must(source.includes('vibe-trading-backtest'), 'client bundle must register the backtest resource type')
  must(source.includes('api/vibe-trading.backtest'), 'client bundle must fetch the chart route')
  must(source.includes('openResource'), 'client bundle must open the chart through sidebarRight.openResource')
  // The banner is generated from package.json; accept either quote style so a
  // bundler/minifier change does not turn this into a false negative.
  const escapedName = pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  must(
    new RegExp(`id:\\s*["'\`]${escapedName}["'\`]`).test(source),
    'client module id must equal the package name',
  )
  must(source.includes('ctx.slots.register'), 'client bundle must register a slot occupant')
  // Config seats live in the TSX source; strip comments first so explanatory
  // text naming the slots cannot satisfy a structural guard.
  const constantsCode = stripJsComments(readFileSync(path.join(root, 'client/constants.ts'), 'utf8'))
  const indexCode = stripJsComments(readFileSync(path.join(root, 'client/index.tsx'), 'utf8'))
  must(
    new RegExp(`PLUGIN_ID\\s*=\\s*'${escapeRegExp(pkg.name)}'`).test(constantsCode),
    `client PLUGIN_ID must equal the package name (${pkg.name})`,
  )
  must(
    new RegExp(`CONFIG_ENTRY_ID\\s*=\\s*'${escapeRegExp(rowId)}'`).test(constantsCode),
    `client CONFIG_ENTRY_ID must be the patch row id (${rowId})`,
  )
  must(
    /CONFIG_ROW_SLOT_KEY\s*=\s*`\$\{PLUGIN_ID\}#\$\{CONFIG_ENTRY_ID\}`/.test(constantsCode),
    'CONFIG_ROW_SLOT_KEY must combine PLUGIN_ID and CONFIG_ENTRY_ID',
  )
  // DSH 0.3.0 renders the plugin page settings from two differently keyed seats;
  // a client that only registers the old Loader-row id silently shows no form.
  // Match the actual register({ name, key }) call shape (whitespace-tolerant)
  // so a comment or string that merely quotes the slot name cannot satisfy it.
  const seatRegistration = (slot, keyExpr, keyLiteral) =>
    new RegExp(
      `slots\\.register\\(\\s*\\{\\s*name:\\s*['"]${escapeRegExp(slot)}['"]\\s*,\\s*key:\\s*(?:${escapeRegExp(keyExpr)}|['"]${escapeRegExp(keyLiteral)}['"])\\s*\\}`,
    )
  must(
    seatRegistration('plugins.bundle.config', 'PLUGIN_ID', pkg.name).test(indexCode),
    'client/index.tsx must register the bundle-page config seat keyed by PLUGIN_ID',
  )
  must(
    seatRegistration('plugins.row.config', 'CONFIG_ROW_SLOT_KEY', `${pkg.name}#${rowId}`).test(indexCode),
    'client/index.tsx must register the row-page config seat keyed by CONFIG_ROW_SLOT_KEY',
  )
  const oldSeatKey = new RegExp(
    `name:\\s*['"]plugins\\.(?:bundle|row)\\.config['"]\\s*,\\s*key:\\s*(?:CONFIG_ENTRY_ID\\b|['"]${escapeRegExp(rowId)}['"])`,
  )
  must(
    !oldSeatKey.test(indexCode),
    'config seats must not use the bare Loader row id (0.2.x key): it renders no settings form on 0.3.0',
  )
  // Both seats must survive the build, so a stale dist/client.js fails loudly.
  must(
    source.includes('plugins.bundle.config'),
    'dist/client.js must contain the bundle-page config seat (run `pnpm build:client`)',
  )
  must(
    source.includes('plugins.row.config'),
    'dist/client.js must contain the row-page config seat (run `pnpm build:client`)',
  )
  // The chip reads the host projection; keep the two key strings in sync.
  const projection = readFileSync(path.join(root, 'src/lib/vibe-state.ts'), 'utf8')
  const hostKey = /VIBE_PROJECTION_KEY = '([^']+)'/.exec(projection)?.[1]
  must(hostKey, 'missing VIBE_PROJECTION_KEY in src/lib/vibe-state.ts')
  must(
    new RegExp(`["'\`]${hostKey}["'\`]`).test(source),
    `client bundle must read projection '${hostKey}'`,
  )
})

check('CI workflows configure a consistent Node version', () => {
  const dir = path.join(root, '.github', 'workflows')
  const files = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))
  must(files.length > 0, 'no workflow files found')
  const nodeRange = pkg.engines?.node
  must(typeof nodeRange === 'string' && nodeRange.trim() !== '', 'engines.node missing')
  let nvmrc
  try {
    nvmrc = readFileSync(path.join(root, '.nvmrc'), 'utf8').trim()
  } catch {
    nvmrc = undefined
  }
  if (nvmrc !== undefined) {
    must(parseSemver(nvmrc) !== null, `.nvmrc must be x.y.z; got ${JSON.stringify(nvmrc)}`)
    must(satisfiesNodeRange(nvmrc, nodeRange), `.nvmrc ${nvmrc} is outside engines.node (${nodeRange})`)
  }
  const configured = []
  let setups = 0
  let fileConfigured = false
  for (const name of files) {
    const lines = readFileSync(path.join(dir, name), 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      if (!/^\s*uses:\s*["']?actions\/setup-node@/.test(lines[i])) continue
      setups += 1
      // Bound the step: from its `- name:`/`- uses:` item to the next item.
      let start = i
      while (start > 0 && !/^\s*-\s+/.test(lines[start])) start -= 1
      const stepIndent = lines[start].match(/^(\s*)/)[1].length
      let end = i + 1
      while (end < lines.length) {
        const indent = lines[end].match(/^(\s*)/)[1].length
        if (indent < stepIndent || (indent === stepIndent && /^\s*-\s+/.test(lines[end]))) break
        end += 1
      }
      const step = lines.slice(start, end)
      const withIndex = step.findIndex((line) => /^\s*with:/.test(line))
      if (withIndex < 0) continue
      const inline = /^\s*with:\s*(\S.*)$/.exec(step[withIndex])?.[1]?.trim()
      if (inline && !inline.startsWith('#')) {
        // Flow mapping (`with: { node-version: 24.22.3 }`): the layout is
        // explicit on one line, so only the value needs checking.
        const flowVersion = /node-version\s*:\s*['"]?([^,'"\s}]+)/.exec(inline)?.[1]
        if (flowVersion !== undefined) configured.push({ name, line: start + withIndex + 1, version: flowVersion })
        const flowFile = /node-version-file\s*:\s*['"]?([^,'"\s}]+)/.exec(inline)?.[1]
        if (flowFile !== undefined) {
          fileConfigured = true
          must(existsSync(path.join(root, flowFile)), `${name}: node-version-file ${flowFile} missing`)
        }
        continue
      }
      const withIndent = step[withIndex].match(/^(\s*)/)[1].length
      // Keys of a block mapping must be indented deeper than `with:`; a version
      // at the same indent is a sibling key, which is the regression we hit.
      const sibling = step.findIndex(
        (line, index) =>
          index > withIndex && /^\s*node-version:/.test(line) && line.match(/^(\s*)/)[1].length <= withIndent,
      )
      must(
        sibling < 0,
        `${name}: node-version must be nested under with: (workflow line ${start + sibling + 1})`,
      )
      for (let j = withIndex + 1; j < step.length; j += 1) {
        const line = step[j]
        if (!line.trim()) continue
        if (line.match(/^(\s*)/)[1].length <= withIndent) break
        const version = /^\s*node-version:\s*(.+?)\s*$/.exec(line)?.[1]?.replace(/^['"]|['"]$/g, '')
        if (version !== undefined) configured.push({ name, line: start + j + 1, version })
        const file = /^\s*node-version-file:\s*(.+?)\s*$/.exec(line)?.[1]?.replace(/^['"]|['"]$/g, '')
        if (file !== undefined) {
          fileConfigured = true
          must(existsSync(path.join(root, file)), `${name}: node-version-file ${file} missing`)
        }
      }
    }
  }
  must(setups > 0, 'no actions/setup-node step found in .github/workflows')
  must(configured.length > 0 || fileConfigured || nvmrc !== undefined, 'no Node version configured in workflows or .nvmrc')
  for (const entry of configured) {
    must(
      parseSemver(entry.version) !== null,
      `${entry.name}:${entry.line}: node-version must be x.y.z; got ${JSON.stringify(entry.version)}`,
    )
    must(
      satisfiesNodeRange(entry.version, nodeRange),
      `${entry.name}:${entry.line}: node-version ${entry.version} is outside engines.node (${nodeRange})`,
    )
    if (nvmrc !== undefined) {
      must(entry.version === nvmrc, `${entry.name}:${entry.line}: node-version ${entry.version} must match .nvmrc (${nvmrc})`)
    }
  }
})

for (const [status, detail] of checks) console.log(`${status}  ${detail}`)
if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall manifest checks passed')

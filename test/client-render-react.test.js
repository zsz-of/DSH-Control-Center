/**
 * 客户端 bundle 的「真实 React」渲染测试。
 *
 * 用**真实的 react + react-dom/server** 把规则页与 MCP 页各 renderToString 一遍，
 * 抓住「单个 React 元素当数组展开」这类手写渲染器放过的错误（会导致整页白屏）。
 *
 * 依赖 profile 里的 react / react-dom（装完 `install.mjs` 才有），拿不到时整组跳过。
 */

import { strict as assert } from 'node:assert'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { before, test } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const BUNDLE = join(HERE, '..', 'lib', 'client.js')

let ready = false
let internals
let React
let renderToString

function profileNodeModules() {
  if (process.env.DSH_HOME) return join(process.env.DSH_HOME, 'profiles', 'node_modules')
  if (process.platform === 'win32' && process.env.APPDATA) {
    return join(process.env.APPDATA, 'dsh-desktop', 'harness', 'profiles', 'node_modules')
  }
  return undefined
}

async function loadBundle() {
  const source = await readFile(BUNDLE, 'utf8')
  let registration
  const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  define('window', { __ModuleLoader__: { load: (options) => { registration = options } } })
  define('document', {
    getElementById: () => null,
    createElement: () => ({ style: { cssText: '' }, dataset: {}, appendChild() {}, remove() {} }),
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
  })
  define('navigator', { userAgent: 'node-test' })

  const primitives = new Proxy({}, {
    get: (_target, key) => {
      if (typeof key === 'symbol') return undefined
      return function Primitive(props) {
        return React.createElement('div', { 'data-primitive': key }, props?.children)
      }
    },
  })
  const fakeRequire = (id) => {
    if (id === 'react') return React
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`客户端 bundle 只应 require 宿主提供的模块，实际请求了 ${id}`)
  }
  new Function('window', 'document', 'navigator', source)(globalThis.window, globalThis.document, globalThis.navigator)
  assert.ok(registration !== undefined)
  return registration.factory(fakeRequire)
}

before(async () => {
  const base = profileNodeModules()
  if (base === undefined) return
  try {
    const require = createRequire(`${base.replace(/[\\/]+$/, '')}/`)
    React = require('react')
    ;({ renderToString } = require('react-dom/server'))
    const exports = await loadBundle()
    internals = exports.__internals
    ready = true
  } catch {
    ready = false
  }
})

/** 形状与 host `/state` 一致的假状态。 */
function fixtureState() {
  return {
    root: 'C:\\Users\\me\\.dsh',
    paths: {
      rules: 'C:\\Users\\me\\.dsh\\rules', mcp: 'C:\\Users\\me\\.dsh\\mcp.json',
      config: 'C:\\Users\\me\\.dsh\\z-dsh-control-center', settingsFile: 'C:\\Users\\me\\.dsh\\z-dsh-control-center\\settings.json',
    },
    budget: { rules: 32768 },
    rules: {
      items: [
        { file: 'a.md', path: 'C:\\r\\a.md', name: '规则甲', description: '描述', mode: 'always', enabled: true, bytes: 120 },
        { file: 'b.md', path: 'C:\\r\\b.md', name: '规则乙', description: '', mode: 'ondemand', enabled: false, bytes: 0, error: '文件损坏' },
      ],
      activeCount: 1, alwaysCount: 1, ondemandCount: 0, injectBytes: 1024,
    },
    project: {
      workspace: 'D:\\Code\\Demo',
      dir: 'D:\\Code\\Demo\\.dsh\\rules',
      items: [{ file: 'p.md', path: 'D:\\Code\\Demo\\.dsh\\rules\\p.md', name: '项目规则甲', description: 'd', mode: 'always', enabled: true, bytes: 30 }],
      activeCount: 1, injectBytes: 300,
    },
    mcp: {
      items: [
        { name: 'playwright', enabled: true, transport: 'stdio', command: 'npx', args: ['-y', 'x'], env: {}, status: { state: 'mounted' } },
        { name: 'remote', enabled: false, transport: 'streamable-http', url: 'http://x/mcp', headers: {}, status: { state: 'error', error: '连不上' } },
      ],
      error: null, syncError: null, legacy: [],
    },
    settings: { rules: { approval: 'ask', allowedWorkspaces: [] } },
  }
}

function render(element) {
  return renderToString(React.createElement(element))
}

test('真实 React：规则页与 MCP 页在完整 state 下都能 renderToString', async (t) => {
  if (!ready) return t.skip('缺少 profile 里的 react/react-dom')
  const state = fixtureState()
  const act = { run: async () => ({ ok: false }), refresh: async () => {}, report: () => {}, flash: () => {} }
  const tabs = internals.tabs
  const trees = [
    React.createElement(tabs.RulesSection, { state, act, busy: false, error: null, scope: 'global', workspace: '' }),
    React.createElement(tabs.RulesSection, { state, act, busy: false, error: null, scope: 'project', workspace: 'D:\\Code\\Demo' }),
    React.createElement(tabs.McpTab, { state, act, busy: false, error: null }),
  ]
  for (const tree of trees) {
    assert.ok(typeof renderToString(tree) === 'string')
  }
})

test('真实 React：规则页的审批下拉只有三档，两个入口都在', async (t) => {
  if (!ready) return t.skip('缺少 profile 里的 react/react-dom')
  const state = fixtureState()
  const act = { run: async () => ({ ok: false }), refresh: async () => {}, report: () => {}, flash: () => {} }
  const html = renderToString(
    React.createElement(internals.tabs.RulesSection, { state, act, busy: false, error: null, scope: 'global', workspace: '' }),
  )
  for (const label of ['每次询问', '始终允许', '禁止且不再询问']) {
    assert.ok(html.includes(label), `审批下拉缺少「${label}」`)
  }
})

test('真实 React：豁免过的工作区在规则页列出来，并且能一键清除', async (t) => {
  if (!ready) return t.skip('缺少 profile 里的 react/react-dom')
  const state = fixtureState()
  state.settings.rules.allowedWorkspaces = ['D:\\Exempt']
  const act = { run: async () => ({ ok: false }), refresh: async () => {}, report: () => {}, flash: () => {} }
  const html = renderToString(
    React.createElement(internals.tabs.RulesSection, { state, act, busy: false, error: null, scope: 'global', workspace: '' }),
  )
  assert.ok(html.includes('D:\\Exempt'))
  assert.ok(html.includes('清除'))
})

test('真实 React：控制中心整页与侧边栏入口都能渲染', async (t) => {
  if (!ready) return t.skip('缺少 profile 里的 react/react-dom')
  internals.panelStore.open('rule')
  const panelHtml = renderToString(React.createElement(internals.tabs.ControlCenterPanel))
  assert.ok(panelHtml.includes('控制中心'))
  assert.ok(panelHtml.includes('规则'))
  assert.ok(panelHtml.includes('MCP 服务器'))
  internals.panelStore.close()
})

test('真实 React：优化按钮在开关关闭时返回 null，开关开启时渲染', async (t) => {
  if (!ready) return t.skip('缺少 profile 里的 react/react-dom')
  const { OptimizeButton, flagsStore } = internals.composer
  const props = { sessionId: 's1', useInput: (select) => select({ draft: '写个脚本' }), inputActions: { setDraft: () => {} } }
  flagsStore.set({ optimize: { enabled: false, available: true } })
  assert.equal(OptimizeButton(props), null)
  flagsStore.set({ optimize: { enabled: true, available: true } })
  const html = renderToString(React.createElement(OptimizeButton, props))
  assert.ok(html.includes('优化'))
})

/**
 * 客户端 bundle 冒烟测试：用假的 react / primitives 把 `lib/client.js` 真跑一遍。
 *
 * 精简后客户端只有「规则 + MCP」两页与会话「规则」视图。三关：
 * 1. bundle 能加载、`apply/inject` 导出正确；
 * 2. `apply(ctx)` 能注册侧边栏入口、整页与会话规则视图；
 * 3. 每个标签页在真实形状的 state 下都能渲染出元素树（不抛错、无 undefined 组件）。
 */

import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const BUNDLE = join(HERE, '..', 'lib', 'client.js')

/** 依次供给 `useState` 的种子值（用完之后回落到组件自己的初始值）。 */
let stateQueue = []

/** 假的 `document.createElement` 造出来的节点。 */
const createdNodes = []

/** 极小的元素构造器：直接执行函数组件，用于把整棵树走一遍。 */
function createElement(type, props, ...children) {
  if (type === undefined || type === null) throw new Error('createElement 收到了未定义的组件（拼写错误或未导出）')
  const merged = { ...(props ?? {}) }
  if (children.length === 1) merged.children = children[0]
  else if (children.length > 1) merged.children = children
  if (typeof type === 'function') return type(merged)
  return { type, props: merged }
}

/** react 钩子的最小替身。 */
const reactStub = {
  Fragment: 'fragment',
  createElement,
  useState: (initial) => {
    if (stateQueue.length > 0) return [stateQueue.shift(), () => {}]
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useEffect: () => {},
  useLayoutEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (initial) => ({ current: initial ?? null }),
  useMemo: (fn) => fn(),
  Component: class {},
  createContext: (defaultValue) => ({ __defaultValue: defaultValue }),
  useContext: (context) => (context === null || context === undefined ? null : (context.__defaultValue ?? null)),
}

/** primitives 的最小替身：任何组件都渲染成它的 children。 */
const primitivesStub = new Proxy(
  {},
  {
    get: (_target, key) => {
      if (typeof key === 'symbol') return undefined
      return function Primitive(props) {
        return { type: 'div', props: props ?? {}, children: props?.children ?? [] }
      }
    },
  },
)

/** 假的宿主模块表。 */
function fakeRequire(id) {
  if (id === 'react') return reactStub
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
  throw new Error(`客户端 bundle 只应 require 宿主提供的模块，实际请求了 ${id}`)
}

/** 加载 bundle 并返回它的导出。 */
async function loadBundle() {
  const source = await readFile(BUNDLE, 'utf8')
  let registration
  createdNodes.length = 0
  const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  define('window', { __ModuleLoader__: { load: (options) => { registration = options } } })
  define('document', {
    getElementById: () => null,
    createElement: () => {
      const node = { style: { cssText: '' }, dataset: {}, appendChild() {}, remove() {} }
      createdNodes.push(node)
      return node
    },
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
  })
  define('navigator', { userAgent: 'node-test' })
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'navigator', source)(globalThis.window, globalThis.document, globalThis.navigator)
  assert.ok(registration !== undefined, 'bundle 没有调用 window.__ModuleLoader__.load')
  assert.equal(registration.id, 'z-dsh-control-center')
  return registration.factory(fakeRequire)
}

/** 一份形状与 host `/state` 一致的假状态。 */
function fixtureState(overrides = {}) {
  return {
    root: 'C:\\Users\\me\\.dsh',
    paths: {
      rules: 'C:\\Users\\me\\.dsh\\rules',
      mcp: 'C:\\Users\\me\\.dsh\\mcp.json',
      config: 'C:\\Users\\me\\.dsh\\z-dsh-control-center',
      settingsFile: 'C:\\Users\\me\\.dsh\\z-dsh-control-center\\settings.json',
    },
    budget: { rules: 32768 },
    rules: {
      items: [
        { file: 'a.md', path: 'C:\\r\\a.md', name: '规则甲', description: '描述', mode: 'always', enabled: true, bytes: 120 },
        { file: 'b.md', path: 'C:\\r\\b.md', name: '规则乙', description: '', mode: 'ondemand', enabled: false, bytes: 0, error: '文件损坏' },
      ],
      activeCount: 1,
      alwaysCount: 1,
      ondemandCount: 0,
      injectBytes: 1024,
    },
    project: {
      workspace: 'D:\\Code\\Demo',
      dir: 'D:\\Code\\Demo\\.dsh\\rules',
      items: [{ file: 'p.md', path: 'D:\\Code\\Demo\\.dsh\\rules\\p.md', name: '项目规则甲', description: 'd', mode: 'always', enabled: true, bytes: 30 }],
      activeCount: 1,
      injectBytes: 300,
    },
    mcp: {
      items: [
        { name: 'playwright', enabled: true, transport: 'stdio', command: 'npx', args: ['-y', 'x'], env: {}, status: { state: 'mounted' } },
        { name: 'remote', enabled: false, transport: 'streamable-http', url: 'http://x/mcp', headers: {}, status: { state: 'error', error: '连不上' } },
      ],
      error: null,
      syncError: null,
      legacy: [],
    },
    settings: {
      rules: { approval: 'ask', allowedWorkspaces: [] },
    },
    ...overrides,
  }
}

test('客户端 bundle：能加载、导出 apply/inject，且只 require 宿主模块', async () => {
  const exports = await loadBundle()
  assert.equal(typeof exports.apply, 'function')
  // 精简后注入面只剩 `slots`（插槽注册）。
  assert.deepEqual(exports.inject, ['slots'])
})

test('客户端 bundle：样式里的触屏与「减少动效」适配仍在', async () => {
  const source = await readFile(BUNDLE, 'utf8')
  assert.match(source, /@media \(pointer:coarse\)/)
  assert.match(source, /@media \(hover:hover\)/)
  assert.match(source, /@media \(prefers-reduced-motion:reduce\)/)
})

test('客户端 bundle：apply 注册侧边栏入口、整页与会话规则视图', async () => {
  const exports = await loadBundle()
  const registered = []
  const pending = []
  const slots = {
    inject: (name, run) => pending.push([name, run]),
    register: (options, component) => {
      registered.push({ options, component })
      return () => {}
    },
  }
  const ctx = {
    slots,
    inject: (deps, run) => run(ctx),
    effect: () => () => {},
  }
  exports.apply(ctx)
  for (const [, run] of pending) run()
  const names = [...new Set(registered.map((item) => item.options.name))].sort()
  assert.deepEqual(names, [
    'conversation.input.overlay',
    'conversation.input.right',
    'conversation.view',
    'shell.overlay',
    'sidebar.footer.action',
  ])
  // 会话视图排在「对话」(0) 与「轨迹」(10) 之间。
  const view = registered.find((item) => item.options.name === 'conversation.view')
  assert.equal(view.options.id, 'z-dsh-control-center-rules')
  assert.equal(view.options.priority, 5)
  assert.equal(view.options.label(), '规则')

  const style = createdNodes.find((node) => node.id === 'z-dsh-control-center-style')
  assert.ok(style !== undefined, 'apply 必须注入样式表')
  assert.equal(typeof style.textContent, 'string')
  assert.ok(style.textContent.length > 4096, `样式表太短（${style.textContent.length} 字节）`)
  assert.match(style.textContent, /--dcc-accent/)
  assert.match(style.textContent, /@media \(pointer:coarse\)/)
})

test('客户端 bundle：规则页与 MCP 页在真实形状的 state 下都能渲染', async () => {
  const exports = await loadBundle()
  const tabs = exports.__internals.tabs
  const state = fixtureState()
  const act = { run: async () => ({ ok: false }), refresh: async () => {}, report: () => {}, flash: () => {} }
  const pages = {
    RulesSection: () => RulesSectionProbe(tabs.RulesSection, state, act),
    McpTab: () => tabs.McpTab({ state, act, busy: false, error: null }),
  }
  for (const [name, render] of Object.entries(pages)) {
    stateQueue = []
    const tree = render()
    assert.ok(tree !== undefined && tree !== null, `${name} 渲染为空`)
  }
})

/** 规则页要显式给 scope/workspace（全局与项目两种都要能渲染）。 */
function RulesSectionProbe(RulesSection, state, act) {
  return createElement(
    'div',
    null,
    createElement(RulesSection, { state, act, busy: false, error: null, scope: 'global', workspace: '' }),
    createElement(RulesSection, { state, act, busy: false, error: null, scope: 'project', workspace: 'D:\\Code\\Demo' }),
  )
}

test('客户端 bundle：旧 host 的 state（缺 project 分区）也能渲染，不白屏', async () => {
  const exports = await loadBundle()
  const tabs = exports.__internals.tabs
  // 走真实路径（fetchState → withDefaults → 渲染），而不是把补齐后的对象直接塞进去。
  const legacy = { root: 'C:\\x', paths: {}, budget: { rules: 32768 }, rules: { items: [] }, mcp: { items: [] } }
  const normalized = exports.__internals.withDefaults(legacy)
  assert.equal(normalized.project, null)
  assert.deepEqual(normalized.settings.rules.allowedWorkspaces, [])
  const act = { run: async () => ({ ok: false }), refresh: async () => {}, report: () => {}, flash: () => {} }
  stateQueue = []
  assert.ok(tabs.McpTab({ state: normalized, act, busy: false, error: null }) !== null)
})

test('客户端 bundle：面板关闭时不渲染，打开后渲染页头与标签栏', async () => {
  const exports = await loadBundle()
  const { panelStore, tabs } = exports.__internals
  stateQueue = []
  assert.equal(tabs.ControlCenterPanel({}), null, '面板关闭时整页不该出现')
  panelStore.open('rule')
  stateQueue = []
  const tree = tabs.ControlCenterPanel({})
  assert.ok(tree !== undefined && tree !== null)
  const pad = tree.props.children[0]
  assert.equal(pad.props.className, 'dcc-padlines')
  assert.equal(pad.props.children.length, 2, '顶部必须是两条空行')
  stateQueue = []
  const wideEntry = tabs.ControlCenterEntry({ wide: true })
  assert.ok(wideEntry !== null)
  assert.equal(wideEntry.props.className, 'dcc-sideentry-row')
  assert.equal(wideEntry.props.children.props.className, 'dcc-sideentry')
  assert.equal(
    tabs.ControlCenterEntry({ wide: false }).props.className,
    'dcc-sideentry-row dcc-sideentry-railrow',
  )
  panelStore.close()
})

test('客户端 bundle：只认领控制中心自己的提问卡（别人的卡片一个字节都不动）', async () => {
  const exports = await loadBundle()
  const { watchRuleAskCards } = exports.__internals.dom
  assert.equal(typeof watchRuleAskCards, 'function')

  const card = (text) => ({
    attrs: {},
    textContent: text,
    getAttribute(key) {
      return this.attrs[key]
    },
    setAttribute(key, value) {
      this.attrs[key] = value
    },
  })
  const mine = card('控制中心：AI 想写入规则「规则甲」是否允许 AI 写入规则「规则甲」？')
  const theirs = card('是否继续？允许一次 拒绝')
  const frames = [mine, theirs]
  const observers = []

  const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  define('MutationObserver', class {
    constructor(run) {
      this.run = run
      observers.push(this)
    }
    observe(target) {
      this.target = target
    }
  })
  globalThis.document.querySelectorAll = (selector) => {
    assert.equal(selector, '[data-question-key]', '认领只看平台提问卡的根节点属性')
    return frames
  }

  watchRuleAskCards()
  assert.equal(mine.attrs['data-dcc-rule-ask'], '1', '插件的卡片要打上淡黄标记')
  assert.equal(theirs.attrs['data-dcc-rule-ask'], undefined, '别人的卡片不该被碰')
  assert.equal(observers.length, 1, '卡片是后来才渲染的，必须挂着观察者')

  const later = card('控制中心：AI 想删除规则「x.md」')
  frames.push(later)
  observers[0].run()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(later.attrs['data-dcc-rule-ask'], '1')
  assert.equal(mine.attrs['data-dcc-rule-ask'], '1', '已经认领过的不再重复处理')
})

test('客户端 bundle：优化按钮在开关关闭时返回空，开启时渲染按钮与撤销', async () => {
  const exports = await loadBundle()
  const { OptimizeButton, ComposerVeil, canUndoOptimize, flagsStore } = exports.__internals.composer
  assert.equal(typeof OptimizeButton, 'function')
  assert.equal(typeof ComposerVeil, 'function')

  const props = { sessionId: 's1', useInput: (select) => select({ draft: '写个脚本' }), inputActions: { setDraft: () => {} } }
  // 开关还没拉到（flags 为 null）→ 不渲染。
  flagsStore.set(null)
  stateQueue = []
  assert.equal(OptimizeButton(props), null)
  // 开关关闭 → 不渲染。
  flagsStore.set({ optimize: { enabled: false, available: true } })
  stateQueue = []
  assert.equal(OptimizeButton(props), null)
  // 开关开启 → 渲染按钮。
  flagsStore.set({ optimize: { enabled: true, available: true } })
  stateQueue = []
  assert.ok(OptimizeButton(props) !== null)
  // 遮罩组件永远渲染一个隐藏锚点（它只负责挂 class）。
  assert.ok(ComposerVeil({ sessionId: 's1' }) !== undefined)

  // 撤销只在「刚优化完且草稿非空」时可用。
  assert.equal(canUndoOptimize({ kind: 'done' }, '优化后的'), true)
  assert.equal(canUndoOptimize({ kind: 'done' }, ''), false, '草稿被清空（发送后）不该再显示撤销')
  assert.equal(canUndoOptimize({ kind: 'idle' }, 'x'), false)
})

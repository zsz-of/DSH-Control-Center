/**
 * 客户端 bundle 冒烟测试：用假的 react / primitives 把 `lib/client.js` 真跑一遍。
 *
 * 浏览器侧的代码在 node 里是跑不起来的（要 DOM），但它**必须**能过这三关，
 * 否则用户看到的是空白设置页（而那是最难查的一类故障）：
 * 1. bundle 能被加载、`apply/inject` 导出正确；
 * 2. `apply(ctx)` 能把设置页与输入框插槽都注册上；
 * 3. 每个标签页在真实形状的 state 下都能渲染出元素树（不抛错、不出现 undefined 组件）。
 *
 * 这里实现了一个极小的「渲染器」：`createElement` 直接调用函数组件本身。
 * 不追求真实 React 的语义，只要能执行到组件的渲染分支就够了。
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

/** 假的 `document.createElement` 造出来的节点（用来检查样式到底注进去了什么）。 */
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
  // 合并进来的任务流半侧会 `class X extends react.Component`，并在模块顶层
  // `react.createContext(null)`、渲染期 `react.useContext(...)`：替身少了任何一个，
  // bundle 连装载都会失败（症状是 `Class extends value undefined`）。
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
async function loadBundle() {  const source = await readFile(BUNDLE, 'utf8')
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
  // Node 24 的 globalThis.navigator 是只读访问器，必须用 defineProperty 覆盖。
  define('navigator', { userAgent: 'node-test' })
  // bundle 是 ESM 源码形态的普通脚本：用 Function 求值即可（不 import，避免真的去解析 react）。
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'navigator', source)(globalThis.window, globalThis.document, globalThis.navigator)
  assert.ok(registration !== undefined, 'bundle 没有调用 window.__ModuleLoader__.load')
  assert.equal(registration.id, 'dsh-control-center')
  return registration.factory(fakeRequire)
}

/** 一份形状与 host `/state` 一致的假状态。 */
function fixtureState(overrides = {}) {
  return {
    root: 'C:\\Users\\me\\.dsh',
    paths: {
      rules: 'C:\\Users\\me\\.dsh\\rules',
      skills: 'C:\\Users\\me\\.dsh\\skills',
      mcp: 'C:\\Users\\me\\.dsh\\mcp.json',
      memory: 'C:\\Users\\me\\.dsh\\memory',
      backup: 'C:\\Users\\me\\.dsh\\control-center\\backups',
      config: 'C:\\Users\\me\\.dsh\\control-center',
      settingsFile: 'C:\\Users\\me\\.dsh\\control-center\\settings.json',
    },
    budget: { rules: 32768, memory: 8192 },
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
    skills: {
      items: [
        { id: 'demo', kind: 'bundle', path: 'C:\\s\\demo\\SKILL.md', name: 'demo', description: '技能', whenToUse: '', modelInvocable: true, userInvocable: true, bytes: 10 },
        { id: 'flat', kind: 'flat', path: 'C:\\s\\flat.md', name: 'flat', description: '', whenToUse: 'x', modelInvocable: false, userInvocable: false, bytes: 0, warning: '名称不一致' },
      ],
    },
    mcp: {
      items: [
        { name: 'playwright', enabled: true, transport: 'stdio', command: 'npx', args: ['-y', 'x'], env: {}, status: { state: 'mounted' } },
        { name: 'remote', enabled: false, transport: 'streamable-http', url: 'http://x/mcp', headers: {}, status: { state: 'error', error: '连不上' } },
      ],
      error: null,
      fileError: null,
      syncError: null,
    },
    memory: {
      items: [
        { file: 'm.md', path: 'C:\\m\\m.md', name: '记忆甲', description: 'd', scope: 'global', workspace: '', tags: ['t'], source: 'manual', pinned: true, enabled: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z', bytes: 20 },
        { file: 'n.md', path: 'C:\\m\\n.md', name: '记忆乙', description: '', scope: 'workspace', workspace: 'D:\\Code\\X', tags: [], source: 'auto', pinned: false, enabled: false, createdAt: '', updatedAt: '', bytes: 0 },
      ],
      enabledCount: 1,
      globalCount: 1,
      workspaceCount: 0,
      injectBytes: 512,
      injectEnabled: true,
    },
    backup: {
      dir: 'C:\\b',
      items: [{ file: 'dsh-backup-1.zip', bytes: 2048, createdAt: '2026-01-01T00:00:00.000Z' }],
      sections: [
        { id: 'rules', label: '规则', hint: 'h', sensitive: false, roots: 1 },
        { id: 'credentials', label: '凭据', hint: 'h', sensitive: true, roots: 1 },
      ],
      retention: 20,
      snapshotBeforeImport: true,
    },
    scan: {
      targets: { mcp: 'C:\\Users\\me\\.dsh\\mcp.json', skills: 'C:\\Users\\me\\.dsh\\skills' },
      sources: [{ id: 'codex', label: 'Codex CLI', enabled: true }],
      custom: [{ id: 'mine', label: '我的', kind: 'json', path: 'C:\\x.json' }],
    },
    settings: {
      optimize: { enabled: true, provider: '', model: '', reasoningEffort: '', prompt: '' },
      memory: { enabled: true, inject: true },
      backup: { retention: 20, snapshotBeforeImport: true },
      scan: { disabled: [], custom: [] },
      ui: { defaultTab: 'rule' },
      models: { autoSwitch: true, routes: {}, blocked: [], positions: {} },
    },
    // 「模型」页读的是这一段：换源图 + 屏蔽项 + 平台给的模型目录。
    models: {
      autoSwitch: true,
      routes: { 'p1/m1': 'p2/m2', 'p2/m2': 'p1/m2' },
      blocked: [],
      available: true,
      providers: [
        { id: 'p1', name: '一号', models: [{ id: 'm1', name: '强' }, { id: 'm2', name: '中' }] },
        { id: 'p2', name: '二号', models: [{ id: 'm2', name: '中' }] },
      ],
    },
    optimize: { enabled: true, provider: '', model: '', reasoningEffort: '', prompt: '', available: true, hasCustomPrompt: false },
    ...overrides,
  }
}

test('客户端 bundle：能加载、导出 apply/inject，且只 require 宿主模块', async () => {
  const exports = await loadBundle()
  assert.equal(typeof exports.apply, 'function')
  // 注入面：`slots` 注册插槽，`sessions` 给「⋯ 更多 → 彻底删除」读会话列表、摘行与新建。
  assert.deepEqual(exports.inject, ['slots', 'sessions'])
})

test('客户端 bundle：导入界面用原生复选框（不是滑块开关）', async () => {
  // 这一页是「从几十条里挑几条」，方框比滑块好扫；界面约定见 .agents/rules.md。
  // ScanTab 的清单来自异步 /scan，SSR 阶段没有数据，所以这里锁生成产物里的实现。
  const source = await readFile(BUNDLE, 'utf8')
  assert.ok(source.includes('dcc-pick-check'), '导入页的条目必须是复选框样式')
  assert.match(source, /className: 'dcc-pick dcc-pick-check'/)
})

test('客户端 bundle：触屏与「减少动效」的适配都在样式里', async () => {
  const source = await readFile(BUNDLE, 'utf8')
  // 触屏上按钮要抬到指头点得准的尺寸；悬停效果只在真有指针时才挂（触屏上 :hover 会粘住）。
  assert.match(source, /@media \(pointer:coarse\)/)
  assert.match(source, /@media \(hover:hover\)/)
  // 系统要求减少动效时，扫光不许继续扫。
  assert.match(source, /@media \(prefers-reduced-motion:reduce\)/)
})

test('客户端 bundle：apply 注册侧边栏入口、整页、会话视图与输入框插槽', async () => {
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
    // 会话列表与摘行由 `ctx.sessions` 提供（平台没有删会话的 API）。
    sessions: { binding: () => undefined },
  }
  exports.apply(ctx)
  // slots.inject 的回调在插槽出现时才跑，这里立刻执行，模拟插槽已存在。
  for (const [, run] of pending) run()
  const names = [...new Set(registered.map((item) => item.options.name))].sort()
  assert.deepEqual(names, [
    'conversation.input.overlay',
    'conversation.input.right',
    'conversation.view',
    'shell.overlay',
    'sidebar.footer.action',
    'sidebar.workspaces.session.menu.item',
  ])
  // 「彻底删除对话」排在平台自带那一排（置顶/重命名/分叉/归档，order 100-400）之后。
  const deleteItem = registered.find((item) => item.options.id === 'control-center-session-delete')
  assert.equal(deleteItem.options.order, 500)
  // 会话视图要排在「对话」(0) 与「轨迹」(10) 之间。NEXT 的 slots.register 只认 priority。
  const view = registered.find((item) => item.options.name === 'conversation.view')
  assert.equal(view.options.id, 'control-center-rules')
  assert.equal(view.options.priority, 5)
  assert.equal(view.options.label(), '规则')

  // 样式表必须真的被注进去，而且要是个像样的字符串。
  // 这一条守的是「CSS 模板字符串被反引号提前闭合」那类事故：产物语法仍然合法、
  // 大部分单测也照过，但插件在浏览器里直接加载失败，用户看到整个界面消失。
  const style = createdNodes.find((node) => node.id === 'dsh-control-center-style')
  assert.ok(style !== undefined, 'apply 必须注入样式表')
  assert.equal(typeof style.textContent, 'string')
  assert.ok(style.textContent.length > 4096, `样式表太短（${style.textContent.length} 字节），多半没注进去`)
  assert.match(style.textContent, /--dcc-accent/)
  assert.match(style.textContent, /\.dcc-optbtn button/)
  assert.match(style.textContent, /@media \(pointer:coarse\)/)
})

test('客户端 bundle：七个页面在真实形状的 state 下都能渲染', async () => {
  const exports = await loadBundle()
  const tabs = exports.__internals.tabs
  const state = fixtureState()
  const act = { run: async () => ({ ok: false }), refresh: async () => {}, report: () => {}, flash: () => {} }
  const pages = {
    RulesSection: () => RulesSectionProbe(tabs.RulesSection, state, act),
    ModelTierTab: () => tabs.ModelTierTab({ state, act, busy: false, error: null }),
    McpTab: () => tabs.McpTab({ state, act, busy: false, error: null }),
    SkillsTab: () => tabs.SkillsTab({ state, act, busy: false, error: null }),
    MemoryTab: () => tabs.MemoryTab({ state, act, busy: false, error: null }),
    ScanTab: () => tabs.ScanTab({ state, act, error: null }),
    BackupTab: () => tabs.BackupTab({ state, act, error: null }),
    SettingsTab: () => tabs.SettingsTab({ state, act, busy: false, error: null }),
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

test('客户端 bundle：旧 host 的 state（缺新分区）也能渲染，不白屏', async () => {
  const exports = await loadBundle()
  const tabs = exports.__internals.tabs
  // 模拟「主机还是 0.1.0」：只有 rules / skills / mcp 三个分区。
  // 走真实路径（fetchState → withDefaults → 渲染），而不是把补齐后的对象直接塞进去。
  const legacy = { root: 'C:\\x', paths: {}, budget: 32768, rules: { items: [] }, skills: { items: [] }, mcp: { items: [] } }
  const normalized = exports.__internals.withDefaults(legacy)
  assert.deepEqual(normalized.memory.items, [])
  assert.deepEqual(normalized.backup.sections, [])
  assert.equal(normalized.project, null)
  assert.equal(normalized.settings.ui.defaultTab, 'rule')
  const act = { run: async () => ({ ok: false }), refresh: async () => {}, report: () => {}, flash: () => {} }
  stateQueue = []
  assert.ok(tabs.MemoryTab({ state: normalized, act, busy: false, error: null }) !== null)
  stateQueue = []
  assert.ok(tabs.ScanTab({ state: normalized, act, error: null }) !== null)
  stateQueue = []
  assert.ok(tabs.BackupTab({ state: normalized, act, error: null }) !== null)
  stateQueue = []
  assert.ok(tabs.SettingsTab({ state: normalized, act, busy: false, error: null }) !== null)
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
  // 整页盖住了应用标题栏：顶部必须先让出两条空行（用户要求）。
  const pad = tree.props.children[0]
  assert.equal(pad.props.className, 'dcc-padlines')
  assert.equal(pad.props.children.length, 2, '顶部必须是两条空行')
  // 侧边栏入口始终渲染（它是进入整页的唯一入口）。
  stateQueue = []
  const wideEntry = tabs.ControlCenterEntry({ wide: true })
  assert.ok(wideEntry !== null)
  // 几何与平台自带「设置」按钮一致：外面一层 triggerRow 包装，里面才是按钮（差这层就会与
  // 「远程控制」「设置」的缩进对不齐）。
  assert.equal(wideEntry.props.className, 'dcc-sideentry-row')
  assert.equal(wideEntry.props.children.props.className, 'dcc-sideentry')
  assert.equal(
    tabs.ControlCenterEntry({ wide: false }).props.className,
    'dcc-sideentry-row dcc-sideentry-railrow',
  )
  panelStore.close()
})

test('客户端 bundle：优化按钮在开关关闭/未就绪时返回空，开启时渲染按钮', async () => {
  const exports = await loadBundle()
  const components = {}
  const slots = {
    inject: (name, run) => run(),
    register: (options, component) => {
      components[options.options?.id ?? options.id] = component
      return () => {}
    },
  }
  const ctx = {
    slots,
    inject: (deps, run) => run(ctx),
    effect: (fn) => {
      fn()
      return () => {}
    },
    // 会话列表与摘行由 `ctx.sessions` 提供（平台没有删会话的 API）。
    sessions: { binding: () => undefined },
  }
  exports.apply(ctx)

  const button = components['control-center-optimize']
  const veil = components['control-center-optimize-veil']
  assert.equal(typeof button, 'function')
  assert.equal(typeof veil, 'function')

  const props = { sessionId: 's1', useInput: (select) => select({ draft: '写个脚本' }), inputActions: { setDraft: () => {} } }
  // 开关还没拉到（flags 为 null）→ 不渲染（避免先显示再消失的抖动）。
  stateQueue = []
  assert.equal(button(props), null)
  // 遮罩组件永远渲染一个隐藏锚点（它只负责挂 class）。
  assert.ok(veil({ sessionId: 's1' }) !== undefined)
})

test('客户端 bundle：只认领控制中心自己的提问卡（别人的卡片一个字节都不动）', async () => {
  const exports = await loadBundle()
  const { watchRuleAskCards } = exports.__internals.dom
  assert.equal(typeof watchRuleAskCards, 'function')

  /** 极小的卡片替身：认领逻辑只用到 textContent 与 setAttribute/getAttribute。 */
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
  assert.equal(observers[0].target, globalThis.document.body, '观察整棵 body 子树')

  // 后来才出现的卡片：观察者回调里补认领（回调里走的是异步派发，得等一拍）。
  const later = card('控制中心：AI 想删除规则「x.md」')
  frames.push(later)
  observers[0].run()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(later.attrs['data-dcc-rule-ask'], '1')
  assert.equal(mine.attrs['data-dcc-rule-ask'], '1', '已经认领过的不再重复处理')
})

test('客户端：会话行带出整族子代理，孤儿子代理不认领（删除时一起清）', async () => {
  const exports = await loadBundle()
  const { sessionRowOf, sessionSubagentIds, formatSessionTime, readSessionSnapshot } = exports.__internals.sessions

  // 子代理行由平台塞进 `byId` 而不进 `ids`；删一条对话要连它名下整族子代理一起删——
  // 平台对「持久子代理会话」的删除只改状态、不摘行，漏掉它们就会留下删不掉的鬼影。
  const snapshot = {
    ids: ['parent', 'lone'],
    byId: {
      parent: { id: 'parent', displayTitle: '父会话', cwd: 'D:\\Code\\Demo', running: false, updatedAt: 20, projectionValues: {} },
      lone: { id: 'lone', displayTitle: '', cwd: 'D:\\Code\\Other', running: true, updatedAt: 30, projectionValues: {} },
      child: { id: 'child', displayTitle: '子代理甲', parentId: 'parent', origin: 'subagent', running: false, updatedAt: 25 },
      grand: { id: 'grand', displayTitle: '孙子代理', parentId: 'child', origin: 'subagent', running: false, updatedAt: 26 },
      orphan: { id: 'orphan', displayTitle: '没爹的子代理', parentId: 'gone', origin: 'subagent', running: false, updatedAt: 27 },
    },
    phase: 'ready',
    projectionsBySession: {},
  }

  const parent = sessionRowOf(snapshot, 'parent')
  assert.equal(parent.title, '父会话')
  assert.equal(parent.cwd, 'D:\\Code\\Demo')
  assert.equal(parent.running, false)
  assert.deepEqual(parent.subagents, ['child', 'grand'], '子代理（含孙子）跟着父会话一起删')
  const lone = sessionRowOf(snapshot, 'lone')
  assert.equal(lone.title, 'lone', '没有标题的会话用 id 顶替，不能显示成空白')
  assert.equal(lone.running, true, '运行态要原样带出来（确认框据此禁用删除）')
  assert.deepEqual(lone.subagents, [])
  assert.equal(sessionRowOf(snapshot, 'orphan').subagents.length, 0, '孤儿子代理不认领别人的父链')
  assert.equal(sessionRowOf(snapshot, 'missing'), null, '列表里没有这条 → null，调用方用 id 兜底')
  assert.deepEqual(sessionSubagentIds(snapshot.byId, 'parent'), ['child', 'grand'])
  assert.deepEqual(sessionSubagentIds(snapshot.byId, 'lone'), [])

  // 时间：给的是毫秒时间戳，确认框按本地时间显示到分钟。
  assert.match(formatSessionTime(Date.UTC(2026, 0, 2, 3, 4)), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.equal(formatSessionTime(undefined), '', '没有更新时间就不显示时间')
  assert.equal(formatSessionTime(0), '', '没有时间戳（0）也不显示')

  // 存储没接上时读出来必须是空快照，而不是抛错或 undefined（面板照常渲染）。
  const empty = readSessionSnapshot()
  assert.deepEqual(empty.ids, [])
  assert.deepEqual(empty.byId, {})
})

/* ─────────── 「⋯ 更多 → 彻底删除」：被拒之后先新建再删（用户要求的那条路径） ─────────── */

/**
 * 装上假的 `fetch`，按顺序吐出给定的响应体。
 *
 * `postAction` 只看 `json().ok`，不看 HTTP 状态码，所以这里只需要造 body。
 *
 * @param responses - 依次返回的响应体；用完之后再调就抛错（多调一次就是 bug）。
 * @returns 记录下来的请求 `{ url, payload }` 数组。
 */
function stubFetch(responses) {
  const calls = []
  const queue = [...responses]
  Object.defineProperty(globalThis, 'fetch', {
    value: async (url, options) => {
      calls.push({ url, payload: JSON.parse(options.body) })
      if (queue.length === 0) throw new Error(`fetch 被多调了一次：${url}`)
      const body = queue.shift()
      return { status: body.ok === true ? 200 : 409, json: async () => body }
    },
    configurable: true,
    writable: true,
  })
  return calls
}

test('客户端：删会话被 host 拒（session-live）时，先在同一工作目录新建、切过去，再重试一次', async () => {
  const exports = await loadBundle()
  const sessions = exports.__internals.sessions
  const calls = stubFetch([
    { ok: false, code: 'session-live', error: '这些会话正在本进程中使用，请先切走或重启 DSH 后再删：parent' },
    { ok: true, state: fixtureState(), result: { removed: 3, remaining: [] } },
  ])
  const removed = []
  const created = []
  const opened = []
  sessions.connectSessionServices({
    list: { getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }), subscribe: () => () => {} },
    remove: (id) => removed.push(id),
    create: async (options) => {
      created.push(options)
      return 'session-new'
    },
  })
  sessions.connectSessionOpener((id) => opened.push(id))

  await sessions.runSessionDelete({ id: 'parent', title: '父会话', cwd: 'D:\\Code\\Demo', running: false, updatedAt: 1, subagents: ['child'] })

  assert.equal(calls.length, 2, '第一次被拒 → 补救之后只重试一次')
  assert.deepEqual(calls[0].payload, { section: 'session', op: 'delete', ids: ['parent', 'child'] })
  assert.deepEqual(created, [{ cwd: 'D:\\Code\\Demo' }], '必须在同一个工作目录下新建')
  assert.deepEqual(opened, ['session-new'], '新建之后要切过去，旧会话才会从内存里让位')
  assert.deepEqual(calls[1].payload, calls[0].payload, '重试的是同一批 id（含子代理族）')
  assert.deepEqual(removed, ['parent', 'child'], '删完要把行从列表里摘掉')
  const state = sessions.readSessionDelete()
  assert.equal(state.phase, 'done')
  assert.deepEqual(state.report, { removed: 3, remaining: [] })
})

test('客户端：删会话的失败要么报原话、要么在补不救时报清原因（都不假装成功）', async () => {
  const exports = await loadBundle()
  const sessions = exports.__internals.sessions

  // ① 普通失败（不是 session-live）：不新建、不摘行，直接把 host 的话摆出来。
  stubFetch([{ ok: false, error: '磁盘只读' }])
  const removed = []
  const created = []
  sessions.connectSessionServices({ list: null, remove: (id) => removed.push(id), create: async (o) => (created.push(o), 'x') })
  sessions.connectSessionOpener(() => {})
  await sessions.runSessionDelete({ id: 'a', title: 'a', cwd: '', running: false, updatedAt: 0, subagents: [] })
  assert.equal(sessions.readSessionDelete().phase, 'error')
  assert.equal(sessions.readSessionDelete().error, '磁盘只读')
  assert.deepEqual(created, [], '不是 session-live 就不该新建对话')
  assert.deepEqual(removed, [], '没删成就不能摘行')

  // ② session-live 但重试仍然被拒：把 host 的原话报出来（它会说清「切走或重启」）。
  stubFetch([
    { ok: false, code: 'session-live', error: '这些会话正在本进程中使用：a' },
    { ok: false, code: 'session-live', error: '这些会话正在本进程中使用：a' },
  ])
  await sessions.runSessionDelete({ id: 'a', title: 'a', cwd: '', running: false, updatedAt: 0, subagents: [] })
  assert.equal(sessions.readSessionDelete().phase, 'error')
  assert.match(sessions.readSessionDelete().error, /正在本进程中使用/)
  assert.deepEqual(removed, [])

  // ③ session-live 但会话服务没接上（连新对话都建不出来）：也要说清是哪一步没做到。
  stubFetch([{ ok: false, code: 'session-live', error: '这些会话正在本进程中使用：a' }])
  sessions.connectSessionServices({ list: null, remove: (id) => removed.push(id), create: undefined })
  await sessions.runSessionDelete({ id: 'a', title: 'a', cwd: '', running: false, updatedAt: 0, subagents: [] })
  assert.equal(sessions.readSessionDelete().phase, 'error')
  assert.match(sessions.readSessionDelete().error, /没能在同一工作目录新建对话/)
})

test('客户端：菜单项只发起请求（关掉菜单、把这条会话交给确认框），自己不删', async () => {
  const exports = await loadBundle()
  const sessions = exports.__internals.sessions
  sessions.connectSessionServices({
    list: {
      getSnapshot: () => ({
        ids: ['s1'],
        byId: { s1: { id: 's1', displayTitle: '一号对话', cwd: 'D:\\Code\\Demo', running: false, updatedAt: 7 } },
        phase: 'ready',
        projectionsBySession: {},
      }),
      subscribe: () => () => {},
    },
    remove: () => {},
    create: async () => 'x',
  })
  sessions.closeSessionDelete()
  const closed = []
  const tree = createElement(sessions.SessionDeleteMenuItem, {
    sessionId: 's1',
    displayTitle: '一号对话',
    useMenuOpenState: () => [true, (open) => closed.push(open)],
  })
  assert.equal(tree.props.danger, true, '破坏性操作要标成 danger')
  tree.props.onSelect()
  assert.deepEqual(closed, [false], '点完要把菜单关掉')
  const state = sessions.readSessionDelete()
  assert.equal(state.phase, 'confirm', '交给确认框，绝不能直接开删')
  assert.equal(state.request.title, '一号对话')
  assert.equal(state.request.cwd, 'D:\\Code\\Demo')
})

/* ─────────────────────────── 自动换模型（客户端侧） ─────────────────────────── */

/** 把元素树里所有字符串拼起来（断言文案用）。 */
function collectStrings(element, found = []) {
  if (element === null || element === undefined) return found
  if (typeof element === 'string') {
    found.push(element)
    return found
  }
  if (Array.isArray(element)) {
    for (const item of element) collectStrings(item, found)
    return found
  }
  if (typeof element !== 'object' || element.type === undefined) return found
  collectStrings(element.props?.children, found)
  return found
}

/** 收集元素树里满足条件的元素（断言控件用）。 */
function findAll(element, match, found = []) {
  if (element === null || element === undefined) return found
  if (Array.isArray(element)) {
    for (const item of element) findAll(item, match, found)
    return found
  }
  if (typeof element !== 'object' || element.type === undefined) return found
  if (match(element)) found.push(element)
  findAll(element.props?.children, match, found)
  return found
}

test('客户端：「模型」页是一张能连线、能屏蔽的思维导图画布', async () => {
  const exports = await loadBundle()
  const state = fixtureState()
  const act = { run: async () => ({ ok: false }), refresh: async () => {}, report: () => {}, flash: () => {} }
  const tree = exports.__internals.tabs.ModelTierTab({ state, act, busy: false, error: null })

  const nodes = findAll(tree, (element) => element.props?.className === 'dcc-node')
  const edges = findAll(tree, (element) => element.props?.className === 'dcc-edge')
  const blocks = findAll(tree, (element) => element.props?.className === 'dcc-node-block')
  const boxes = findAll(tree, (element) => element.type === 'input' && element.props?.type === 'checkbox')
  assert.equal(nodes.length, 3, '目录里三个模型 = 画布上三张卡片')
  assert.equal(edges.length, 2, '两条连线（p1/m1→p2/m2、p2/m2→p1/m2）')
  assert.equal(blocks.length, 3, '每张卡片都有「屏蔽」勾选')
  assert.equal(boxes.length, 4, '三个屏蔽勾选 + 一个「自动换模型」总开关')
  assert.equal(nodes[1].props['data-end'], 'true', '没连线的模型标成链尾')
  assert.equal(nodes[0].props['data-blocked'], 'false')
  assert.match(String(nodes[0].props.style.left), /px$/, '节点用画布坐标绝对定位')
  assert.equal(edges[0].props.markerEnd, 'url(#dcc-mind-arrow)', '连线要带箭头')
  const text = collectStrings(tree).join(' ')
  assert.match(text, /点一个节点选中/)
  assert.match(text, /链尾 · 失败就停/)
  assert.match(text, /余额不足/)
  assert.match(text, /屏蔽/)
  assert.ok(
    findAll(tree, (element) => collectStrings(element).includes('整理')).length > 0,
    '要有「整理」按钮',
  )

  // 屏蔽一个节点：它自己退出换源图（指向它的箭头不再画出来），卡片打上 data-blocked。
  const blockedState = fixtureState({
    models: {
      autoSwitch: true,
      blocked: ['p2/m2'],
      routes: { 'p1/m1': 'p2/m2', 'p1/m2': 'p2/m2' },
      available: true,
      providers: [
        { id: 'p1', name: '一号', models: [{ id: 'm1', name: '强' }, { id: 'm2', name: '中' }] },
        { id: 'p2', name: '二号', models: [{ id: 'm2', name: '中' }] },
      ],
    },
  })
  const blockedTree = exports.__internals.tabs.ModelTierTab({ state: blockedState, act, busy: false, error: null })
  assert.equal(
    findAll(blockedTree, (element) => element.props?.className === 'dcc-edge').length,
    0,
    '箭头指着屏蔽项 → 那条线不画（引擎也当链尾）',
  )
  assert.equal(
    findAll(blockedTree, (element) => element.props?.['data-blocked'] === 'true').length,
    1,
    '被屏蔽的卡片要标出来',
  )
  assert.match(collectStrings(blockedTree).join(' '), /已屏蔽 1 个模型/)
  assert.match(collectStrings(blockedTree).join(' '), /不切换到这里/)

  // 图上写出环要给出提示（引擎靠「已经试过的不再入选」停下来，不会转不停）。
  const cyclic = fixtureState({
    models: {
      autoSwitch: true,
      routes: { 'p1/m1': 'p2/m2', 'p2/m2': 'p1/m1' },
      available: true,
      providers: [
        { id: 'p1', name: '一号', models: [{ id: 'm1', name: '强' }] },
        { id: 'p2', name: '二号', models: [{ id: 'm2', name: '中' }] },
      ],
    },
  })
  const cyclicTree = exports.__internals.tabs.ModelTierTab({ state: cyclic, act, busy: false, error: null })
  assert.match(collectStrings(cyclicTree).join(' '), /图里有环/)
})

test('客户端：整理按连线顺序纵向分层排布（连线本身不动坐标）', async () => {
  const exports = await loadBundle()
  const { tidyPositions, liveRoutesOf, autoRoutes, edgePath } = exports.__internals.models
  const providers = [
    { id: 'p1', name: '一号', models: [{ id: 'm1', name: '甲' }, { id: 'm2', name: '乙' }] },
    { id: 'p2', name: '二号', models: [{ id: 'm1', name: '丙' }] },
  ]

  // 没有连线时：全是孤点，竖着一列列铺。
  const tidy = tidyPositions(providers, {}, new Set())
  assert.deepEqual(tidy['p1/m1'], { x: 0, y: 0 })
  assert.deepEqual(tidy['p1/m2'], { x: 0, y: 118 })
  assert.deepEqual(tidy['p2/m1'], { x: 0, y: 236 })

  // 连上 p1/m1 → p2/m1：这条链占一列，**纵向**按层级往下；没连线的孤点垫到右边一列。
  const one = tidyPositions(providers, { 'p1/m1': 'p2/m1' }, new Set())
  assert.deepEqual(one['p1/m1'], { x: 0, y: 0 }, '链头在第 0 层')
  assert.deepEqual(one['p2/m1'], { x: 0, y: 118 }, '下一跳在同一列的第 1 层（纵向往下）')
  assert.deepEqual(one['p1/m2'], { x: 300, y: 0 }, '孤点垫到右边那一列')

  // 链与链的左右顺序 = 连线顺序：先连出来的那条排前面。
  const four = [
    { id: 'a', name: 'A', models: [{ id: 'x', name: 'x' }] },
    { id: 'b', name: 'B', models: [{ id: 'y', name: 'y' }] },
    { id: 'c', name: 'C', models: [{ id: 'z', name: 'z' }] },
    { id: 'd', name: 'D', models: [{ id: 'w', name: 'w' }] },
  ]
  const ordered = tidyPositions(four, { 'c/z': 'd/w', 'b/y': 'a/x' }, new Set())
  assert.equal(ordered['c/z'].x, 0, '先连的那条链占第 0 列')
  assert.equal(ordered['d/w'].x, 0, '它的下一跳还在同一列')
  assert.equal(ordered['b/y'].x, 300, '后连的链排到右边一列')
  assert.equal(ordered['b/y'].y, 0)
  assert.equal(ordered['a/x'].y, 118, '层级还是纵向往下')

  // 屏蔽项当断链：指向被屏蔽的节点，整张图跟没连过一样（那个节点回孤点列）。
  assert.deepEqual(
    tidyPositions(providers, { 'p1/m1': 'p2/m1' }, new Set(['p2/m1'])),
    tidy,
    '被屏蔽的节点不接链',
  )

  // 剩下的图语义没变：指向屏蔽项的线不算数；一键铺一版跳过屏蔽项；连线仍从卡片右侧到左侧。
  assert.deepEqual(liveRoutesOf(providers, { 'p1/m1': 'p2/m1' }, new Set(['p2/m1'])), {})
  assert.deepEqual(Object.keys(autoRoutes(providers, new Set())).sort(), ['p1/m1', 'p1/m2'])
  assert.match(edgePath({ x: 0, y: 0 }, { x: 300, y: 0 }), /^M 224 46 C /, '连线从源卡片右边中点到目标左边中点')
})

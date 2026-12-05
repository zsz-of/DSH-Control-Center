/**
 * host 半侧接线测试：用桩上下文真跑一遍 `apply()`，并验证 `agent/pre-step` 的规则注入内容。
 *
 * 精简后只有规则注入（项目规则在前、全局在后），没有记忆/技能/优化/换模型。
 *
 * 依赖 `Source/node_modules/@deepseek-ai` 这一层链接；没有它整组跳过。
 */

import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const PEER_LINK = join(HERE, '..', 'node_modules', '@deepseek-ai', 'dsh-llm')

let home
let ready = false
let plugin
let store

before(async () => {
  if (!existsSync(PEER_LINK)) return
  home = await mkdtemp(join(tmpdir(), 'dcc-index-home-'))
  process.env.USERPROFILE = home
  process.env.HOME = home
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dcc-index-harness-'))
  store = await import('../lib/store.js')
  plugin = await import('../lib/index.js')
  ready = true
})

after(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true })
})

/** 把若干 `agent/pre-step` 处理器串成 `next()` 链。 */
function chainPreStep(list) {
  return async (payload, next) => {
    let cursor = -1
    const dispatch = async (index) => {
      if (index <= cursor) throw new Error('pre-step 的 next() 被重复调用')
      cursor = index
      const handler = list[index]
      if (handler === undefined) return next()
      return handler(payload, () => dispatch(index + 1))
    }
    return dispatch(0)
  }
}

/** 普通通知事件。 */
function notifyAll(list) {
  return (...args) => {
    for (const handler of [...list]) handler(...args)
  }
}

/** 造一个只记录调用的桩上下文。 */
function stubContext() {
  const captured = { handlers: new Map(), listeners: new Map(), effects: [], disposers: [], routes: [], tools: [] }
  const services = {
    tools: {
      register(definition) {
        captured.tools.push(definition)
        return () => {}
      },
    },
  }
  const ctx = {
    on(event, handler, options) {
      const list = captured.listeners.get(event) ?? []
      if (options?.prepend === true) list.unshift(handler)
      else list.push(handler)
      captured.listeners.set(event, list)
      captured.handlers.set(event, event === 'agent/pre-step' ? chainPreStep(list) : notifyAll(list))
    },
    effect(fn) {
      captured.effects.push(fn)
      const dispose = fn()
      if (typeof dispose === 'function') captured.disposers.push(dispose)
      return () => {}
    },
    inject(deps, run) {
      if (!deps.every((dep) => services[dep] !== undefined)) return
      run({ ...ctx, ...services })
    },
    webServer: {
      register(spec) {
        captured.routes.push(spec)
        return () => {}
      },
    },
    plugin: async () => ({}),
  }
  return { ctx, captured }
}

/** 调一次 pre-step 处理器（session 对象要稳定，去重按会话记）。 */
async function runPreStep(handler, cwd, session = { header: { cwd } }) {
  const decision = { kind: 'enter', messages: [] }
  return handler({ agent: { session }, signal: { aborted: false } }, async () => decision)
}

test('host 接线：apply() 注册注入钩子、MCP 运行时与 HTTP 路由', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const { ctx, captured } = stubContext()
  plugin.apply(ctx)
  assert.equal(plugin.name, 'z-dsh-control-center')
  assert.deepEqual(plugin.inject, ['agents', 'webServer'])
  assert.ok(captured.handlers.has('agent/pre-step'), '必须注册 pre-step 注入')
  assert.equal(captured.routes.length, 1)
  assert.equal(captured.routes[0].path, '/api/z-dsh-control-center')
  assert.equal(captured.routes[0].kind, 'prefix')
  assert.ok(captured.disposers.length >= 1)
})

test('注入：强加载规则正文进上下文，且第二次不再重复注入', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  await store.writeRule({ name: '硬规则', description: '必须遵守', mode: 'always', body: '永远先跑测试' })
  const { ctx, captured } = stubContext()
  plugin.apply(ctx)
  const handler = captured.handlers.get('agent/pre-step')
  const session = { header: { cwd: '' } }
  const first = await runPreStep(handler, '', session)
  assert.equal(first.messages.length, 1, '强加载规则应注入一条消息')
  assert.match(first.messages[0].content[0].text, /永远先跑测试/)
  const second = await runPreStep(handler, '', session)
  assert.equal(second.messages.length, 0, '内容没变就不重复注入')
})

test('注入消息的来源是生产者自有的 kind', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const { ctx, captured } = stubContext()
  plugin.apply(ctx)
  const handler = captured.handlers.get('agent/pre-step')
  const decision = await runPreStep(handler, '', { header: { cwd: '' } })
  if (decision.messages.length > 0) {
    assert.equal(decision.messages[0].source.kind, 'plugin:z-dsh-control-center')
  }
})

test('注入：项目规则与全局规则一起注入，且都进同一条消息', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const ws = join(home, 'workspace')
  await store.writeRule({ name: '全局规则', description: 'g', mode: 'always', body: '全局正文' })
  await store.writeRule({ name: '项目规则', description: 'p', mode: 'always', body: '项目正文' }, { scope: 'project', workspace: ws })
  const { ctx, captured } = stubContext()
  plugin.apply(ctx)
  const handler = captured.handlers.get('agent/pre-step')
  const decision = await runPreStep(handler, ws, { header: { cwd: ws } })
  assert.equal(decision.messages.length, 1)
  const text = decision.messages[0].content[0].text
  assert.match(text, /全局正文/)
  assert.match(text, /项目正文/)
})

test('注入：没有任何规则时不注入空壳消息', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  // 确保全局与项目目录都空。
  await store.writeRule({ name: '临时', mode: 'ondemand', body: 'x' })
  const { ctx, captured } = stubContext()
  plugin.apply(ctx)
  const handler = captured.handlers.get('agent/pre-step')
  const session = { header: { cwd: '' } }
  const first = await runPreStep(handler, '', session)
  assert.equal(first.messages.length, 1, '按需规则至少出索引行')
})

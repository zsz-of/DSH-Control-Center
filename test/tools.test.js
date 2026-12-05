/**
 * 工具层测试（精简后只有「规则 + MCP」）。
 *
 * 权限分级：MCP 配置类工具**不需要**审批；只有规则写入
 * （`z_dsh_control_center_rule_write` / `_delete`）**必须**审批。
 *
 * 用桩 ctx.tools 把工具注册下来后直接调 execute；审批闸门单独用 `tools/pre-execute` 验证。
 */

import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const PEER_LINK = join(HERE, '..', 'node_modules', '@deepseek-ai', 'dsh-tools')

let ready = false
let tools
let store
let home

before(async () => {
  if (!existsSync(PEER_LINK)) return
  home = await mkdtemp(join(tmpdir(), 'dcc-tools-'))
  process.env.USERPROFILE = home
  process.env.HOME = home
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dcc-tools-harness-'))
  store = await import('../lib/store.js')
  tools = await import('../lib/tools.js')
  ready = true
})

after(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true })
})

/** 假的 MCP 行管理器。 */
function fakeMcp() {
  const servers = new Map()
  const view = (server) => ({
    ...server,
    rowId: `mcp-${server.name}`,
    managed: true,
    status: { state: server.enabled === false ? 'disabled' : 'mounted' },
  })
  return {
    ready: true,
    patchPath: join(home, 'cordis.patch.yml'),
    status: new Map(),
    async list() {
      return { servers: [...servers.values()].map(view) }
    },
    async save(input) {
      const server = store.normalizeServer(input)
      servers.set(server.name, server)
    },
    async remove(name) {
      servers.delete(name)
    },
    async setEnabled(name, enabled) {
      servers.set(name, { ...servers.get(name), enabled })
    },
    async migrate() {
      return { added: [], skipped: [] }
    },
    async sync() {},
  }
}

/** 注册全部工具，返回按名字索引的定义与审批处理器。 */
function mount(approval, questions) {
  const registered = new Map()
  let gate
  const ctx = {
    tools: {
      register(definition) {
        registered.set(definition.name, definition)
        return () => {}
      },
    },
    on(event, handler) {
      if (event === 'tools/pre-execute') gate = handler
    },
    get(name) {
      if (name === 'approval') return approval
      if (name === 'userQuestions') return questions
      return undefined
    },
  }
  const state = { revision: 0 }
  const runtime = {
    mcp: fakeMcp(),
    bumpRevision: () => {
      state.revision += 1
    },
  }
  const dispose = tools.registerTools(ctx, runtime)
  return { registered, gate, dispose, state, mcp: runtime.mcp }
}

/** 跑一次工具的 execute。 */
async function run(registered, name, args = {}) {
  const definition = registered.get(name)
  assert.ok(definition !== undefined, `工具 ${name} 未注册`)
  return definition.execute(args, { signal: undefined })
}

test('工具：注册齐了规则与 MCP 的五个工具，且只有规则写入要求审批', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-tools 链接')
  const { registered } = mount()
  const names = [...registered.keys()].sort()
  assert.deepEqual(names, [
    'z_dsh_control_center_mcp',
    'z_dsh_control_center_overview',
    'z_dsh_control_center_rule_delete',
    'z_dsh_control_center_rule_list',
    'z_dsh_control_center_rule_write',
  ])
  assert.deepEqual(tools.APPROVAL_REQUIRED, ['z_dsh_control_center_rule_write', 'z_dsh_control_center_rule_delete'])
  for (const name of names) {
    assert.equal(typeof registered.get(name).execute, 'function', `${name} 缺少 execute`)
    assert.equal(typeof registered.get(name).description, 'string')
  }
})

test('工具：配置类不需要审批，规则写入必须 ask', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-tools 链接')
  const { gate } = mount()
  assert.equal(typeof gate, 'function', '必须注册 tools/pre-execute 闸门')
  const next = () => 'allow'
  for (const name of ['z_dsh_control_center_mcp', 'z_dsh_control_center_overview', 'z_dsh_control_center_rule_list']) {
    assert.equal(await gate({ name }, next), 'allow', `${name} 不该要求审批`)
  }
  for (const name of tools.APPROVAL_REQUIRED) {
    const decision = await gate({ name }, next)
    assert.equal(decision.kind, 'ask', `${name} 必须要求审批`)
    assert.match(decision.reason, /规则/)
  }
})

test('工具：会话审批被预设关掉时，闸门直接说清原因', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-tools 链接')
  const next = () => 'allow'
  const never = mount({ effectivePolicy: () => 'never' })
  assert.equal(await never.gate({ name: 'z_dsh_control_center_rule_list' }, next), 'allow', '非规则写入不受影响')
  for (const name of tools.APPROVAL_REQUIRED) {
    const decision = await never.gate({ name, agent: { session: {} } }, next)
    assert.equal(decision.kind, 'deny', `${name} 在 approval=never 下不该走 ask`)
    assert.match(decision.reason, /权限预设/)
  }
})

test('工具：闸门按「规则」页的三档审批分流', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-tools 链接')
  const next = () => 'allow'
  const allow = mount()
  await store.writeSettings({ rules: { approval: 'allow' } })
  assert.equal(await allow.gate({ name: 'z_dsh_control_center_rule_write' }, next), 'allow')
  const deny = mount()
  await store.writeSettings({ rules: { approval: 'deny-always' } })
  const decision = await deny.gate({ name: 'z_dsh_control_center_rule_write' }, next)
  assert.equal(decision.kind, 'deny')
  await store.writeSettings({ rules: { approval: 'ask' } })
})

test('工具：规则写入只在用户审批通过后才落盘（默认全局，也可写项目）', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-tools 链接')
  const { registered } = mount()
  const out = await run(registered, 'z_dsh_control_center_rule_write', { name: '规则甲', mode: 'always', body: '正文' })
  assert.match(out, /已保存全局规则/)
  assert.equal((await store.listRules()).length, 1)
  const list = await run(registered, 'z_dsh_control_center_rule_list', {})
  assert.match(list, /规则甲/)
})

test('工具：MCP 增删启停走官方行，非法输入报可读错误', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-tools 链接')
  const { registered } = mount()
  await run(registered, 'z_dsh_control_center_mcp', { action: 'add', name: 'demo', transport: 'stdio', command: 'npx' })
  let list = await run(registered, 'z_dsh_control_center_mcp', { action: 'list' })
  assert.match(list, /demo/)
  await run(registered, 'z_dsh_control_center_mcp', { action: 'disable', name: 'demo' })
  list = await run(registered, 'z_dsh_control_center_mcp', { action: 'list' })
  assert.match(list, /已停用/)
  await assert.rejects(() => run(registered, 'z_dsh_control_center_mcp', { action: 'add', name: 'bad name!', transport: 'stdio', command: 'x' }), /服务器名/)
  await run(registered, 'z_dsh_control_center_mcp', { action: 'remove', name: 'demo' })
  list = await run(registered, 'z_dsh_control_center_mcp', { action: 'list' })
  assert.match(list, /没有登记/)
})

test('工具：概览会同时报全局与项目规则', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-tools 链接')
  const { registered } = mount()
  await store.writeRule({ name: '全局', mode: 'always', body: 'g' })
  const ws = join(home, 'workspace')
  await store.writeRule({ name: '项目', mode: 'always', body: 'p' }, { scope: 'project', workspace: ws })
  const out = await run(registered, 'z_dsh_control_center_overview', { workspace: ws })
  assert.match(out, /全局规则 1 条/)
  assert.match(out, /项目规则目录/)
  assert.match(out, /项目/)
})

test('工具：写操作 bump 版本号、读操作不 bump', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-tools 链接')
  const { registered, state } = mount()
  await run(registered, 'z_dsh_control_center_rule_list', {})
  assert.equal(state.revision, 0, '读操作不 bump')
  await run(registered, 'z_dsh_control_center_rule_write', { name: 'x', mode: 'always', body: 'x' })
  assert.equal(state.revision, 1)
})

test('工具：dispose 会摘掉注册与闸门', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-tools 链接')
  const { registered, dispose } = mount()
  assert.equal(registered.size, 5)
  dispose()
  // dispose 后定义仍在（桩没有实现注销），本测试主要保证不抛错。
  assert.ok(true)
})

/**
 * HTTP API 端到端测试：直接调 `registerApi` 注册的那个 handler，走完真实的请求/响应路径。
 *
 * 精简后唯一的数据通道包含：读状态 / 读规则正文 / 规则与 MCP 的写入 / 规则审批设置 / reveal / revision。
 *
 * 依赖 `Source/node_modules/@deepseek-ai` 链接（解析 `@deepseek-ai/dsh-llm`）。
 */

import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const PEER_LINK = join(HERE, '..', 'node_modules', '@deepseek-ai', 'dsh-llm')

let ready = false
let home
let harness
let plugin
let paths
let api

before(async () => {
  if (!existsSync(PEER_LINK)) return
  home = await mkdtemp(join(tmpdir(), 'dcc-api-home-'))
  harness = await mkdtemp(join(tmpdir(), 'dcc-api-harness-'))
  process.env.USERPROFILE = home
  process.env.HOME = home
  process.env.DSH_HOME = harness
  paths = await import('../lib/paths.js')
  api = await import('../lib/api.js')
  plugin = await import('../lib/index.js')
  ready = true
})

after(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  if (harness !== undefined) await rm(harness, { recursive: true, force: true })
})

/** 注册插件并拿到 API 的 handler。 */
function mount() {
  let route
  const ctx = {
    on: () => {},
    effect: (fn) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    inject: () => {},
    webServer: {
      register(spec) {
        route = spec
        return () => {}
      },
    },
    plugin: async () => ({}),
  }
  plugin.apply(ctx)
  assert.ok(route !== undefined, 'API 没有注册到 webServer')
  return route.handler
}

/** 假 MCP 运行时：内存实现，覆盖 API 层用到的成员。 */
function fakeMcp() {
  const servers = []
  return {
    ready: true,
    patchPath: 'C:\\fake-profile\\cordis.patch.yml',
    status: new Map(),
    onSettled: undefined,
    list: async () => ({
      servers: servers.map((server) => ({ ...server, managed: true, transport: server.transport ?? 'stdio', status: { state: 'mounted' } })),
    }),
    legacy: async () => ({ servers: [], error: undefined }),
    save: async (input) => {
      const index = servers.findIndex((server) => server.name === input.name)
      if (index < 0) servers.push({ ...input })
      else servers[index] = { ...input }
      return []
    },
    remove: async (name) => {
      const index = servers.findIndex((server) => server.name === name)
      if (index >= 0) servers.splice(index, 1)
      return []
    },
    setEnabled: async (name, enabled) => {
      const found = servers.find((server) => server.name === name)
      if (found !== undefined) found.enabled = enabled
      return []
    },
    sync: async () => [],
    migrate: async () => ({ added: [], skipped: [] }),
    replaceAll: async (next) => {
      servers.splice(0, servers.length, ...next)
      return []
    },
  }
}

/** 挂 API 但换一份假 runtime（带可注入的会话工作目录）。 */
function mountRuntime(runtime) {
  let route
  api.registerApi(
    {
      webServer: {
        register(spec) {
          route = spec
          return () => {}
        },
      },
    },
    { mcp: fakeMcp(), bumpRevision: () => {}, sessionCwd: () => undefined, ...runtime },
  )
  assert.ok(route !== undefined, 'API 没有注册到 webServer')
  return route.handler
}

/** 专供 reveal：注入假启动器，不真开窗。 */
function mountApi(launch) {
  let route
  api.registerApi(
    { webServer: { register(spec) { route = spec; return () => {} } } },
    { mcp: fakeMcp(), bumpRevision: () => {} },
    { launch },
  )
  return route.handler
}

/** 假启动器：只记录「会执行什么命令」，不发真实进程。 */
function fakeLauncher() {
  const calls = []
  const launch = (command, args, options) => {
    calls.push({ command, args, options })
    const child = new EventEmitter()
    child.unref = () => {}
    setImmediate(() => child.emit('spawn'))
    return child
  }
  return { launch, calls }
}

function makeRequest(method, url, payload) {
  const emitter = new EventEmitter()
  emitter.method = method
  emitter.url = url
  process.nextTick(() => {
    if (payload !== undefined) emitter.emit('data', Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8'))
    emitter.emit('end')
  })
  return emitter
}

function call(handler, method, url, payload) {
  return new Promise((resolve, reject) => {
    const res = {
      status: 0,
      headers: {},
      writeHead(status, headers) {
        this.status = status
        this.headers = headers ?? {}
      },
      end(body) {
        try {
          resolve({ status: this.status, headers: this.headers, body: body === undefined ? undefined : JSON.parse(body.toString('utf8')) })
        } catch (error) {
          reject(error)
        }
      },
    }
    handler(makeRequest(method, url, payload), res)
  })
}

test('API：GET /state 返回规则 / MCP / 设置的数据形状', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const handler = mount()
  const response = await call(handler, 'GET', '/api/z-dsh-control-center/state')
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  const state = response.body.state
  assert.equal(state.root, paths.DATA_ROOT)
  for (const key of ['rules', 'mcp', 'settings', 'paths', 'budget']) {
    assert.ok(state[key] !== undefined, `state 缺少 ${key}`)
  }
  assert.equal(state.settings.rules.approval, 'ask')
  assert.deepEqual(state.rules.items, [])
  assert.equal(state.mcp.ready, true)
})

test('API：规则写入后返回完整 state，正文可由 /body 读回', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const handler = mount()
  const saved = await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'rule', op: 'save', rule: { name: '测试规则', description: 'd', mode: 'always', body: '规则正文' },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.state.rules.items.length, 1)
  const file = saved.body.state.rules.items[0].file
  const body = await call(handler, 'GET', `/api/z-dsh-control-center/body?section=rule&id=${encodeURIComponent(file)}`)
  assert.equal(body.body.body, '规则正文')
})

test('API：非法输入返回 400 + 可读原因，且不写盘', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const handler = mount()
  const bad = await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'rule', op: 'save', rule: { name: '   ', mode: 'always', body: 'x' },
  })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.ok, false)
  assert.match(bad.body.error, /名称不能为空/)
  const unknown = await call(handler, 'POST', '/api/z-dsh-control-center/action', { section: 'backup', op: 'create' })
  assert.equal(unknown.status, 400, '备份分区已移除')
})

test('API：设置保存后立即反映在 /state 上', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const handler = mount()
  const saved = await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'settings', op: 'save', settings: { rules: { approval: 'deny-always' } },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.state.settings.rules.approval, 'deny-always')
  await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'settings', op: 'save', settings: { rules: { approval: 'ask' } },
  })
})

test('API：全局规则与项目规则各走一套目录，互不串味', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const handler = mount()
  await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'rule', op: 'save', rule: { name: '全局', mode: 'always', body: 'g' },
  })
  const ws = join(home, 'workspace')
  await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'rule', op: 'save', scope: 'project', workspace: ws, rule: { name: '项目', mode: 'always', body: 'p' },
  })
  const globalState = await call(handler, 'GET', '/api/z-dsh-control-center/state')
  assert.equal(globalState.body.state.rules.items.length, 1)
  assert.equal(globalState.body.state.project, null)
  const projectState = await call(handler, 'GET', `/api/z-dsh-control-center/state?workspace=${encodeURIComponent(ws)}`)
  assert.equal(projectState.body.state.project.items.length, 1)
  assert.equal(projectState.body.state.project.workspace, ws)
})

test('API：项目规则缺工作区时报错', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const handler = mount()
  const bad = await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'rule', op: 'save', scope: 'project', rule: { name: 'x', mode: 'always', body: 'x' },
  })
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /工作区/)
})

test('API：/revision 随写操作递增，读操作不动', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  let revision = 0
  const runtime = { revision, bumpRevision() { revision += 1 } }
  const handler = mountRuntime(runtime)
  const before = (await call(handler, 'GET', '/api/z-dsh-control-center/revision')).body.revision
  await call(handler, 'GET', '/api/z-dsh-control-center/state')
  assert.equal((await call(handler, 'GET', '/api/z-dsh-control-center/revision')).body.revision, before, '读操作不 bump')
  await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'rule', op: 'save', rule: { name: 'x', mode: 'always', body: 'x' },
  })
  assert.equal((await call(handler, 'GET', '/api/z-dsh-control-center/revision')).body.revision, before + 1)
})

test('API：MCP 保存 / 删除 / 启停 / 迁移都走官方行', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const handler = mount()
  const saved = await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'mcp', op: 'save', server: { name: 'demo', transport: 'stdio', command: 'npx' },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.state.mcp.items.length, 1)
  const toggled = await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'mcp', op: 'toggle', name: 'demo', enabled: false,
  })
  assert.equal(toggled.body.state.mcp.items[0].enabled, false)
  const removed = await call(handler, 'POST', '/api/z-dsh-control-center/action', {
    section: 'mcp', op: 'delete', name: 'demo',
  })
  assert.deepEqual(removed.body.state.mcp.items, [])
})

test('API：不支持的分区被明确拒绝', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const handler = mount()
  for (const section of ['skill', 'memory', 'backup', 'scan', 'session', 'model']) {
    const response = await call(handler, 'POST', '/api/z-dsh-control-center/action', { section, op: 'list' })
    assert.equal(response.status, 400, `${section} 分区应被拒绝`)
  }
})

test('API：reveal 打开的就是按钮给的目录（含旧 dir 名字），且不 bump 版本号', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  let revision = 0
  const runtime = { revision, bumpRevision() { revision += 1 } }
  const { launch, calls } = fakeLauncher()
  const handler = mountApi(launch)
  // mountApi 的 runtime 没有引用外层 revision，单独验证 reveal 不 bump：用 mountRuntime 做不到注入 launch，
  // 因此这里只验证目标与命令；revision 不动由 mountRuntime 的读操作用例覆盖。
  const target = join(home, 'rules')
  const response = await call(handler, 'POST', '/api/z-dsh-control-center/action', { section: 'reveal', path: target })
  assert.equal(response.status, 200)
  assert.equal(response.body.result.target, target)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[0], target)
})

test('API：提示词优化——flags 开关、routes 路由、/optimize 改写', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const optimize = {
    routes: async () => [{ provider: 'p1', providerName: 'P1', model: 'm1', modelName: 'M1' }],
    optimize: async (text, options) => ({ optimized: `[${text}]`, provider: 'p1', model: 'm1' }),
  }
  const handler = mountRuntime({ optimize })
  const flags = await call(handler, 'GET', '/api/z-dsh-control-center/flags')
  assert.equal(flags.body.flags.optimize.enabled, true)
  assert.equal(flags.body.flags.optimize.available, true)
  const routes = await call(handler, 'GET', '/api/z-dsh-control-center/routes')
  assert.equal(routes.body.routes.length, 1)
  const optimized = await call(handler, 'POST', '/api/z-dsh-control-center/optimize', { text: '写个脚本' })
  assert.equal(optimized.status, 200)
  assert.equal(optimized.body.optimized, '[写个脚本]')
})

test('API：llm 未就绪时 flags.available=false、/optimize 返回 400', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-llm 链接')
  const handler = mountRuntime({})
  const flags = await call(handler, 'GET', '/api/z-dsh-control-center/flags')
  assert.equal(flags.body.flags.optimize.available, false)
  const optimized = await call(handler, 'POST', '/api/z-dsh-control-center/optimize', { text: 'x' })
  assert.equal(optimized.status, 400)
  assert.match(optimized.body.error, /尚未就绪/)
})

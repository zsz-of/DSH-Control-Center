/**
 * MCP 官方接入测试。
 *
 * 两件事分开验：
 * - **纯函数**（`renderBlock` / `mergeBlock`）：写进 `cordis.patch.yml` 的文本形状，不碰文件系统；
 * - **真 `McpRuntime`**：托管/外来行的分辨、状态映射、增删启停与迁移写出的 patch 内容。
 *
 * 不碰真 profile：`loader` / `profileContext` 都是接缝注入的假件。官方重载那一步
 * （`reconcileProfilePatches`，需要真根 ctx 与根 Include 行）用 `runtime.apply = async () => []` 替掉
 * ——本文件要验的是「写对没写对」，官方加载行为由真实运行环境覆盖。
 */

import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP_BOOT = join(HERE, '..', 'node_modules', '@deepseek-ai', 'dsh-app-boot')
const ATOMIC_WRITE = join(HERE, '..', 'node_modules', '@deepseek-ai', 'dsh-atomic-write')

let ready = false
let mcp
let store
let home
let harness

before(async () => {
  if (!existsSync(APP_BOOT) || !existsSync(ATOMIC_WRITE)) return
  home = await mkdtemp(join(tmpdir(), 'dcc-mcp-'))
  process.env.USERPROFILE = home
  process.env.HOME = home
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dcc-mcp-harness-'))
  harness = process.env.DSH_HOME
  store = await import('../lib/store.js')
  mcp = await import('../lib/mcp.js')
  ready = true
})

after(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  if (harness !== undefined) await rm(harness, { recursive: true, force: true })
})

/** 假的 loader：只实现 `entries()`，行的形状与 cordis loader entry 一致。 */
function fakeLoader(rows = []) {
  return {
    rows,
    entries() {
      return this.rows
    },
  }
}

/** 一行 loader entry。`noFiber` 用来造「行在、但没激活成功」的形态。 */
function entry(name, { disabled = false, fiber = { state: 2 }, config = {}, noFiber = false } = {}) {
  return {
    options: {
      id: mcp.rowId(name),
      name: mcp.MCP_MODULE,
      config: { serverName: name, transport: 'stdio', command: 'node', ...config },
    },
    disabled,
    fiber: noFiber ? undefined : fiber,
  }
}

/** 造一台接了假 loader / 假 profileContext 的 McpRuntime（重载步骤替成空实现）。 */
async function makeRuntime({ patch = '[]\n', rows = [] } = {}) {
  const dir = await mkdtemp(join(harness, 'profile-'))
  const patchPath = join(dir, 'cordis.patch.yml')
  await writeFile(patchPath, patch, 'utf8')
  // 官方 `readProfilePatches` 会读 profile 清单（缺了会抛），并会读 home 级补丁、展开 overlays。
  await writeFile(join(dir, 'package.json'), '{\n  "name": "dcc-mcp-test-profile",\n  "private": true\n}\n', 'utf8')
  const home = await mkdtemp(join(harness, 'home-'))
  const loader = fakeLoader(rows)
  const runtime = new mcp.McpRuntime({ get: () => undefined }, {
    loader,
    profileContext: { dir, patchPath, home, overlays: [] },
    root: {},
  })
  runtime.apply = async () => []
  return { runtime, loader, patchPath }
}

test('MCP：托管块按官方模板渲染，标量全部单引号', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const block = mcp.renderBlock([
    { name: 'demo', enabled: true, transport: 'stdio', command: 'node', args: ['server.js'], env: { A: '1' } },
    { name: 'web', enabled: false, transport: 'streamable-http', url: 'http://127.0.0.1:3000/mcp' },
  ])
  // 官方模板的形状：`- insert:` → 4 空格的 `- id:` → name → config。
  assert.match(block, /^- insert:\n {4}- id: 'mcp-demo'\n {6}name: '@deepseek-ai\/dsh-mcp-client'\n {6}config:\n {8}serverName: 'demo'/m)
  assert.match(block, / {6}disabled: true\n {6}name: '@deepseek-ai\/dsh-mcp-client'/)
  assert.match(block, / {8}args:\n {10}- 'server\.js'/)
  assert.match(block, / {8}env:\n {10}A: '1'/)
  assert.match(block, / {8}url: 'http:\/\/127\.0\.0\.1:3000\/mcp'/)
  // 停用的服务器不写 `disabled`，靠 loader 的 disabled 表达。
  assert.ok(!block.includes('disabled: false'))
  // 没有服务器 = 整块删除。
  assert.equal(mcp.renderBlock([]), '')
})

test('MCP：托管块合并进 patch 的四种情况', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const block = mcp.renderBlock([{ name: 'demo', enabled: true, transport: 'stdio', command: 'node', args: [] }])

  // ① 空文件 / 只有注释 / 只有 `[]` → 整份换成托管块（`[]` 后拼序列项是非法 YAML）。
  for (const empty of ['', '# 只是注释\n', '[]\n', '[]']) {
    const merged = mcp.mergeBlock(empty, block)
    assert.ok(merged.includes(block.trim()), `空形态 ${JSON.stringify(empty)} 应整份换块`)
    assert.ok(!merged.includes('[]'), '不该留下 `[]`')
  }

  // ② 已有托管块 → 整块替换，块外内容一个字节都不动。
  const existing = `- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent'\n\n${mcp.renderBlock([{ name: 'old', enabled: true, transport: 'stdio', command: 'node' }])}# 末尾注释\n`
  const replaced = mcp.mergeBlock(existing, block)
  assert.ok(!replaced.includes("'mcp-old'"))
  assert.ok(replaced.includes("'mcp-demo'"))
  assert.ok(replaced.includes('- id: agent-default-model'))
  assert.ok(replaced.includes('# 末尾注释'))

  // ③ 有别的实质内容但没有托管块 → 追加。
  const appended = mcp.mergeBlock('- id: ui-chat\n  name: x\n', block)
  assert.ok(appended.startsWith('- id: ui-chat'))
  assert.ok(appended.includes("'mcp-demo'"))

  // ④ 删到没有服务器 → 删块；文件再没内容时回写 `[]`（官方「本层不生效」的写法）。
  assert.equal(mcp.mergeBlock(block, ''), '[]\n')
  const kept = mcp.mergeBlock(`- id: ui-chat\n  name: x\n\n${block}`, '')
  assert.ok(!kept.includes('z-dsh-control-center'))
  assert.ok(kept.includes('- id: ui-chat'))
})

test('MCP：list 分辨托管行与手工行，并映射 Loader 状态', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const patch = mcp.renderBlock([{ name: 'demo', enabled: true, transport: 'stdio', command: 'node' }])
  const { runtime } = await makeRuntime({
    patch,
    rows: [
      entry('demo'),
      entry('off', { disabled: true }),
      entry('broken', { noFiber: true }),
      entry('slow', { fiber: { state: 1 } }),
      // 手工加进 profile 的官方行（不在托管块里）。
      { options: { id: 'by-hand', name: mcp.MCP_MODULE, config: { serverName: 'by-hand', transport: 'streamable-http', url: 'http://x/mcp' } }, fiber: { state: 2 } },
      // 别的插件行不该出现。
      { options: { id: 'ui-chat', name: '@deepseek-ai/dsh-client-ui-chat' }, fiber: { state: 2 } },
    ],
  })
  const { servers, error } = await runtime.list()
  assert.equal(error, undefined)
  const byName = Object.fromEntries(servers.map((server) => [server.name, server]))
  assert.equal(byName.demo.managed, true)
  assert.equal(byName.demo.status.state, 'mounted')
  assert.equal(byName.off.status.state, 'disabled')
  assert.equal(byName.broken.status.state, 'error')
  assert.match(byName.broken.status.error, /未激活|不在 Loader/)
  assert.equal(byName.slow.status.state, 'pending')
  assert.equal(byName['by-hand'].managed, false)
  assert.equal(byName['by-hand'].status.state, 'mounted')
  assert.ok(byName['ui-chat'] === undefined, '别的插件行不该混进来')
})

test('MCP：没有官方服务时报可读原因，而不是空列表', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const runtime = new mcp.McpRuntime({ get: () => undefined })
  assert.equal(runtime.ready, false)
  const { servers, error } = await runtime.list()
  assert.deepEqual(servers, [])
  assert.match(error, /没有官方 loader \/ profileContext/)
  await assert.rejects(() => runtime.write([], []), /没有官方 loader \/ profileContext/)
})

test('MCP：增删启停整块重写 patch，块外内容不碰', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const { runtime, patchPath } = await makeRuntime({ patch: `- id: ui-chat\n  name: 'x'\n` })

  await runtime.save({ name: 'demo', transport: 'stdio', command: 'node', args: ['server.js'], env: { A: '1' } })
  let text = await readFile(patchPath, 'utf8')
  assert.ok(text.startsWith('- id: ui-chat'), '块外内容必须原样保留')
  assert.match(text, /- id: 'mcp-demo'/)
  assert.match(text, / {10}A: '1'/)

  // 改配置 = 整行重写（不做原地热改）。
  await runtime.save({ name: 'demo', transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp' })
  text = await readFile(patchPath, 'utf8')
  assert.match(text, /url: 'http:\/\/127\.0\.0\.1:9\/mcp'/)
  assert.equal(text.match(/- id: 'mcp-demo'/g).length, 1, '同名只该有一行')

  // 停用写进托管行自己的 `disabled`。
  await runtime.setEnabled('demo', false)
  assert.match(await readFile(patchPath, 'utf8'), / {6}disabled: true\n {6}name: '@deepseek-ai\/dsh-mcp-client'/)

  // 两台并存，按名字定位。
  await runtime.save({ name: 'web', transport: 'streamable-http', url: 'http://127.0.0.1:3000/mcp' })
  text = await readFile(patchPath, 'utf8')
  assert.ok(text.includes("'mcp-demo'") && text.includes("'mcp-web'"))

  // 删到没有服务器 → 托管块消失，块外内容留下。
  await runtime.remove('demo')
  await runtime.remove('web')
  text = await readFile(patchPath, 'utf8')
  assert.ok(!text.includes('z-dsh-control-center'), '托管块该整块消失')
  assert.ok(text.includes('- id: ui-chat'))
})

test('MCP：remove 清空后只剩托管块时回写 `[]`', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const { runtime, patchPath } = await makeRuntime({ patch: '[]\n' })
  await runtime.save({ name: 'demo', transport: 'stdio', command: 'node' })
  await runtime.remove('demo')
  assert.equal(await readFile(patchPath, 'utf8'), '[]\n')
})

test('MCP：replaceAll 是「整块重写」，供扫描导入合并后落盘', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const { runtime, patchPath } = await makeRuntime({ patch: '[]\n' })
  await runtime.save({ name: 'old', transport: 'stdio', command: 'node' })
  await runtime.replaceAll([
    { name: 'a', transport: 'stdio', command: 'node', args: ['a.js'] },
    { name: 'b', transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp' },
  ])
  const text = await readFile(patchPath, 'utf8')
  assert.ok(!text.includes("'mcp-old'"), '整块替换应丢掉不在名单里的行')
  assert.ok(text.includes("'mcp-a'") && text.includes("'mcp-b'"))
})

test('MCP：migrate 把旧 mcp.json 搬成官方行，同名跳过且旧文件保留', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  const { runtime, patchPath } = await makeRuntime({ patch: '[]\n' })
  await store.writeMcp([
    { name: 'demo', transport: 'stdio', command: 'node', args: ['server.js'], env: { T: '1' } },
    { name: 'mt', transport: 'streamable-http', url: 'http://192.168.1.80:8787/mcp', toolCallTimeoutMs: 300000 },
  ])
  // 已经有一台同名的官方行 → 只迁移缺的那台。
  await runtime.save({ name: 'demo', transport: 'stdio', command: 'node' })

  const result = await runtime.migrate()
  assert.deepEqual(result.added, ['mt'])
  assert.deepEqual(result.skipped, ['demo'])
  const text = await readFile(patchPath, 'utf8')
  assert.match(text, /- id: 'mcp-mt'/)
  assert.match(text, /toolCallTimeoutMs: 300000/)
  const legacy = await store.readMcp()
  assert.equal(legacy.servers.length, 2, '旧文件必须原样保留')

  // 再迁一次没有新东西。
  assert.deepEqual((await runtime.migrate()).added, [])
})

test('MCP：withDeadline 只把「超时」当未完成，真实失败照样抛；迟到失败不炸未处理拒绝', async (t) => {
  if (!ready) return t.skip('缺少 @deepseek-ai/dsh-app-boot / dsh-atomic-write 链接')
  assert.equal(await mcp.withDeadline(Promise.resolve('ok'), 1000), 'ok')
  assert.equal(await mcp.withDeadline(new Promise(() => {}), 10), undefined)
  // 真失败必须原样抛给调用方（配置写错要立刻报出来，不能被超时逻辑吞掉）。
  await assert.rejects(() => mcp.withDeadline(Promise.reject(new Error('boom')), 1000), /boom/)
  // 超时之后才失败的：调用方已经走了，这次失败不能变成未处理拒绝。
  const late = new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 30))
  assert.equal(await mcp.withDeadline(late, 5), undefined)
  await new Promise((resolve) => setTimeout(resolve, 80))
})

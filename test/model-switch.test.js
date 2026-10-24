/**
 * 自动换模型（余额不足 → 照换源图换到另一条）的测试。
 *
 * 分三层：
 * 1. **纯决策** `chooseRoute`：只吃目录 + 换源图 + 失败路由 + 已试过的路由，不碰 ctx——
 *    「顺着箭头走、跳过已经不在目录里的、链尾就停、撞上试过的就停」全在这里钉死；
 * 2. **一次性迁移** `migrateRoutes` / `readSettingsWithModelRoutes`：老装机的等级+层级+屏蔽项
 *    被铺成换源图并写回，写回之后老字段消失、目录没就绪时绝不写空图；
 * 3. **引擎** `ModelSwitcher`：用桩 controller 走一遍「换会话级模型 + 代发继续 + 一次不行再换」。
 *
 * 在临时 home + 临时 `$DSH_HOME` 下跑：`paths.js` 在导入时求值路径，`readSettings` 依赖它。
 *
 * @module test/model-switch
 */

import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'

let mod
let settings
let home
let harness

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'dcc-switch-home-'))
  harness = await mkdtemp(join(tmpdir(), 'dcc-switch-harness-'))
  process.env.USERPROFILE = home
  process.env.HOME = home
  process.env.DSH_HOME = harness
  settings = await import('../lib/settings.js')
  mod = await import('../lib/model-switch.js')
})

after(async () => {
  await rm(home, { recursive: true, force: true })
  await rm(harness, { recursive: true, force: true })
})

/** 一份目录：三个提供方，各有强/中/弱三档模型。 */
function catalogFixture() {
  return {
    groups: [
      { id: 'p1', name: '一号', models: [{ id: 'strong', name: '强', reasoning: { defaultEffort: 'high' } }] },
      {
        id: 'p2',
        name: '二号',
        models: [
          { id: 'strong', name: '强', reasoning: { defaultEffort: 'medium' } },
          { id: 'mid', name: '中' },
          { id: 'weak', name: '弱' },
        ],
      },
      { id: 'p3', name: '三号', models: [{ id: 'mid', name: '中' }, { id: 'weak', name: '弱' }] },
    ],
  }
}

/** 一份换源图：p1/strong → p2/strong → p3/mid → p3/weak（p3/weak 是链尾）。 */
function routesFixture(extra = {}) {
  return {
    autoSwitch: true,
    // 显式写空：`writeSettings` 是按分区浅合并的，不写就会把上一个用例留下的屏蔽项带过来。
    blocked: [],
    routes: {
      'p1/strong': 'p2/strong',
      'p2/strong': 'p3/mid',
      'p3/mid': 'p3/weak',
      ...extra,
    },
  }
}

test('quotaCodeOf：只认 turn/end 上的 QUOTA / ACCOUNT_QUOTA', () => {
  const event = (code, kind = 'error', type = 'turn/end') => ({ type, data: { reason: { kind, error: { code } } } })
  assert.equal(mod.quotaCodeOf(event('QUOTA')), 'QUOTA')
  assert.equal(mod.quotaCodeOf(event('ACCOUNT_QUOTA')), 'ACCOUNT_QUOTA')
  assert.equal(mod.quotaCodeOf(event('RATE_LIMITED')), undefined, '别把限流当成余额不足')
  assert.equal(mod.quotaCodeOf(event('QUOTA', 'aborted')), undefined, '被中断不算')
  assert.equal(mod.quotaCodeOf(event('QUOTA', 'error', 'turn/start')), undefined, '只看回合结束')
  assert.equal(mod.quotaCodeOf({ type: 'turn/end', data: {} }), undefined)
  assert.equal(mod.quotaCodeOf(undefined), undefined)
})

test('normalizeCatalog：坏形状只丢显示名，不抛错', () => {
  const catalog = mod.normalizeCatalog({
    groups: [
      { id: 'a', models: [{ id: 'm1', reasoning: { defaultEffort: 'low' } }, { id: '' }, null] },
      { id: '', models: [{ id: 'x' }] },
      null,
    ],
  })
  assert.deepEqual(catalog.providers.map((item) => item.id), ['a'])
  assert.deepEqual(catalog.providers[0].models, [{ id: 'm1', name: 'm1', effort: 'low' }])
  assert.deepEqual(mod.normalizeCatalog(undefined).providers, [])
})

test('normalizeCatalog：RPC 包装 { value: { groups } } 也要认', () => {
  const wrapped = mod.normalizeCatalog({ ok: true, value: catalogFixture() })
  assert.deepEqual(wrapped.providers.map((item) => item.id), ['p1', 'p2', 'p3'])
})

/* ─────────────────────────── 纯决策：chooseRoute ─────────────────────────── */

/** 只取决策结果里关心的两格（顺带把 effort 带出来断言）。 */
function pick(route) {
  return route === undefined ? undefined : { provider: route.provider, model: route.model }
}

test('chooseRoute：顺着换源图的箭头走，并把目录里的默认思考档带出来', () => {
  const catalog = catalogFixture()
  const policy = routesFixture()
  assert.deepEqual(
    mod.chooseRoute({ catalog, policy, failed: { provider: 'p1', model: 'strong' } }),
    { provider: 'p2', model: 'strong', effort: 'medium' },
    'p1/strong 的箭头指向 p2/strong',
  )
  assert.deepEqual(
    pick(mod.chooseRoute({ catalog, policy, failed: { provider: 'p2', model: 'strong' } })),
    { provider: 'p3', model: 'mid' },
    'p2/strong 的箭头指向 p3/mid',
  )
})

test('chooseRoute：链尾（没连箭头）→ 不换；失败路由本身不合法 → 不换', () => {
  const catalog = catalogFixture()
  const policy = routesFixture()
  assert.equal(
    mod.chooseRoute({ catalog, policy, failed: { provider: 'p3', model: 'weak' } }),
    undefined,
    'p3/weak 没连箭头：这一轮就不换，让会话照常报余额不足',
  )
  assert.equal(mod.chooseRoute({ catalog, policy, failed: { provider: 'p9', model: 'x' } }), undefined)
  assert.equal(mod.chooseRoute({ catalog, policy, failed: { provider: '', model: '' } }), undefined)
  assert.equal(mod.chooseRoute({ catalog, policy, failed: undefined }), undefined)
})

test('chooseRoute：箭头指向已经不在目录里的路由 → 顺着链继续往后找', () => {
  const catalog = catalogFixture()
  const policy = routesFixture({
    'p1/strong': 'gone/x',
    'gone/x': 'p2/mid',
  })
  assert.deepEqual(
    pick(mod.chooseRoute({ catalog, policy, failed: { provider: 'p1', model: 'strong' } })),
    { provider: 'p2', model: 'mid' },
    '卸载掉的提供方不该把整条链掐断',
  )
})

test('chooseRoute：屏蔽项不许切换过去（链在这里断），但不挡「从它换走」', () => {
  const catalog = catalogFixture()
  const policy = routesFixture()
  // p1/strong → p2/strong，而 p2/strong 被屏蔽：不许换过去。
  const blocked = { ...policy, blocked: ['p2/strong'] }
  assert.equal(
    mod.chooseRoute({ catalog, policy: blocked, failed: { provider: 'p1', model: 'strong' } }),
    undefined,
    '箭头指着屏蔽项 → 当链尾，这一轮不换',
  )
  // 屏蔽的是「换到它」，不是「从它换走」：p2/strong 自己失败时照它自己的箭头走。
  assert.deepEqual(
    pick(mod.chooseRoute({ catalog, policy: blocked, failed: { provider: 'p2', model: 'strong' } })),
    { provider: 'p3', model: 'mid' },
    '当前就在被屏蔽的模型上 → 照样按它的箭头换走',
  )
  // 没被屏蔽时照旧换得过去（对照组）。
  assert.deepEqual(
    pick(mod.chooseRoute({ catalog, policy, failed: { provider: 'p1', model: 'strong' } })),
    { provider: 'p2', model: 'strong' },
  )
})

test('chooseRoute：tried 撞上就停（手写出来的环不会转不停）', () => {
  const catalog = catalogFixture()
  const policy = routesFixture({ 'p1/strong': 'p2/strong', 'p2/strong': 'p1/strong' })
  assert.deepEqual(
    pick(mod.chooseRoute({ catalog, policy, failed: { provider: 'p1', model: 'strong' }, tried: ['p1/strong'] })),
    { provider: 'p2', model: 'strong' },
  )
  assert.equal(
    mod.chooseRoute({
      catalog,
      policy,
      failed: { provider: 'p2', model: 'strong' },
      tried: ['p1/strong', 'p2/strong'],
    }),
    undefined,
    '两条都试过了 → 停，不要绕回 p1 再试一次',
  )
})

/* ────────────────────── 一次性迁移：老策略 → 换源图 ────────────────────── */

/** 老装机那套「等级 + 提供方层级 + 屏蔽项」。 */
function legacyFixture(overrides = {}) {
  return {
    providerOrder: ['p1', 'p2', 'p3'],
    tiers: { 'p1/strong': 1, 'p2/strong': 1, 'p2/mid': 2, 'p3/mid': 2, 'p3/weak': 3 },
    blocked: [],
    ...overrides,
  }
}

test('migrateRoutes：按老的「向下换 + 同级优先 → 降一级 → 未分级兜底」铺一版', () => {
  assert.deepEqual(mod.migrateRoutes(catalogFixture(), legacyFixture()), {
    'p1/strong': 'p2/strong',
    'p2/strong': 'p3/mid',
    'p2/mid': 'p3/mid',
  })
  // 屏蔽项既不做落点、自己也不连箭头。
  const blocked = mod.migrateRoutes(catalogFixture(), legacyFixture({ blocked: ['p2/mid'] }))
  assert.equal(blocked['p2/mid'], undefined, '被屏蔽的模型自己不连箭头')
  assert.deepEqual(blocked['p1/strong'], 'p2/strong')
})

test('readSettingsWithModelRoutes：目录没就绪时绝不写空图（老配置留着下次再迁）', async () => {
  const path = join(home, '.dsh', 'control-center', 'settings.json')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ models: legacyFixture({ blocked: ['p3/weak'] }) }), 'utf8')

  const cold = await mod.readSettingsWithModelRoutes({
    modelCatalog: async () => {
      throw new Error('llm 尚未就绪')
    },
  })
  assert.deepEqual(cold.models.routes, {}, '目录取不到 → 这一轮不迁移')
  assert.deepEqual(
    cold.models.blocked,
    ['p3/weak'],
    '屏蔽项在旧新两版设置里同名，读设置时本来就带得出来（迁移只负责那张图）',
  )
  const raw = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(raw.models.tiers !== undefined, '老配置原封不动留在盘上，不能被空图覆盖掉')
})

test('readSettingsWithModelRoutes：目录就绪时铺一版并写回，之后老字段消失', async () => {
  const path = join(home, '.dsh', 'control-center', 'settings.json')
  const runtime = { modelCatalog: async () => catalogFixture() }
  const migrated = await mod.readSettingsWithModelRoutes(runtime)
  assert.deepEqual(migrated.models, {
    autoSwitch: true,
    routes: { 'p1/strong': 'p2/strong', 'p2/strong': 'p3/mid', 'p2/mid': 'p3/mid' },
    blocked: ['p3/weak'],
    positions: {},
  })
  const raw = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(
    Object.keys(raw.models).sort(),
    ['autoSwitch', 'blocked', 'positions', 'routes'],
    '写回后老的三个字段没了（positions 是画布坐标，迁移时还是空的）',
  )
  assert.deepEqual(raw.models.blocked, ['p3/weak'], '老设置里的屏蔽项是一等公民，跟着搬过来')
  // 迁移只跑一次：第二次读到的是已经写好的图。
  assert.deepEqual((await mod.readSettingsWithModelRoutes(runtime)).models.routes, migrated.models.routes)
  assert.deepEqual((await settings.readSettings()).models.routes, migrated.models.routes, '设置文件里就是这张图')
})

/* ─────────────────────────── 引擎（桩 controller） ─────────────────────────── */

/** 造一套桩：记录「换了哪个会话级选择」与「代发了什么」。 */
function stubRuntime() {
  const calls = { selected: [], prompted: [], followed: [] }
  const followed = []
  const agent = {
    id: 'sess-1',
    followup: (message) => followed.push(message),
  }
  // `current` 随换源一起走：平台的 `selectionFor(agent).current` 就是这么变的，
  // 「换过一次之后又失败」也只有这样才验得到。
  const current = { provider: 'p1', model: 'strong' }
  const controller = {
    modelCatalog: async () => catalogFixture(),
    agents: {
      selectionFor: () => ({ current }),
      selectForNextRequest: (target, selection) => {
        calls.selected.push({ target, selection })
        current.provider = selection.provider
        current.model = selection.model
      },
    },
    prompt: async (request) => calls.prompted.push(request),
  }
  const ctx = { agents: { get: (id) => (id === 'sess-1' ? agent : undefined) } }
  const runtime = { modelCatalog: async () => catalogFixture() }
  return { calls, agent, controller, ctx, runtime, followed, current }
}

test('引擎：余额不足 → 照图换这条会话的模型 + 代发「继续」（不碰全局默认）', async () => {
  await settings.writeSettings({ models: routesFixture() })
  const stub = stubRuntime()
  const switcher = new mod.ModelSwitcher({ ctx: stub.ctx, runtime: stub.runtime, logger: { warn: () => {} } })
  switcher.connectController(stub.controller)

  const result = await switcher.switchFor('sess-1', 'QUOTA')

  assert.equal(result.ok, true)
  assert.deepEqual(result.from, { provider: 'p1', model: 'strong' })
  assert.deepEqual(result.to, { provider: 'p2', model: 'strong', reasoningEffort: 'medium' })
  assert.equal(stub.calls.selected.length, 1, '换的是会话级选择')
  assert.equal(stub.calls.selected[0].target, stub.agent, '换的是这条会话的 live agent')
  assert.deepEqual(
    stub.calls.selected[0].selection,
    { provider: 'p2', model: 'strong', reasoningEffort: 'medium' },
    '目录里声明的默认思考档要一起带过去',
  )
  assert.equal(stub.calls.prompted.length, 1, '要代发一条「继续」')
  assert.equal(stub.calls.prompted[0].sessionId, 'sess-1')
  assert.match(stub.calls.prompted[0].content[0].text, /已自动换源/)
  assert.match(stub.calls.prompted[0].content[0].text, /p1\/strong/)
  assert.match(stub.calls.prompted[0].content[0].text, /p2\/strong/)
})

test('引擎：总开关关掉 / 控制器缺席 / 会话不活着 / 链尾 都不动手', async () => {
  const off = stubRuntime()
  await settings.writeSettings({ models: { ...routesFixture(), autoSwitch: false } })
  const disabled = new mod.ModelSwitcher({ ctx: off.ctx, runtime: off.runtime, logger: { warn: () => {} } })
  disabled.connectController(off.controller)
  assert.deepEqual(await disabled.switchFor('sess-1'), { ok: false, reason: 'disabled' })
  assert.equal(off.calls.selected.length + off.calls.prompted.length, 0)

  await settings.writeSettings({ models: routesFixture() })
  const noController = new mod.ModelSwitcher({ ctx: off.ctx, runtime: off.runtime, logger: { warn: () => {} } })
  assert.deepEqual(await noController.switchFor('sess-1'), { ok: false, reason: 'controller-unavailable' })

  const notLive = stubRuntime()
  const switcher = new mod.ModelSwitcher({ ctx: notLive.ctx, runtime: notLive.runtime, logger: { warn: () => {} } })
  switcher.connectController(notLive.controller)
  assert.deepEqual(await switcher.switchFor('sess-nope'), { ok: false, reason: 'session-not-live' })

  // 链尾：这条根本没连箭头 → 不换、也不代发「继续」。
  const tail = stubRuntime()
  tail.current.provider = 'p3'
  tail.current.model = 'weak'
  const tailSwitcher = new mod.ModelSwitcher({ ctx: tail.ctx, runtime: tail.runtime, logger: { warn: () => {} } })
  tailSwitcher.connectController(tail.controller)
  const none = await tailSwitcher.switchFor('sess-1', 'QUOTA')
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'no-candidate')
  assert.equal(tail.calls.selected.length, 0, '链尾就不能换')
  assert.equal(tail.calls.prompted.length, 0, '也没必要代发「继续」')
})

test('引擎：一次换源后还是不行就沿着链继续换，撞上试过的就停', async () => {
  await settings.writeSettings({ models: routesFixture() })
  const stub = stubRuntime()
  const switcher = new mod.ModelSwitcher({ ctx: stub.ctx, runtime: stub.runtime, logger: { warn: () => {} } })
  switcher.connectController(stub.controller)

  const first = await switcher.switchFor('sess-1', 'QUOTA')
  assert.deepEqual([first.to.provider, first.to.model], ['p2', 'strong'])
  const second = await switcher.switchFor('sess-1', 'QUOTA')
  assert.deepEqual([second.to.provider, second.to.model], ['p3', 'mid'], 'p2 也不行 → 顺着链换 p3/mid')
  const third = await switcher.switchFor('sess-1', 'QUOTA')
  assert.deepEqual([third.to.provider, third.to.model], ['p3', 'weak'], '再不行 → p3/weak')
  assert.equal(stub.calls.selected.length, 3, '每次失败都真的换了模型')

  const fourth = await switcher.switchFor('sess-1', 'QUOTA')
  assert.equal(fourth.ok, false)
  assert.equal(fourth.reason, 'no-candidate', 'p3/weak 是链尾，到此为止')
  assert.equal(stub.calls.selected.length, 3, '不能没完没了地换')
})

test('引擎：正常结束的一轮会清掉「试过哪些」，下次余额不足重新从这条算起', async () => {
  await settings.writeSettings({ models: routesFixture() })
  const stub = stubRuntime()
  const switcher = new mod.ModelSwitcher({ ctx: stub.ctx, runtime: stub.runtime, logger: { warn: () => {} } })
  switcher.connectController(stub.controller)

  await switcher.switchFor('sess-1', 'QUOTA') // p1/strong → p2/strong
  await switcher.handleEvent({ id: 'sess-1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  // 用户又手动切回了 p1/strong：这次报余额不足，应该还能换到 p2/strong。
  stub.current.provider = 'p1'
  stub.current.model = 'strong'
  const again = await switcher.switchFor('sess-1', 'QUOTA')
  assert.equal(again.ok, true)
  assert.deepEqual([again.to.provider, again.to.model], ['p2', 'strong'])
})

test('引擎：平台发消息通道被拒时退回 agent.followup（子代理会话就是这样）', async () => {
  await settings.writeSettings({ models: routesFixture() })
  const stub = stubRuntime()
  stub.controller.prompt = async () => {
    throw new Error('api-session: subagent ownership')
  }
  const switcher = new mod.ModelSwitcher({ ctx: stub.ctx, runtime: stub.runtime, logger: { warn: () => {} } })
  switcher.connectController(stub.controller)
  const result = await switcher.switchFor('sess-1', 'ACCOUNT_QUOTA')
  assert.equal(result.ok, true)
  assert.equal(result.resumed, true, '退回 agent.followup 也算发出去了')
  assert.equal(stub.followed.length, 1)
  assert.match(stub.followed[0].content[0].text, /继续/)
  assert.equal(stub.calls.selected.length, 1, '换模型照旧')
})

test('引擎：handleEvent 从会话事件里认出余额不足并完成换源', async () => {
  await settings.writeSettings({ models: routesFixture() })
  const stub = stubRuntime()
  const switcher = new mod.ModelSwitcher({ ctx: stub.ctx, runtime: stub.runtime, logger: { warn: () => {} } })
  switcher.connectController(stub.controller)
  await switcher.handleEvent({ id: 'sess-1' }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'QUOTA' } } } })
  assert.equal(stub.calls.selected.length, 1)
  await switcher.handleEvent({ id: 'sess-1' }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW' } } } })
  assert.equal(stub.calls.selected.length, 1, '别的错误码不该触发换源')
})

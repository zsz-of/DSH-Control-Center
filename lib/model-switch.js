/**
 * 自动换模型：某个提供方报**余额不足**时，把当前会话切到别的提供方的模型，并代发一条「继续」。
 *
 * 触发信号是会话事件 `turn/end` 上的错误码（平台自己的适配器就是这么报余额不足的）：
 * `@deepseek-ai/dsh-llm` 导出 `QUOTA_EXCEEDED_CODE = "QUOTA"` 与
 * `ACCOUNT_QUOTA_EXCEEDED_CODE = "ACCOUNT_QUOTA"`，客户端 ui-chat 的配额提示读的也是同一处。
 *
 * **为什么不是简单换个全局默认**：用户要求「只改当前这条会话」。平台有两条路——
 * `sessionController.selectModel()` 会顺带把全局默认也存掉（平台自己的模型选择器就是这样），
 * 而 `sessionController.agents.selectForNextRequest(agent, selection)` 只把选择写进这条会话
 * （`model/selection` 事件 + 内存里那份选择），不动全局默认。这里走后者。
 *
 * **子代理与智能体团队**：它们也都是「有 live agent 的会话」，事件里的 sessionId 一样能拿到
 * agent（`ctx.agents.get(id)`），换的也是那个子会话自己的模型——不需要另一套逻辑。
 *
 * @module dsh-control-center/model-switch
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { readLegacyModelPolicy, readSettings, writeSettings } from './settings.js'

/** 余额不足的错误码（平台 `@deepseek-ai/dsh-llm` 的同一对常量）。 */
export const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA'])

/** 一条链最多跟多少跳（只防手写出来的环，正确性靠 `tried`）。 */
const MAX_HOPS = 64

/** `provider/model` 键（换源图的两端都用它）。 */
export function routeKey(provider, model) {
  return `${String(provider ?? '')}/${String(model ?? '')}`
}

/**
 * 从一条会话事件里取「余额不足」的错误码。
 *
 * 形状与客户端 ui-chat 的配额提示一致：`turn/end` → `data.reason.kind === 'error'` →
 * `data.reason.error.code`。不带 `turn/end` 或不是错误结束时返回 `undefined`。
 *
 * @param event - 会话事件。
 * @returns 命中的错误码，或 `undefined`。
 */
export function quotaCodeOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  if (event.type !== 'turn/end') return undefined
  const reason = event.data?.reason
  if (reason === null || typeof reason !== 'object' || reason.kind !== 'error') return undefined
  const code = reason.error?.code
  return typeof code === 'string' && QUOTA_CODES.has(code) ? code : undefined
}

/**
 * 把平台 `sessionController.modelCatalog()` 的结果收敛成本模块要用的形状。
 *
 * 只依赖两个字段：提供方 `id`、它的 `models[].id`（外加可选的 `name` 与默认思考档）。
 * 平台换个形状时丢的是显示名，不是换源能力。
 *
 * @param raw - `modelCatalog()` 的返回值。
 * @returns `{ providers: [{ id, name, models: [{ id, name, effort }] }] }`。
 */
export function normalizeCatalog(raw) {
  // 平台本地调用直接给 { groups: [...] }；某些组合下会拿到 RPC 包装 { value: { groups: [...] } }。
  // 这里同时兼容两种形状，避免目录被误判为空。
  const catalog = raw?.value ?? raw
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  const providers = []
  for (const group of groups) {
    if (group === null || typeof group !== 'object') continue
    const id = typeof group.id === 'string' ? group.id : ''
    if (id === '') continue
    const models = []
    for (const model of Array.isArray(group.models) ? group.models : []) {
      if (model === null || typeof model !== 'object') continue
      const modelId = typeof model.id === 'string' ? model.id : ''
      if (modelId === '') continue
      const effort = typeof model.reasoning?.defaultEffort === 'string' ? model.reasoning.defaultEffort : undefined
      models.push({ id: modelId, name: typeof model.name === 'string' ? model.name : modelId, effort })
    }
    providers.push({ id, name: typeof group.name === 'string' ? group.name : id, models })
  }
  return { providers }
}

/**
 * 选下一个模型（纯函数，便于单测）。
 *
 * 决策依据只有一样：`policy.routes` 那张显式换源图。从失败的那条出发沿箭头往下走——
 * 中间那些**已经不在目录里**的路由直接跳过（卸载一个提供方不该把整条链掐断），
 * 走到一个还在目录里、这一轮又没试过的就选它（`effort` 带上目录声明的默认思考档）。
 *
 * 没连箭头 = 链尾：返回 `undefined`，这一轮不换，让会话照常报余额不足。
 * **屏蔽项**（`policy.blocked`）也不选：那是「失败后不要切到这些模型」的显式名单，箭头指着它
 * 也当链尾——它挡的只是「换到它」，不挡「从它换走」（手动在用它的那次照样按它自己的箭头换）。
 * `tried` 是这条会话**已经失败过 / 已经走过**的路由：撞上它就停，所以手写出来的环不会转不停。
 *
 * @param options - `{ catalog, policy, failed, tried }`；`tried` 是本次会话已失败的路由键。
 * @returns `{ provider, model, effort }` 或 `undefined`（没有可换的）。
 */
export function chooseRoute({ catalog, policy, failed, tried }) {
  const failedProvider = String(failed?.provider ?? '')
  const failedModel = String(failed?.model ?? '')
  if (failedProvider === '' || failedModel === '') return undefined

  const entries = new Map()
  for (const provider of normalizeCatalog(catalog).providers) {
    for (const model of provider.models) entries.set(routeKey(provider.id, model.id), model.effort)
  }

  const routes = policy?.routes ?? {}
  const blocked = new Set(Array.isArray(policy?.blocked) ? policy.blocked : [])
  const failedKey = routeKey(failedProvider, failedModel)
  const seen = new Set([failedKey, ...(Array.isArray(tried) ? tried.filter((key) => typeof key === 'string') : [])])

  let cursor = failedKey
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const target = routes[cursor]
    if (typeof target !== 'string' || target === '') return undefined // 链尾
    if (seen.has(target)) return undefined // 环，或这一轮已经试过
    seen.add(target)
    if (blocked.has(target)) return undefined // 屏蔽项：不许切换过去，链在这里断
    if (!entries.has(target)) {
      // 目标已经不在目录里：顺着那条链继续往后找，别让整条链因为一个被卸载的提供方断掉。
      cursor = target
      continue
    }
    const at = target.indexOf('/')
    return { provider: target.slice(0, at), model: target.slice(at + 1), effort: entries.get(target) }
  }
  return undefined
}

/**
 * 按**旧的**「提供方层级」排一次提供方（迁移专用）。
 *
 * 与换源决策无关：只在把老装机那套等级/层级铺成换源图时用一次。
 *
 * @param providers - 目录里的提供方。
 * @param order - 老设置里的 `providerOrder`。
 * @returns 排好序的提供方数组。
 */
function legacyProviderOrder(providers, order) {
  const listed = Array.isArray(order) ? order.filter((id) => typeof id === 'string' && id !== '') : []
  const rank = new Map()
  listed.forEach((id, index) => rank.set(id, index))
  const tail = new Map()
  let next = listed.length
  for (const provider of providers) {
    if (rank.has(provider.id)) continue
    tail.set(provider.id, next)
    next += 1
  }
  return [...providers].sort(
    (left, right) => (rank.get(left.id) ?? tail.get(left.id) ?? 0) - (rank.get(right.id) ?? tail.get(right.id) ?? 0),
  )
}

/**
 * 一次性迁移：把老的「等级 + 提供方层级 + 屏蔽项」铺成显式的换源图。
 *
 * 老规则是**向下换**（只在失败提供方下面的提供方里挑），所以照它铺出来的图是一条条向下的链、
 * 天然没有环；每条模型的落点就是老规则当时会给它的那个「同级优先 → 降一级 → 未分级兜底」。
 * 只跑一次：`routes` 一写出来，老的三个字段就没有任何用处了。
 *
 * @param catalog - `modelCatalog()` 的返回值。
 * @param legacy - `readLegacyModelPolicy()` 的返回值。
 * @returns 换源图 `{ 'provider/model': 'provider/model' }`。
 */
export function migrateRoutes(catalog, legacy) {
  const providers = legacyProviderOrder(normalizeCatalog(catalog).providers, legacy?.providerOrder)
  const tiers = legacy?.tiers ?? {}
  const blocked = new Set(Array.isArray(legacy?.blocked) ? legacy.blocked : [])
  const routes = {}
  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index]
    for (const model of provider.models) {
      const failedKey = routeKey(provider.id, model.id)
      if (blocked.has(failedKey)) continue
      const candidates = []
      for (const lower of providers.slice(index + 1)) {
        for (const candidate of lower.models) {
          const key = routeKey(lower.id, candidate.id)
          if (blocked.has(key)) continue
          candidates.push({ key, tier: tiers[key] })
        }
      }
      const failedTier = tiers[failedKey]
      const passes = []
      if (Number.isInteger(failedTier)) {
        passes.push((candidate) => candidate.tier === failedTier)
        if (failedTier < 3) passes.push((candidate) => candidate.tier === failedTier + 1)
      }
      passes.push((candidate) => candidate.tier === undefined)
      const hit = passes.map((match) => candidates.find(match)).find((candidate) => candidate !== undefined)
      if (hit !== undefined) routes[failedKey] = hit.key
    }
  }
  return routes
}

/** 一次性迁移是否已经尘埃落定（目录还没就绪时不能算数，要留着重试）。 */
let migrationSettled = false

/**
 * 读设置，并保证 `models.routes` 那张换源图已经就位。
 *
 * 老装机第一次读时顺手迁移一次并**写回**（写回之后老的等级/层级/屏蔽项就没了）。
 * 目录还没就绪（`llm` 尚未加载）时这一轮不迁移、下次再来——绝不能在目录为空时写一张空图，
 * 那等于把用户配好的策略抹掉。
 *
 * @param runtime - 插件共享运行时（用它的 `modelCatalog`）。
 * @returns 设置对象（迁移过就是迁移后的那份）。
 */
export async function readSettingsWithModelRoutes(runtime) {
  const settings = await readSettings()
  if (Object.keys(settings.models.routes).length > 0 || migrationSettled) return settings
  if (typeof runtime?.modelCatalog !== 'function') return settings

  const legacy = await readLegacyModelPolicy()
  const hasLegacy =
    Object.keys(legacy.tiers).length > 0 || legacy.blocked.length > 0 || legacy.providerOrder.length > 0
  if (!hasLegacy) {
    migrationSettled = true
    return settings
  }

  let catalog
  try {
    catalog = await runtime.modelCatalog()
  } catch (error) {
    return settings
  }
  const routes = migrateRoutes(catalog, legacy)
  if (Object.keys(routes).length === 0) return settings

  // 写不进去（盘只读、目录被占…）时**不能**把这一轮算成迁移完成：设置页照旧要能打开，
  // 所以这里吞掉错误、退回原设置，下次再试；否则 /state 会 500，整页打不开。
  // 老设置里的屏蔽项跟着一起搬过来——它现在是一等公民，不是迁移用的临时字段。
  let saved
  try {
    saved = await writeSettings({ models: { routes, blocked: legacy.blocked } })
  } catch (error) {
    return settings
  }
  migrationSettled = true
  return saved
}

/**
 * 自动换源引擎。
 *
 * 由 `lib/index.js` 用 `ctx.on('session/event', …)` 接上；`sessionController` 缺席时
 * （精简组合）整个功能静默不生效——它是可选依赖，不能让插件加载失败。
 */
export class ModelSwitcher {
  /**
   * @param options - `{ ctx, runtime, logger }`。
   */
  constructor({ ctx, runtime, logger = console }) {
    this.ctx = ctx
    /** 只在读设置时用一下：老装机的换源图要等目录就绪才能铺（见 readSettingsWithModelRoutes）。 */
    this.runtime = runtime
    this.logger = logger
    /** `sessionController` 就绪后由 {@link connectController} 填上。 */
    this.controller = undefined
    /**
     * 每条会话**已经报过余额不足的路由**（`provider/model`）。
     *
     * 「一次换源后还是不行就再次换源」靠它落地：撞上它就停，所以换源图里手写出来的环
     * 不会转不停；一轮正常结束就清空（见 {@link handleEvent}）。只存内存——重启后重新数起。
     */
    this.tried = new Map()
  }

  /** 接上平台会话控制器（它提供目录、会话级换模型与发消息）。 */
  connectController(controller) {
    this.controller = controller
  }

  /** 这条会话已经失败过的路由集合（没有就现建一个）。 */
  triedFor(sessionId) {
    let set = this.tried.get(sessionId)
    if (set === undefined) {
      set = new Set()
      this.tried.set(sessionId, set)
    }
    return set
  }

  /** 读一次模型目录；取不到时返回空目录而不是抛错。 */
  async catalog() {
    try {
      return await this.controller.modelCatalog()
    } catch (error) {
      this.logger.warn?.(`[control-center] 读模型目录失败，自动换源跳过本次：${String(error)}`)
      return { groups: [] }
    }
  }

  /**
   * 处理一条会话事件。
   *
   * 余额不足的 `turn/end` → 换源；**正常结束（或别的错误）的 `turn/end`** → 忘掉这条会话
   * 试过哪些：它已经缓过来了，下一次余额不足该从最优先的那条重新数起。
   *
   * @param subject - 事件主体（Session）。
   * @param event - 会话事件。
   * @returns 无。
   */
  async handleEvent(subject, event) {
    if (event === null || typeof event !== 'object' || event.type !== 'turn/end') return
    const sessionId = typeof subject?.id === 'string' ? subject.id : ''
    if (sessionId === '') return
    const code = quotaCodeOf(event)
    if (code === undefined) {
      this.tried.delete(sessionId)
      return
    }
    try {
      await this.switchFor(sessionId, code)
    } catch (error) {
      this.logger.warn?.(`[control-center] 自动换源失败（${sessionId}）：${String(error)}`)
    }
  }

  /**
   * 给一条会话换模型并代发「继续」。
   *
   * @param sessionId - 会话 id（普通会话、子代理会话、智能体团队的会话都一样）。
   * @param code - 触发换源的错误码（写进提示里）。
   * @returns 换源结果 `{ ok, from, to, text }`。
   */
  async switchFor(sessionId, code = 'QUOTA') {
    if (this.controller === undefined) return { ok: false, reason: 'controller-unavailable' }
    // 顺带保证换源图已就位（老装机的第一次调用会在这里完成迁移），否则会静默不换。
    const settings = await readSettingsWithModelRoutes(this.runtime)
    if (settings.models.autoSwitch !== true) return { ok: false, reason: 'disabled' }

    const agent = this.ctx.agents?.get?.(sessionId)
    if (agent === undefined) return { ok: false, reason: 'session-not-live' }

    // 这条会话此刻用的是哪条路由：就是刚刚报余额不足的那条。
    let failed
    try {
      failed = this.controller.agents?.selectionFor?.(agent)?.current
    } catch {
      failed = undefined
    }
    const from = { provider: String(failed?.provider ?? ''), model: String(failed?.model ?? '') }
    if (from.provider === '' || from.model === '') return { ok: false, reason: 'route-unknown' }

    // 记下刚失败的这条，下次换源不会再看中它（这就是「换一次不行就再换」的那圈轮换）。
    const tried = this.triedFor(sessionId)
    tried.add(routeKey(from.provider, from.model))

    const catalog = await this.catalog()
    const next = chooseRoute({ catalog, policy: settings.models, failed: from, tried: [...tried] })
    if (next === undefined) {
      const text = `「${from.provider}/${from.model}」报余额不足，目录里已经没有没试过的模型了（检查控制中心 → 模型里的等级、屏蔽项与提供方层级）。`
      return { ok: false, reason: 'no-candidate', text }
    }

    const selection = { provider: next.provider, model: next.model }
    if (typeof next.effort === 'string' && next.effort !== '') selection.reasoningEffort = next.effort
    // 只改这条会话：append(`model/selection`) + 更新内存里那份选择；**不碰全局默认模型**。
    this.controller.agents.selectForNextRequest(agent, selection)

    const text = `继续（控制中心已自动换源：「${from.provider}/${from.model}」报余额不足 → 已切到「${next.provider}/${next.model}」）`
    const sent = await this.resume(sessionId, agent, text)
    return { ok: true, from, to: selection, text, resumed: sent }
  }

  /**
   * 代发一条用户消息（默认 `followup`：排在当前工作之后，等价于用户自己发的下一条）。
   *
   * 先走平台的会话命令（它的语义最完整：来源标记、附件绑定、忙碌判定）；
   * 子代理会话可能被平台以「子代理所有权」拒掉，那时退回 agent 自己的 `followup`。
   *
   * @param sessionId - 会话 id。
   * @param agent - live agent。
   * @param text - 正文。
   * @returns 是否发出去了。
   */
  async resume(sessionId, agent, text) {
    const content = [{ type: 'text', text }]
    if (typeof this.controller.prompt === 'function') {
      try {
        await this.controller.prompt({ sessionId, content })
        return true
      } catch (error) {
        this.logger.warn?.(`[control-center] 代发「继续」走了平台通道被拒，改用 agent.followup：${String(error)}`)
      }
    }
    try {
      agent.followup(createUserMessage({ content, source: { kind: 'user' } }))
      return true
    } catch (error) {
      this.logger.warn?.(`[control-center] 代发「继续」失败：${String(error)}`)
      return false
    }
  }
}

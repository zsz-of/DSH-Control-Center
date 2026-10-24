/**
 * `dsh-control-center` —— host 半侧入口。
 *
 * 一个设置页背后要落地五件事：
 * 1. **规则注入**：`agent/pre-step` 注入强加载正文 + 按需规则索引（见 `rules.js`）。
 * 2. **记忆注入**：同一钩子里注入长期记忆；按 `scope` 过滤（项目记忆只在对应工作目录生效）。
 * 3. **MCP 行管理**：把 MCP 服务器写成 profile `cordis.patch.yml` 里的官方
 *    `@deepseek-ai/dsh-mcp-client` 行（见 `mcp.js`）——挂载、重连、卸载都归官方 Loader，
 *    本插件只负责把行写对、把状态读出来。
 * 4. **技能提供方**：把 `~/.dsh/skills` 注册进技能 registry 的全局层（见 `skills.js`）——
 *    当前 web 组合故意禁用了 host 层的 `skill-filesystem`，仓库插件注册 provider 才是官方接缝。
 * 5. **HTTP API + 提示词优化**：`/api/dsh-control-center` 是浏览器侧唯一数据通道（见 `api.js`）；
 *    优化器复用平台的 `llm` 服务（见 `optimize.js`），因此**晚于 llm 就绪才挂上**，不影响其余功能；
 *    默认模型经 `ctx.inject(['agentDefaultModel'])` 取（见 `runtime.readDefaultModel`）。
 *
 * @module dsh-control-center
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { registerApi } from './api.js'
import { McpRuntime } from './mcp.js'
import { listMemories, renderMemoryInjection } from './memory.js'
import { ModelSwitcher } from './model-switch.js'
import { PromptOptimizer } from './optimize.js'
import { MAX_INJECT_BYTES, MAX_MEMORY_INJECT_BYTES } from './paths.js'
import { digest, renderInjection } from './rules.js'
import { readSettings } from './settings.js'
import { registerDisabledSkillGate, registerSkillProvider } from './skills.js'
import { listRules } from './store.js'
import { registerTools } from './tools.js'

/** cordis 插件名：loader 诊断与注入消息的来源标记都用它。 */
export const name = 'control-center'

/** 需要的服务：`agents` 提供 agent 平面（`agent/pre-step`），`webServer` 提供 HTTP 路由挂载点，
 *  `skills` 是技能 registry（本插件往它的全局层注册 `~/.dsh/skills` 的提供方）。
 *  `llm` 不在这里——它只被提示词优化用，用 `ctx.inject` 单独等，避免它缺失时整个插件不加载。 */
export const inject = ['agents', 'webServer', 'skills']

/** 每个会话最近一次注入内容的摘要——规则/记忆没变就不重复注入，省 token。 */
const lastInjected = new WeakMap()

/**
 * 组装一条插件来源的持久消息。
 *
 * `source.kind` 必须是**生产者自有**的来源名：已退役的 V3 写法
 * `{ kind: 'plugin', plugin: name }` 会被 format v4 拒绝
 * （`format v4 message requires a producer-owned source kind`），
 * 注入发生的那一步连 `step/start` 都写不下去，整轮对话因此中断。
 * V3→V4 迁移给外部插件的映射是 `plugin:` + 完整插件名
 * （见 dsh-session-format-v3-to-v4 的「消息来源转换」），这里按同一映射写出。
 * `form: 'snapshot'` + `sections` 保持上下文注入行的呈现（而不是伪装成用户发言）。
 */
function pluginMessage(text) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: `plugin:${name}`, form: 'snapshot', sections: [{ name, text }] },
  })
}

/**
 * 注册规则注入、记忆注入、MCP 运行时与设置页 API。
 *
 * @param ctx - 插件上下文。
 * @returns 无。
 */
export function apply(ctx) {
  /**
   * 插件的共享运行时：MCP 行管理 + 技能目录失效钩子 + 提示词优化器。
   * 三者都由 HTTP API 在使用中触发，因此放在一个显式对象里传递，而不是模块级全局。
   */
  const runtime = {
    mcp: new McpRuntime(ctx),
    /** 由技能 provider 工厂在注册时接上；未注册成功时保持空实现。 */
    invalidateSkills: () => {},
    /** 由 `ctx.inject(['llm'])` 在 llm 就绪后填上；未就绪时 API 明确报错而不是静默失败。 */
    optimize: undefined,
    /**
     * 宿主日志的转发口：API 层把「优化」这类一次性操作的成败写进桌面壳日志
     * （`~/.dsh/logs/desktop-next.log`），失败时不用再靠用户转述红点上的报错文字。
     */
    log: (level, message) => {
      try {
        ctx.logger?.[level]?.(message)
      } catch {
        /* 日志不可用时保持静默——诊断通道自己不能变成新的故障源 */
      }
    },
    /**
     * 取 DSH 全局默认模型的函数，由 `ctx.inject(['agentDefaultModel'])` 接上。
     *
     * API 侧只拿这个函数（`dshDefaultModel(runtime.readDefaultModel)`），不接 `ctx`：
     * cordis 的 Context 是 proxy，读未声明的服务名会抛
     * `cannot get property "agentDefaultModel" without inject`，`?.` 也挡不住——
     * `GET /routes` 与 `POST /optimize` 会因此 500，界面表现就是「优化按钮不可用」。
     */
    readDefaultModel: undefined,
    /** 模型目录（控制中心「模型」页要用）：由 `ctx.inject(['sessionController'])` 接上。 */
    modelCatalog: undefined,
    /**
     * 数据版本号：任何写入（界面 or 工具）都 +1。
     *
     * 浏览器侧轮询 `/revision` 拿它，变了就重拉一次完整 state——这样 Agent 用 `control_center_*`
     * 工具改了 MCP / 技能 / 规则之后，开着的控制中心会在几秒内自己刷新，不会一直显示旧状态。
     */
    revision: 0,
    bumpRevision() {
      this.revision += 1
    },
    /**
     * 会话 id → 会话工作目录。
     *
     * 让浏览器侧能说「给我这个会话的项目规则」而不用去猜会话快照的结构；
     * 会话不存在或还没绑定时返回 `undefined`（调用方按「没有项目规则」处理）。
     */
    sessionCwd: (sessionId) => {
      try {
        return ctx.agents.get(sessionId)?.session?.header?.cwd
      } catch {
        return undefined
      }
    },
    /**
     * 会话是否还活在**本进程**里（打开中 / 正在跑）。
     *
     * 彻底删除会话要先过这一关：内存里活着的会话每落盘一次就会把刚删掉的文件写回来，
     * 与其让用户看到「删了又回来」，不如直接拒绝并让他先切走或重启 DSH。
     * 同时问 `ctx.sessions`（宿主会话存储）与 `ctx.agents`——两个服务存在与否随宿主
     * 装配而变，谁都答不上来时按「不活」处理（那就照常删）。
     */
    sessionLive: (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      try {
        if (ctx.sessions.get(sessionId) !== undefined) return true
      } catch {
        /* 服务未注装：忽略 */
      }
      try {
        return ctx.agents.get(sessionId) !== undefined
      } catch {
        return false
      }
    },
  }

  // 默认模型服务只被提示词优化用到，因此和 `llm` 一样用 `ctx.inject` 单独等：
  // 服务缺席（旧版 DSH 或精简组合）时插件照旧加载，优化按钮退回 settings.yaml 兜底。
  ctx.inject(['agentDefaultModel'], (modelCtx) => {
    runtime.readDefaultModel = () => modelCtx.agentDefaultModel?.currentSelection?.()
  })

  // 自动换模型：某个提供方报余额不足时，把该会话切到别的提供方并代发一条「继续」
  // （见 model-switch.js）。`sessionController` 是可选依赖——缺席时整个功能静默不生效，
  // 插件其余能力照旧，所以这里不用硬依赖。
  const switcher = new ModelSwitcher({ ctx, runtime })
  ctx.on('session/event', (subject, event) => {
    switcher.handleEvent(subject, event).catch((error) => {
      ctx.logger?.warn?.(`[control-center] 自动换源处理失败：${String(error)}`)
    })
  })
  ctx.inject(['sessionController'], (sessionCtx) => {
    switcher.connectController(sessionCtx.sessionController)
    runtime.modelCatalog = () => sessionCtx.sessionController.modelCatalog()
  })

  ctx.on(
    'agent/pre-step',
    async ({ agent, signal }, next) => {
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted) return decision
      const settings = await readSettings()
      const cwd = agent?.session?.header?.cwd
      // 规则分两层：**项目规则**（`<工作区>/.dsh/rules`）在前，**全局规则**（`~/.dsh/rules`）在后。
      // 顺序即优先级：预算不够时先让位的永远是全局规则，项目里那条更具体的指令优先保留。
      const [projectRules, globalRules] = await Promise.all([
        typeof cwd === 'string' && cwd.trim() !== ''
          ? listRules({ scope: 'project', workspace: cwd }).catch(() => [])
          : Promise.resolve([]),
        listRules(),
      ])
      const rules = renderInjection([...projectRules, ...globalRules], MAX_INJECT_BYTES)
      const memory =
        settings.memory.enabled && settings.memory.inject
          ? renderMemoryInjection(await listMemories(), { cwd, maxBytes: MAX_MEMORY_INJECT_BYTES })
          : undefined
      if (rules === undefined && memory === undefined) return decision
      const stamp = digest(`${rules ?? ''}\u0000${memory ?? ''}`)
      const seen = lastInjected.get(agent.session) ?? {}
      if (seen.stamp === stamp) return decision
      lastInjected.set(agent.session, { ...seen, stamp })
      const messages = [...decision.messages]
      if (rules !== undefined) messages.push(pluginMessage(rules))
      if (memory !== undefined) messages.push(pluginMessage(memory))
      return { kind: 'enter', messages }
    },
    { prepend: true },
  )

  // MCP 服务器现在是 profile patch 里的官方行，挂载与重连都由 Loader 负责，所以这里没有
  // 「启动时对账」这一步：接上官方 profile 服务即可（`loader` 用来读行与真实状态，
  // `profileContext` 给出 patch 路径与目录）。服务缺席时 MCP 页显示明确原因，插件照旧加载。
  ctx.inject(['loader', 'profileContext'], (profileCtx) => {
    runtime.mcp.connect({
      loader: profileCtx.loader,
      profileContext: profileCtx.profileContext,
      root: ctx.root,
    })
  })

  ctx.effect(
    () =>
      registerSkillProvider(ctx, (control) => {
        runtime.invalidateSkills = () => control.invalidate()
      }),
    'control-center skills',
  )

  ctx.inject(['llm'], (llmCtx) => {
    runtime.optimize = new PromptOptimizer(llmCtx)
  })

  // 工具是「Agent 可自行设置」的那一半能力：只在 tools 服务存在时挂上，
  // 缺它时设置页照旧可用（少一次审批通道，不是少一页界面）。
  ctx.inject(['tools'], (toolsCtx) => {
    const dispose = registerTools(toolsCtx, runtime)
    toolsCtx.effect(() => dispose, 'control-center tools')
    // 关掉的技能：模型可能凭旧上下文再调一次，这里明确拒绝并说清原因（见 skills.js）。
    toolsCtx.effect(() => registerDisabledSkillGate(toolsCtx), 'control-center disabled skill gate')
  })

  // 不要在这里读 `ctx` 上没声明过的字段：cordis 的 Context 是 proxy，读一个不在 `inject` 里的
  // 名字会抛 `cannot get property "X" without inject`，而这个异常会让**整个插件树加载失败**
  // （桌面壳随后进 safe mode）。需要给测试留接缝时，走 `registerApi` 的普通参数，不要走 ctx。
  ctx.effect(() => registerApi(ctx, runtime), 'control-center api')
}

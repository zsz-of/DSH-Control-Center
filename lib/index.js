/**
 * `z-dsh-control-center` —— host 半侧入口（精简为「规则 + MCP」）。
 *
 * 一个设置页背后要落地三件事：
 * 1. **规则注入**：`agent/pre-step` 注入强加载正文 + 按需规则索引（见 `rules.js`）。
 * 2. **MCP 行管理**：把 MCP 服务器写成 profile `cordis.patch.yml` 里的官方
 *    `@deepseek-ai/dsh-mcp-client` 行（见 `mcp.js`）——挂载、重连、卸载都归官方 Loader；
 *    本插件只负责把行写对、把状态读出来。
 * 3. **HTTP API + 工具**：`/api/z-dsh-control-center` 是浏览器侧唯一数据通道（见 `api.js`）；
 *    `z_dsh_control_center_*` 工具让 Agent 也能管理规则与 MCP（见 `tools.js`）。
 *
 * @module z-dsh-control-center
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { registerApi } from './api.js'
import { McpRuntime } from './mcp.js'
import { MAX_INJECT_BYTES } from './paths.js'
import { PromptOptimizer } from './optimize.js'
import { digest, renderInjection } from './rules.js'
import { listRules } from './store.js'
import { registerTools } from './tools.js'

/** cordis 插件名：loader 诊断与注入消息的来源标记都用它。 */
export const name = 'z-dsh-control-center'

/** 需要的服务：`agents` 提供 agent 平面与会话工作目录，`webServer` 提供 HTTP 路由挂载点。 */
export const inject = ['agents', 'webServer']

/** 每个会话最近一次注入内容的摘要——规则没变就不重复注入，省 token。 */
const lastInjected = new WeakMap()

/**
 * 组装一条插件来源的持久消息。
 *
 * `source.kind` 必须是**生产者自有**的来源名（V3 的 `{ kind:'plugin', plugin }` 会被 format v4 拒绝），
 * 映射规则是 `plugin:` + 完整插件名。`form: 'snapshot'` 保持上下文注入行的呈现。
 */
function pluginMessage(text) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: `plugin:${name}`, form: 'snapshot', sections: [{ name, text }] },
  })
}

/**
 * 注册规则注入、MCP 运行时、工具与设置页 API。
 *
 * @param ctx - 插件上下文。
 * @returns 无。
 */
export function apply(ctx) {
  /** 插件的共享运行时。写入统一对象传递，而不是模块级全局。 */
  const runtime = {
    mcp: new McpRuntime(ctx),
    /** 提示词优化器：由 `ctx.inject(['llm'])` 在 llm 就绪后填上；未就绪时 API 明确报错。 */
    optimize: undefined,
    /** 取 DSH 全局默认模型的函数，由 `ctx.inject(['agentDefaultModel'])` 接上。 */
    readDefaultModel: undefined,
    /** 宿主日志转发口：把「优化」这类一次性操作的成败写进桌面壳日志。 */
    log: (level, message) => {
      try {
        ctx.logger?.[level]?.(message)
      } catch {
        /* 诊断通道自己不能变成新的故障源 */
      }
    },
    /**
     * 数据版本号：任何写入（界面 or 工具）都 +1。
     *
     * 浏览器侧轮询 `/revision` 拿它，变了就重拉完整 state——Agent 用 `z_dsh_control_center_*`
     * 工具改了 MCP / 规则后，开着的控制中心会在几秒内自己刷新。
     */
    revision: 0,
    bumpRevision() {
      this.revision += 1
    },
    /**
     * 会话 id → 会话工作目录。
     *
     * 让浏览器侧能说「给我这个会话的项目规则」而不用去猜会话快照的结构。
     */
    sessionCwd: (sessionId) => {
      try {
        return ctx.agents.get(sessionId)?.session?.header?.cwd
      } catch {
        return undefined
      }
    },
  }

  ctx.on(
    'agent/pre-step',
    async ({ agent, signal }, next) => {
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted) return decision
      const cwd = agent?.session?.header?.cwd
      // 规则分两层：**项目规则**（`<工作区>/.dsh/rules`）在前，**全局规则**在后。
      // 顺序即优先级：预算不够时先让位的永远是全局规则。
      const [projectRules, globalRules] = await Promise.all([
        typeof cwd === 'string' && cwd.trim() !== ''
          ? listRules({ scope: 'project', workspace: cwd }).catch(() => [])
          : Promise.resolve([]),
        listRules(),
      ])
      const rules = renderInjection([...projectRules, ...globalRules], MAX_INJECT_BYTES)
      if (rules === undefined) return decision
      const stamp = digest(rules)
      const seen = lastInjected.get(agent.session) ?? {}
      if (seen.stamp === stamp) return decision
      lastInjected.set(agent.session, { ...seen, stamp })
      return { kind: 'enter', messages: [...decision.messages, pluginMessage(rules)] }
    },
    { prepend: true },
  )

  // 提示词优化只被输入框按钮用到，用 ctx.inject 单独等 llm：服务缺席时插件照旧加载，
  // 优化按钮退回「不可用」，不影响规则 / MCP。
  ctx.inject(['llm'], (llmCtx) => {
    runtime.optimize = new PromptOptimizer(llmCtx)
  })
  ctx.inject(['agentDefaultModel'], (modelCtx) => {
    runtime.readDefaultModel = () => modelCtx.agentDefaultModel?.currentSelection?.()
  })

  // MCP 服务器现在是 profile patch 里的官方行，挂载与重连都由 Loader 负责。
  // 接上官方 profile 服务即可（loader 读行与真实状态，profileContext 给出 patch 路径与目录）。
  ctx.inject(['loader', 'profileContext'], (profileCtx) => {
    runtime.mcp.connect({
      loader: profileCtx.loader,
      profileContext: profileCtx.profileContext,
      root: ctx.root,
    })
  })

  // 工具是「Agent 可自行设置」的那一半能力：只在 tools 服务存在时挂上。
  ctx.inject(['tools'], (toolsCtx) => {
    const dispose = registerTools(toolsCtx, runtime)
    toolsCtx.effect(() => dispose, 'z-dsh-control-center tools')
  })

  // 不要在这里读 `ctx` 上没声明过的字段：cordis 的 Context 是 proxy，读一个不在 `inject` 里的
  // 名字会抛 `cannot get property "X" without inject`，让整个插件树加载失败（桌面进 safe mode）。
  // 测试接缝走普通函数参数，不要走 ctx。
  ctx.effect(() => registerApi(ctx, runtime), 'z-dsh-control-center api')
}

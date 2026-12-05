/**
 * 面向模型的控制中心工具（精简后只有「规则 + MCP」）。
 *
 * 权限分级：
 * - **自行可用**：MCP 增删改启停——用户已授权的配置动作，模型可直接做；
 * - **必须审批**：`z_dsh_control_center_rule_write` / `z_dsh_control_center_rule_delete` 通过
 *   `tools/pre-execute` 返回 `{ kind: 'ask' }` 交给用户确认。规则是「用户对 AI 的约束」，
 *   让 AI 悄悄改自己的约束是唯一不可接受的一类写入。
 *
 * 审批档位由用户在「规则」页自己选（`settings.rules.approval`，见 settings.js）。
 * 「每次询问」时闸门自己弹一个四按钮的框（`ctx.userQuestions.ask`），答完由插件自己记状态；
 * 通道不可用时退回平台的审批通道。
 *
 * @module z-dsh-control-center/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { RULES_DIR, projectRulesDir } from './paths.js'
import { readSettings, writeSettings } from './settings.js'
import { listRules, readRule, writeRule, deleteRule } from './store.js'
import { SETTLE_MS, withDeadline } from './mcp.js'

/** 需要用户在对话里审批的工具名（规则写入）。 */
export const APPROVAL_REQUIRED = ['z_dsh_control_center_rule_write', 'z_dsh_control_center_rule_delete']

/** MCP 行在 Loader 里的状态 → 中文说法。 */
const MCP_STATE_TEXT = { mounted: '已挂载', disabled: '已停用', error: '未激活', pending: '等待中' }

/**
 * 「每次询问」时弹框上的按钮，顺序即按钮顺序。
 *
 * `needsCwd: true` 的那一项只在知道会话工作目录时才出现。
 */
export const RULE_APPROVAL_CHOICES = [
  { label: '本轮对话中始终允许', description: '这一轮对话里不再问；重启 DSH 桌面后重新开始询问。' },
  { label: '此工作区内始终允许', description: '这个工作区里以后都不再问；可在「规则」页清除。', needsCwd: true },
  { label: '禁止一次', description: '只拒绝这一次，下次照样问你。' },
  { label: '禁止且不再询问', description: '把「规则」页的审批档位改成「禁止且不再询问」。' },
]

/** 弹框按钮 → 闸门动作。 */
export const RULE_APPROVAL_ACTIONS = {
  '本轮对话中始终允许': 'allow-session',
  '此工作区内始终允许': 'allow-workspace',
  '禁止一次': 'deny-once',
  '禁止且不再询问': 'deny-always',
}

/** 「本轮对话中始终允许」的记忆：进程内有效，键是会话对象。 */
const sessionAllows = new WeakSet()

/**
 * 用平台的「提问」通道弹一个四按钮的审批框。
 *
 * @returns `{ action }` 或 `undefined`（通道不可用，调用方退回平台审批）。
 */
async function askRuleApproval(ctx, exec, cwd) {
  const questions = ctx.get?.('userQuestions')
  if (typeof questions?.ask !== 'function' || exec.agent === undefined) return undefined
  const verb = exec.name === 'z_dsh_control_center_rule_delete' ? '删除' : '写入'
  // 平台把工具参数放在 exec.arguments 上（没有 exec.args）。
  const params = exec.arguments
  const told = [params?.name, params?.file].find((value) => typeof value === 'string' && value.trim() !== '')
  const target = told === undefined ? '规则' : `「${told.trim()}」`
  const options = RULE_APPROVAL_CHOICES.filter((choice) => choice.needsCwd !== true || cwd !== '').map(
    ({ label, description }) => ({ label, description }),
  )
  let answer
  try {
    answer = await questions.ask({
      agent: exec.agent,
      signal: exec.signal,
      questions: [
        {
          id: 'rule-approval',
          header: `控制中心：AI 想${verb}${target}`,
          question: `是否允许 AI ${verb}${target}？`,
          options,
        },
      ],
    })
  } catch {
    return undefined
  }
  const reply = answer?.answers?.[0]
  if (reply === undefined || reply.skipped === true) return { action: 'skipped' }
  const selected = Array.isArray(reply.selected) ? reply.selected[0] : undefined
  const action = RULE_APPROVAL_ACTIONS[selected]
  if (action !== undefined) return { action }
  return { action: 'unknown', custom: typeof reply.custom === 'string' ? reply.custom : '' }
}

/** 文本型输出：所有工具都返回人/模型都能直接读的一段文本。 */
const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

/** 规则作用域的公共参数。 */
const SCOPE_PARAMS = {
  scope: {
    type: 'string',
    enum: ['global', 'project'],
    description: 'global = 全局规则（对所有工作区生效）；project = 项目规则（只对该工作区生效）。缺省 global。',
  },
  workspace: {
    type: 'string',
    description: '项目规则的绝对路径（scope=project 时必填）。通常就是当前会话的工作目录。',
  },
}

/** 把规则作用域参数解成 store 认识的形状。 */
function scopeOf(args) {
  return args.scope === 'project' ? { scope: 'project', workspace: String(args.workspace ?? '').trim() } : undefined
}

/** 规则的一行简介。 */
function ruleLine(rule) {
  const mode = rule.mode === 'always' ? '强加载' : '按需'
  const on = rule.enabled === false ? '停用' : '启用'
  const description = rule.description === '' ? '' : ` — ${rule.description}`
  return `- ${rule.name}（${rule.file}｜${mode}｜${on}｜${(rule.bytes / 1024).toFixed(1)} KB）${description}`
}

/** 解析传入的 `KEY=VALUE` / 对象两种环境变量写法。 */
function toRecord(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'object' && !Array.isArray(value)) return value
  const out = {}
  for (const line of String(value).split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf('=')
    if (index <= 0) continue
    out[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
  }
  return out
}

/**
 * 注册全部控制中心工具与规则审批闸门。
 *
 * @param ctx - 已具备 `tools` 服务的上下文。
 * @param runtime - 插件运行时（MCP 管理器）。
 * @returns disposer 数组的清理函数。
 */
export function registerTools(ctx, runtime) {
  const disposers = []
  /**
   * 统一的注册入口。`opts.mutating(args)` 判定本次调用是否落盘。
   */
  const add = (tool, opts = {}) => {
    const execute =
      opts.mutating === undefined
        ? tool.execute
        : async (args, exec) => {
            const result = await tool.execute(args, exec)
            if (opts.mutating(args)) runtime.bumpRevision?.()
            return result
          }
    disposers.push(ctx.tools.register(defineTool({ ...tool, execute })))
  }

  /* ─────────────────────────── 概览 ─────────────────────────── */

  add({
    name: 'z_dsh_control_center_overview',
    description: [
      '看一眼 DSH 控制中心里规则和 MCP 服务器的现状。',
      '需要改动任何配置之前先调它，避免凭猜测下手。',
    ].join(''),
    parameters: {
      workspace: { type: 'string', description: '要看项目规则的工作区绝对路径（通常是当前会话工作目录）。' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const workspace = String(args.workspace ?? '').trim()
      const [globalRules, projectRules, mcp] = await Promise.all([
        listRules(),
        workspace === '' ? Promise.resolve([]) : listRules({ scope: 'project', workspace }),
        runtime.mcp.list(),
      ])
      const lines = [
        `数据根目录：${RULES_DIR.replace(/[\\/]rules$/, '')}`,
        `全局规则 ${globalRules.length} 条（${globalRules.filter((rule) => rule.enabled !== false).length} 条启用）：`,
        ...globalRules.map(ruleLine),
      ]
      if (workspace !== '') {
        lines.push(`项目规则目录：${projectRulesDir(workspace)}（${projectRules.length} 条）：`)
        lines.push(...projectRules.map(ruleLine))
      }
      const owned = mcp.servers.filter((server) => server.managed)
      lines.push(
        `MCP 服务器 ${owned.length} 个（官方行）：${
          owned.map((server) => `${server.name}(${MCP_STATE_TEXT[server.status.state] ?? server.status.state})`).join('、') || '（无）'
        }`,
      )
      return lines.join('\n')
    },
  })

  /* ─────────────────────────── 规则 ─────────────────────────── */

  add({
    name: 'z_dsh_control_center_rule_list',
    description: '列出规则（global = 全局规则；project = 某个工作区的项目规则）。只读，不需要审批。',
    parameters: {
      ...SCOPE_PARAMS,
      includeBody: { type: 'boolean', description: '是否连正文一起返回（默认只给名称/描述/模式/大小）。' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const rules = await listRules(scopeOf(args))
      if (rules.length === 0) return '（没有规则）'
      const lines = rules.map(ruleLine)
      if (args.includeBody === true) {
        for (const rule of rules) {
          const full = await readRule(rule.file, scopeOf(args))
          if (full !== undefined) lines.push('', `### ${full.name}`, full.body)
        }
      }
      return lines.join('\n')
    },
  })

  add({
    name: 'z_dsh_control_center_rule_write',
    description: [
      '新建或覆盖一条规则。规则是**用户对 AI 的约束**，因此这个调用必须由用户在对话里点同意才会执行；',
      '被拒绝时不要重试，改为把想加的内容说给用户听，让他自己决定。',
      'scope=global 写全局规则；scope=project + workspace 写该工作区的项目规则。',
    ].join(''),
    parameters: {
      ...SCOPE_PARAMS,
      file: { type: 'string', description: '要覆盖的规则文件名（如 `01-代码治理.md`）；留空表示新建。' },
      name: { type: 'string', required: true, description: '规则名称。' },
      mode: { type: 'string', required: true, enum: ['always', 'ondemand'], description: 'always = 正文注入每个会话（强加载）；ondemand = 只给名称+描述+绝对路径，模型按需读取。' },
      body: { type: 'string', required: true, description: '规则正文（Markdown）。' },
      description: { type: 'string', description: '一句话说明这条规则管什么。' },
      enabled: { type: 'boolean', description: '是否启用，默认 true。' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const scope = scopeOf(args)
      const rule = await writeRule(
        {
          file: args.file,
          name: args.name,
          mode: args.mode,
          body: args.body,
          description: args.description ?? '',
          enabled: args.enabled !== false,
        },
        scope,
      )
      return `已保存${scope === undefined ? '全局' : '项目'}规则「${rule.name}」→ ${rule.path}`
    },
  }, { mutating: () => true })

  add({
    name: 'z_dsh_control_center_rule_delete',
    description: '删除一条规则（物理删除）。同样需要用户在对话里同意。',
    parameters: {
      ...SCOPE_PARAMS,
      file: { type: 'string', required: true, description: '要删除的规则文件名。' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const scope = scopeOf(args)
      await deleteRule(String(args.file), scope)
      return `已删除规则 ${args.file}`
    },
  }, { mutating: () => true })

  /* ─────────────────────────── MCP ─────────────────────────── */

  add({
    name: 'z_dsh_control_center_mcp',
    description: [
      '管理 MCP 服务器。每台服务器是 profile `cordis.patch.yml` 里的一条官方 `@deepseek-ai/dsh-mcp-client` 行，',
      '挂载、重连、卸载都由官方 Loader 负责，改完立即生效，不需要重启。',
      'action：list / add / update / remove / enable / disable / reload / migrate。',
      'add 与 update 需要 name 与 transport（stdio 要 command，streamable-http 要 url）。',
      'migrate：把旧 `~/.dsh/mcp.json` 里的服务器搬成官方行（同名跳过，旧文件保留）。',
    ].join(''),
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'add', 'update', 'remove', 'enable', 'disable', 'reload', 'migrate'] },
      name: { type: 'string', description: '服务器名（工具会以 mcp__<名称>__<工具> 出现）。' },
      transport: { type: 'string', enum: ['stdio', 'streamable-http'], description: '传输方式，默认 stdio。' },
      command: { type: 'string', description: 'stdio 的启动命令，如 npx / uvx / 绝对路径。' },
      args: { type: 'array', description: 'stdio 的启动参数。', items: { type: 'string' } },
      env: { type: 'string', description: 'stdio 的环境变量，一行一个 KEY=VALUE。' },
      cwd: { type: 'string', description: 'stdio 的工作目录（可选）。' },
      url: { type: 'string', description: 'streamable-http 的服务地址。' },
      headers: { type: 'string', description: 'streamable-http 的请求头，一行一个 KEY=VALUE。' },
      toolCallTimeoutMs: { type: 'integer', description: '单次调用超时（毫秒）。' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const { servers, error } = await runtime.mcp.list()
      if (error !== undefined) throw new Error(error)
      const owned = servers.filter((server) => server.managed)
      const name = String(args.name ?? '').trim()
      switch (args.action) {
        case 'list':
          return owned.length === 0
            ? '（没有登记 MCP 服务器）'
            : owned
                .map((server) => {
                  const how = server.transport === 'stdio' ? `${server.command} ${(server.args ?? []).join(' ')}` : server.url
                  const state = MCP_STATE_TEXT[server.status.state] ?? server.status.state
                  return `- ${server.name}（${server.transport}｜${state}）${how}`
                })
                .join('\n')
        case 'add':
        case 'update': {
          if (name === '') throw new Error('必须提供 name')
          const incoming = owned.find((server) => server.name === name)
          const transport = args.transport ?? incoming?.transport ?? 'stdio'
          await withDeadline(
            runtime.mcp.save({
              name,
              enabled: incoming?.enabled !== false,
              transport,
              command: args.command ?? incoming?.command,
              args: args.args ?? incoming?.args,
              env: toRecord(args.env) ?? incoming?.env,
              cwd: args.cwd ?? incoming?.cwd,
              url: args.url ?? incoming?.url,
              headers: toRecord(args.headers) ?? incoming?.headers,
              toolCallTimeoutMs: args.toolCallTimeoutMs ?? incoming?.toolCallTimeoutMs,
            }),
            SETTLE_MS,
          )
          return `${args.action === 'add' ? '已添加' : '已更新'} MCP 服务器 ${name}（${transport}），已交给官方 Loader 重载。`
        }
        case 'remove': {
          if (name === '') throw new Error('必须提供 name')
          await withDeadline(runtime.mcp.remove(name), SETTLE_MS)
          return `已删除 MCP 服务器 ${name}`
        }
        case 'enable':
        case 'disable': {
          if (name === '') throw new Error('必须提供 name')
          if (!owned.some((server) => server.name === name)) throw new Error(`MCP 服务器 ${name} 不存在`)
          await withDeadline(runtime.mcp.setEnabled(name, args.action === 'enable'), SETTLE_MS)
          return `已${args.action === 'enable' ? '启用' : '停用'} MCP 服务器 ${name}`
        }
        case 'migrate': {
          const result = await withDeadline(runtime.mcp.migrate(), SETTLE_MS)
          if (result === undefined) return '迁移已在后台进行，稍后用 action=list 看结果。'
          if (result.error !== undefined) throw new Error(`旧 mcp.json 无法解析：${result.error}`)
          const lines = []
          if (result.added.length > 0) lines.push(`已迁移 ${result.added.length} 个：${result.added.join('、')}`)
          if (result.skipped.length > 0) lines.push(`同名跳过 ${result.skipped.length} 个：${result.skipped.join('、')}`)
          return lines.join('；') || '旧 mcp.json 里没有可迁移的服务器。'
        }
        default: {
          await withDeadline(runtime.mcp.sync(), SETTLE_MS)
          return '已让官方 Loader 重新核对 MCP 行。'
        }
      }
    },
  }, { mutating: (args) => !['list', 'reload'].includes(args.action) })

  /* ─────────────────────────── 规则审批闸门 ─────────────────────────── */

  disposers.push(
    // 闸门是 async 的：档位存在磁盘设置里，得先读出来再决定。
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (!APPROVAL_REQUIRED.includes(exec.name)) return next()

      const settings = await readSettings()
      const mode = settings.rules.approval

      if (mode === 'allow') return next()
      if (mode === 'deny-always') {
        return {
          kind: 'deny',
          reason: `控制中心：规则写入审批被设为「禁止且不再询问」，${exec.name} 不会执行。想让我改规则，请在「规则」页把审批改成「每次询问」或「始终允许」。`,
        }
      }

      const session = exec.agent?.session
      const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : ''
      if (session !== undefined && sessionAllows.has(session)) return next()
      if (cwd !== '' && settings.rules.allowedWorkspaces.includes(cwd)) return next()

      const asked = await askRuleApproval(ctx, exec, cwd)
      if (asked !== undefined) {
        if (asked.action === 'allow-session') {
          if (session !== undefined) sessionAllows.add(session)
          return next()
        }
        if (asked.action === 'allow-workspace') {
          await writeSettings({
            rules: { allowedWorkspaces: [...new Set([...settings.rules.allowedWorkspaces, cwd])] },
          }).catch(() => {})
          return next()
        }
        if (asked.action === 'deny-once') {
          return {
            kind: 'deny',
            reason: `控制中心：你在审批弹框里选了「禁止一次」，所以这次没有执行 ${exec.name}；下次还会先问你。`,
          }
        }
        if (asked.action === 'deny-always') {
          await writeSettings({ rules: { approval: 'deny-always' } }).catch(() => {})
          return {
            kind: 'deny',
            reason: `控制中心：你在审批弹框里选了「禁止且不再询问」，${exec.name} 不会执行；想恢复询问请在「规则」页把审批改成「每次询问」。`,
          }
        }
        const detail = typeof asked.custom === 'string' && asked.custom !== '' ? `你的回答是「${asked.custom}」` : '没有选择'
        return {
          kind: 'deny',
          reason: `控制中心：审批弹框没有给出可用的选择（${detail}），所以这次不会执行 ${exec.name}，档位也没变。`,
        }
      }

      // 弹框通道不可用 → 退回平台的审批通道。
      const approval = ctx.get?.('approval')
      const policy = approval?.effectivePolicy?.(session)
      if (policy === 'never') {
        if (exec.agent === undefined || typeof approval?.setPolicy !== 'function') {
          return {
            kind: 'deny',
            reason: `控制中心：当前会话的权限预设关闭了审批（approval=never），${exec.name} 会被平台自动拒绝，所以不会弹确认框。请把权限预设切成 workspace-write；也可以在「规则」页把审批设为「始终允许」。`,
          }
        }
        try {
          approval.setPolicy(exec.agent, 'ask')
        } catch (failure) {
          return {
            kind: 'deny',
            reason: `控制中心：这次想替你把本会话审批打开（${failure?.message ?? failure}），但没成功。请把权限预设切成 workspace-write；也可以在「规则」页把审批设为「始终允许」。`,
          }
        }
      }
      return {
        kind: 'ask',
        reason: `控制中心：${exec.name} 会修改规则（用户对 AI 的约束），需要你在对话里确认后才执行。`,
      }
    }),
  )

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 卸载期的清理失败不该阻断其他 disposer。
      }
    }
  }
}

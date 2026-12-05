/**
 * MCP 接入：**走官方方式**。
 *
 * 每台服务器在 profile 的 `cordis.patch.yml` 里占一行 `@deepseek-ai/dsh-mcp-client`，
 * 由官方 Loader 挂载、重连、卸载；本插件只做两件事：**把这一行写对**、**把状态读出来**。
 * 自己不再 `ctx.plugin()` 挂任何 MCP 客户端。
 *
 * ## 为什么换掉旧实现
 *
 * 旧实现是「自建 `~/.dsh/mcp.json` + 运行时动态挂载」。协议本身是官方的（用官方
 * `@deepseek-ai/dsh-mcp-client` 与官方 SDK），但**接入方式**不是：动态挂载绕开了 Loader，
 * 于是配置不在 profile 里、官方「插件」页看不到这些服务器，重连、配置热重载、
 * 工具代际原子交换这些官方生命周期也全都要自己再实现一遍（还要自己处理超时与卡死）。
 *
 * 官方的声明形状见随附模板
 * `@deepseek-ai/dsh-agent-preset/skills/cordis-plugin-development/templates/mcp/cordis.patch.yml`：
 *
 * ```yaml
 * - insert:
 *     - id: demo-mcp
 *       name: '@deepseek-ai/dsh-mcp-client'
 *       config:
 *         serverName: demo
 *         transport: streamable-http
 *         url: http://127.0.0.1:3000/mcp
 *         failOnStartupError: true
 * ```
 *
 * 本模块按同一形状生成行，只是把同一批行收进一对标记之间，方便整块替换。
 *
 * ## 写入与重载都走官方原语
 *
 * - 写盘：`@deepseek-ai/dsh-atomic-write` 的 `withFileLock` + `writeFileAtomic`
 *   （与官方 `config-editor` / `plugin-manager` 同一把锁、同一种落盘方式）；
 * - 重载：`@deepseek-ai/dsh-app-boot` 的 `readProfilePatches` + `reconcileProfilePatches`
 *   （官方 `config-editor` 保存后走的正是这条路径，不依赖 HMR 是否开着）。
 *
 * **块外内容一个字节都不碰**：托管块整块重写，用户自己的行、注释、`!!js` 表达式原样保留。
 *
 * @module z-dsh-control-center/mcp
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { composeEntries, readProfilePatches, reconcileProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { MCP_FILE } from './paths.js'
import { readMcp, normalizeServer } from './store.js'

/** 官方 MCP 客户端插件名——所有托管行都指向它。 */
export const MCP_MODULE = '@deepseek-ai/dsh-mcp-client'

/** 托管行 id 前缀：`mcp-<serverName>`。 */
const ROW_PREFIX = 'mcp-'

/** 托管块起止标记。用注释承载，所以不影响 YAML 语义，也能被人肉眼找到。 */
const BLOCK_BEGIN = '# >>> z-dsh-control-center: MCP 服务器（本块由控制中心生成，请勿手工编辑） >>>'
const BLOCK_END = '# <<< z-dsh-control-center: MCP 服务器 <<<'

/** profile patch 的文件名（用于错误消息）。 */
const PATCH_LABEL = 'profile 的 cordis.patch.yml'

/** cordis Fiber 的 ACTIVE 状态值：只有它代表这一行真的挂上了。 */
const FIBER_ACTIVE = 2

/** `- id: mcp-xxx` 行（只在本模块生成的缩进形状里匹配）。 */
const ROW_ID_PATTERN = /^\s*-\s+id:\s*'?(mcp-[A-Za-z0-9_-]+)'?\s*$/gm

/**
 * 一个 YAML 标量。
 *
 * 只输出三种形状：数字、布尔、单引号字符串。字符串一律单引号——`''` 转义在 YAML 里是
 * 标准的单引号转义，比裸标量安全（Windows 路径里的 `C:\...`、`#`、`:` 都不会被误读）。
 *
 * @param value - 任意标量值。
 * @returns YAML 文本。
 */
function scalar(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return `'${String(value).replace(/'/g, "''")}'`
}

/** 托管行的 id。 */
export function rowId(name) {
  return `${ROW_PREFIX}${name}`
}

/**
 * 一次 MCP 写操作最多等多久（毫秒）。
 *
 * 「加锁落盘 + 官方增量重载」是一段：落盘必须等（配置错了要立刻报出来），但重载要等服务器真的连上
 * ——本地子进程要握手、远端服务要建连，慢的能拖到 SDK 的 60 秒上限。超时**不算失败**：
 * 调用方先拿到当前状态返回，那次重载在后台继续，结束时由 `onSettled` 通知页面刷新。
 */
export const SETTLE_MS = 15000

/**
 * 等一个 promise，但最多等 `ms` 毫秒；超时返回 `undefined`。
 *
 * @param promise - 被等待的操作。
 * @param ms - 等待上限。
 * @returns 操作结果，或超时时的 `undefined`。
 */
export async function withDeadline(promise, ms) {
  // 超时之后那次操作仍会 settle：先挂一个 catch，免得它变成 unhandled rejection。
  promise.catch(() => {})
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))])
}

/**
 * 把一台服务器渲染成一行 `- insert:` 补丁。
 *
 * @param server - 已规范化的服务器条目（见 `store.js` 的 `normalizeServer`）。
 * @returns YAML 文本（行尾带 `\n`）。
 */
function renderRow(server) {
  const config = { serverName: server.name, transport: server.transport }
  if (server.transport === 'stdio') {
    config.command = server.command
    config.args = server.args ?? []
    if (Object.keys(server.env ?? {}).length > 0) config.env = server.env
    if (server.cwd !== undefined) config.cwd = server.cwd
  } else {
    config.url = server.url
    if (Object.keys(server.headers ?? {}).length > 0) config.headers = server.headers
  }
  if (server.toolCallTimeoutMs !== undefined) config.toolCallTimeoutMs = server.toolCallTimeoutMs
  if (server.failOnStartupError === true) config.failOnStartupError = true

  const lines = [
    '- insert:',
    `    - id: ${scalar(rowId(server.name))}`,
    ...(server.enabled === false ? ['      disabled: true'] : []),
    `      name: ${scalar(MCP_MODULE)}`,
    '      config:',
  ]
  for (const [key, value] of Object.entries(config)) {
    if (Array.isArray(value)) {
      if (value.length === 0) continue
      lines.push(`        ${key}:`)
      for (const item of value) lines.push(`          - ${scalar(item)}`)
      continue
    }
    if (value !== null && typeof value === 'object') {
      lines.push(`        ${key}:`)
      for (const [childKey, childValue] of Object.entries(value)) {
        lines.push(`          ${String(childKey)}: ${scalar(childValue)}`)
      }
      continue
    }
    lines.push(`        ${key}: ${scalar(value)}`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * 渲染整个托管块。
 *
 * @param servers - 服务器数组。
 * @returns 块文本；**没有服务器时返回空串**，表示「把块整块删掉」。
 */
export function renderBlock(servers) {
  if (servers.length === 0) return ''
  return `${BLOCK_BEGIN}\n${servers.map(renderRow).join('')}${BLOCK_END}\n`
}

/** 去掉空行与注释后的实质内容。 */
function substance(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .join('\n')
    .trim()
}

/**
 * 把托管块合进 patch 文本。
 *
 * 三种情况：
 * 1. 已有托管块 → 整块替换（块外内容原样保留）；
 * 2. 没有托管块且文件里**没有别的实质内容**（空文件、只有注释、或只有 `[]`）→ 整份换成托管块。
 *    必须整份换：`[]` 是官方「本层不生效」的写法，在它后面再拼一个序列项就是非法 YAML；
 * 3. 其余情况 → 追加到文件末尾。
 *
 * @param text - 现存的 patch 文本。
 * @param block - `renderBlock()` 的结果（空串表示删除托管块）。
 * @returns 新的 patch 文本。
 */
export function mergeBlock(text, block) {
  const begin = text.indexOf(BLOCK_BEGIN)
  if (begin >= 0) {
    const end = text.indexOf(BLOCK_END, begin)
    if (end < 0) throw new Error(`${PATCH_LABEL} 里的 MCP 托管块缺少结束标记，请手工修复后再试`)
    const merged = `${text.slice(0, begin)}${block}${text.slice(end + BLOCK_END.length)}`
    return substance(merged) === '' ? '[]\n' : merged.replace(/^\n+/, '')
  }
  if (substance(text) === '' || substance(text) === '[]') return block === '' ? '[]\n' : block
  const base = text.endsWith('\n') ? text : `${text}\n`
  return block === '' ? base : `${base}\n${block}`
}

/** 读托管块里登记的行 id（只认本模块生成的形状）。 */
function blockRowIds(text) {
  const begin = text.indexOf(BLOCK_BEGIN)
  if (begin < 0) return []
  const end = text.indexOf(BLOCK_END, begin)
  const region = end < 0 ? text.slice(begin) : text.slice(begin, end)
  return [...region.matchAll(ROW_ID_PATTERN)].map((match) => match[1])
}

/** 把一个 loader 行读成服务器条目；缺字段时给出可编辑的兜底值。 */
function entryToServer(entry) {
  const config = entry?.options?.config ?? {}
  const fallback = String(entry?.options?.id ?? '').replace(ROW_PREFIX, '')
  const server = {
    name: String(config.serverName ?? fallback),
    enabled: entry?.disabled !== true,
    transport: config.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
  }
  if (config.transport === 'streamable-http') {
    server.url = config.url
    server.headers = config.headers ?? {}
  } else {
    server.command = config.command
    server.args = Array.isArray(config.args) ? config.args : []
    server.env = config.env ?? {}
    if (config.cwd !== undefined) server.cwd = config.cwd
  }
  if (config.toolCallTimeoutMs !== undefined) server.toolCallTimeoutMs = config.toolCallTimeoutMs
  if (config.failOnStartupError === true) server.failOnStartupError = true
  return server
}

/** 去掉读出来的元字段（`rowId` / `managed` / `status`），只留可写回的配置。 */
function writable(server) {
  const { rowId: _rowId, managed: _managed, status: _status, ...rest } = server
  return rest
}

/**
 * MCP 行管理器。
 *
 * 浏览器侧与 Agent 工具都通过它读写；真正的挂载由官方 Loader 负责，所以这里**没有**
 * 「挂载中」的中间态，读到的状态就是 Loader 里的真实状态。
 */
export class McpRuntime {
  /**
   * @param ctx - 插件上下文（profile 根 realm）。
   * @param options - 测试接缝：可以直接注入 `loader` / `profileContext` / `root`。
   */
  constructor(ctx, options = {}) {
    this.ctx = ctx
    /** 由 `ctx.inject(['loader','profileContext'])` 接上；缺任何一个都表示这个组合没有官方 profile 服务。 */
    this.loader = options.loader
    this.profileContext = options.profileContext
    this.root = options.root
    /** 最近一次写入/重载的问题（挂载失败的官方诊断会落到这里）。 */
    this.status = new Map()
    /** 对账结束回调：API 层用它 bump revision，让开着的页面自己刷新。 */
    this.onSettled = undefined
  }

  /** 官方 profile 服务是否就位。 */
  get ready() {
    return this.loader !== undefined && this.profileContext !== undefined
  }

  /** profile patch 的绝对路径；不可用时给 `undefined`。 */
  get patchPath() {
    return this.profileContext?.patchPath
  }

  /** 接上官方服务（由 `ctx.inject` 调用）。 */
  connect({ loader, profileContext, root }) {
    this.loader = loader
    this.profileContext = profileContext
    this.root = root ?? this.ctx?.root
  }

  /** 读 profile patch 文本；文件不存在时给 `[]`（官方「本层不生效」的写法）。 */
  async readPatch() {
    if (this.patchPath === undefined) throw new Error('当前组合没有可写的 profile patch')
    try {
      return await readFile(this.patchPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return '[]\n'
      throw error
    }
  }

  /**
   * 磁盘上声明的官方 MCP 行（**声明**的真源，不是 Loader）。
   *
   * Loader 只有在重载成功之后才有这些行；而设置页要回答的是「配置里写了什么」——
   * 刚写进去、激活失败的那一行恰恰最需要被看到（状态显示为 `error`），所以行本身从
   * patch 组合里读（官方 `composeEntries` 会把 `insert` 展开成扁平行），Loader 只负责
   * 回答「活了没有」。
   */
  declaredRows() {
    const layers = readProfilePatches('dsh', this.profileContext)
    return composeEntries([layers]).filter((row) => row?.name === MCP_MODULE)
  }

  /** Loader 里活着的官方行，按行 id 索引（**状态**的真源）。 */
  loaderRows() {
    const map = new Map()
    if (this.loader === undefined) return map
    for (const entry of this.loader.entries()) {
      if (entry?.options?.name === MCP_MODULE) map.set(String(entry.options.id), entry)
    }
    return map
  }

  /** 一行在 Loader 里的真实状态。 */
  statusOf(entry) {
    if (entry === undefined) return { state: 'error', error: '这一行已不在 Loader 里：配置没生效或被更高层覆盖' }
    if (entry.disabled === true) return { state: 'disabled' }
    const fiber = entry.fiber
    if (fiber === undefined) return { state: 'error', error: '未激活：启动时被拒绝或加载失败，详见启动日志' }
    if (fiber.state === FIBER_ACTIVE) return { state: 'mounted' }
    return { state: 'pending' }
  }

  /**
   * 列出服务器（托管 + 用户自己写的）。
   *
   * 声明取 patch、状态取 Loader：
   * - **托管**：行 id 出现在本插件托管块里 → 可改、可删、可停用；
   * - **外来**：profile（或更高层）里手工写的官方行 → 只读展示。
   *
   * @returns `{ servers, error? }`：`servers` 里每项带 `status` 与 `managed`。
   */
  async list() {
    if (!this.ready) {
      return { servers: [], error: '当前组合没有官方 loader / profileContext 服务，无法管理 MCP 行' }
    }
    let patchText
    try {
      patchText = await this.readPatch()
      this.patchText = patchText
    } catch (error) {
      return { servers: [], error: `读取 ${PATCH_LABEL} 失败：${error?.message ?? String(error)}` }
    }
    let declared
    try {
      declared = this.declaredRows()
    } catch (error) {
      return { servers: [], error: `解析 ${PATCH_LABEL} 失败：${error?.message ?? String(error)}` }
    }
    const managedIds = new Set(blockRowIds(patchText))
    const live = this.loaderRows()
    const servers = []
    const seen = new Set()
    for (const row of declared) {
      const id = String(row.id ?? '')
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      servers.push({
        ...entryToServer({ options: row, disabled: row.disabled }),
        rowId: id,
        managed: managedIds.has(id),
        status: this.statusOf(live.get(id)),
      })
    }
    // Loader 里还活着、但 patch 列表里读不到的行（例如启动快照带进来的 overlay）：也列出来，
    // 别让人以为它凭空消失了。
    for (const [id, entry] of live) {
      if (seen.has(id)) continue
      servers.push({
        ...entryToServer(entry),
        rowId: id,
        managed: managedIds.has(id),
        status: this.statusOf(entry),
      })
    }
    servers.sort((a, b) => String(a.rowId).localeCompare(String(b.rowId)))
    return { servers }
  }

  /**
   * 把当前托管行整体重写成 `servers`（官方原语：加锁 → 原子落盘 → 官方重载）。
   *
   * @param servers - 目标服务器数组（已规范化）。
   * @param ids - 需要强制重载的行 id。
   * @returns 重载的官方诊断列表。
   */
  async write(servers, ids) {
    if (!this.ready) throw new Error('当前组合没有官方 loader / profileContext 服务，无法写 MCP 行')
    const patchPath = this.patchPath
    const block = renderBlock(servers)
    const run = async () => {
      await withFileLock(join(this.profileContext.dir, 'package.json'), async () => {
        let before
        try {
          before = await readFile(patchPath, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          before = '[]\n'
        }
        await writeFileAtomic(patchPath, mergeBlock(before, block), { mode: 0o600 })
      })
      return this.apply(ids)
    }
    // HMR 也在监视这份 patch。跟官方 config-editor 一样，把「写盘 + 重载」整段交给 HMR 串行化，
    // 免得它自己的监视回调与本次重载互相穿插。
    const hmr = this.ctx?.get?.('hmr')
    return hmr === undefined ? run() : hmr.runExclusive(run)
  }

  /**
   * 按磁盘上的 patch 让官方 Loader 重载。
   *
   * 走的是官方 `config-editor` 保存后的同一条路径：`readProfilePatches` 读回磁盘上的补丁列表，
   * `reconcileProfilePatches` 做增量重载（新建 / 重载 / 卸载），因此**不依赖 HMR 是否开启**。
   *
   * @param ids - 需要强制重载的行 id；新行必须点名，否则不会被判定为「刚引入的失败」。
   */
  async apply(ids = []) {
    const patches = readProfilePatches('dsh', this.profileContext)
    try {
      const diagnostics = await reconcileProfilePatches(this.root, patches, 'dsh', ids)
      this.status.delete('__sync__')
      return diagnostics ?? []
    } catch (error) {
      // 官方把「这一轮新引入的激活失败」当异常抛出。写盘已经成功，用户要的是原因而不是回滚，
      // 所以这里记进状态继续往下走，设置页会把诊断显示在对应服务器上。
      const message = `重载 MCP 行失败：${error?.message ?? String(error)}`
      this.status.set('__sync__', { state: 'error', error: message })
      return [message]
    } finally {
      // 重载可能超过 HTTP 的等待上限（`withDeadline` 只放弃等待，不取消这次重载），
      // 所以重载真正结束时通知一次，让开着的设置页自己重拉状态。
      this.onSettled?.()
    }
  }

  /** 重新读一遍磁盘上的 patch 并重载（「重新加载」按钮）。 */
  async sync() {
    if (!this.ready) return []
    this.status.delete('__sync__')
    const { servers } = await this.list()
    const ids = servers.filter((server) => server.managed).map((server) => server.rowId)
    return this.apply(ids)
  }

  /** 新增或更新一台服务器（按名字定位；命中就整行重写，没命中就追加）。 */
  async save(input) {
    const server = normalizeServer(input)
    const { servers } = await this.list()
    const others = servers.filter((item) => item.managed && item.name !== server.name).map(writable)
    return this.write([...others, server], [rowId(server.name)])
  }

  /** 删除一台服务器；行没了就不需要它再进强制重载名单。 */
  async remove(name) {
    const { servers } = await this.list()
    const next = servers.filter((item) => item.managed && item.name !== name).map(writable)
    return this.write(next, [])
  }

  /** 启用 / 停用一台服务器：改的是托管行自己的 `disabled` 字段，行仍然留在 profile 里。 */
  async setEnabled(name, enabled) {
    const { servers } = await this.list()
    if (!servers.some((item) => item.managed && item.name === name)) {
      throw new Error(`托管行里没有服务器 ${name}：可能已被删除，或它是手工写进 profile 的外来行`)
    }
    const next = servers
      .filter((item) => item.managed)
      .map((item) => ({ ...writable(item), enabled: item.name === name ? enabled === true : item.enabled !== false }))
    return this.write(next, [rowId(name)])
  }

  /** 旧 `~/.dsh/mcp.json` 里还有哪些服务器（迁移提示用）。 */
  async legacy() {
    const { servers, error } = await readMcp()
    return { servers, error }
  }

  /**
   * 把旧 `~/.dsh/mcp.json` 里的服务器迁移成官方行。
   *
   * 同名（按 serverName）已经存在的跳过；旧文件**保留不动**，迁移完由调用方决定是否归档。
   *
   * @returns `{ added, skipped, error? }`。
   */
  async migrate() {
    const { servers: legacyServers, error } = await readMcp()
    if (error !== undefined) return { added: [], skipped: [], error }
    const { servers } = await this.list()
    const existing = new Set(servers.filter((item) => item.managed).map((item) => item.name))
    const added = []
    const skipped = []
    for (const server of legacyServers) {
      if (existing.has(server.name)) skipped.push(server.name)
      else added.push(server)
    }
    if (added.length === 0) return { added, skipped }
    const next = [...servers.filter((item) => item.managed).map(writable), ...added]
    await this.write(next, added.map((server) => rowId(server.name)))
    return { added: added.map((server) => server.name), skipped }
  }

  /** 用一份完整名单替换所有托管行（扫描导入用得到：导入是「合并后整块重写」）。 */
  async replaceAll(servers) {
    const normalized = servers.map((server) => normalizeServer(server))
    return this.write(
      normalized,
      normalized.map((server) => rowId(server.name)),
    )
  }

  /** 旧接口：MCP 的挂载现在归 Loader，插件退出时没有东西要卸。 */
  async dispose() {}
}

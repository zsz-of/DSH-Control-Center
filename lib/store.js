/**
 * 文件 IO 层：把规则与 MCP 旧注册表落到 `~/.dsh` 磁盘上，并集中做校验。
 *
 * **为什么用 `node:fs` 而不是 `ctx.fs`**：DSH 的文件服务刻意只有十三个原语，
 * **不含删除、重命名、复制**。而规则的管理必然要删除条目，
 * 因此管理类插件无法建立在 `ctx.fs` 之上。本模块只操作规则目录与旧 MCP 文件，
 * 不触碰用户其他文件，以此控制影响面。
 *
 * 校验前置在这一层：任何非法输入在写盘之前就抛出（UI 能看到具体原因）。
 *
 * @module z-dsh-control-center/store
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MCP_FILE, DATA_ROOT, RULES_DIR, projectRulesDir } from './paths.js'
import { slugify } from './profile.js'
import { parseRule, serializeRule } from './rules.js'

/** MCP 服务器名的合法形状（与 `dsh-mcp-client` 的 Config 约束一致）。 */
const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

/** 把底层 errno 错误翻译成可读的消息，避免 UI 显示一长串堆栈。 */
function explain(error, what) {
  const code = error?.code
  if (code === 'ENOENT') return new Error(`${what}：文件或目录不存在`)
  if (code === 'EPERM' || code === 'EACCES') return new Error(`${what}：权限不足`)
  return new Error(`${what}：${error?.message ?? String(error)}`)
}

/** 读目录，目录不存在时返回空数组（首次使用是正常状态，不是错误）。 */
async function listDirOrEmpty(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw explain(error, `读取目录 ${dir}`)
  }
}

/** 确保目录存在。 */
async function ensureDir(dir) {
  try {
    await mkdir(dir, { recursive: true })
  } catch (error) {
    throw explain(error, `创建目录 ${dir}`)
  }
}

/* ──────────────────────────────── 规则 ──────────────────────────────── */

/**
 * 解析一个规则作用域：全局（`~/.dsh/rules`）或某个工作区（`<工作区>/.dsh/rules`）。
 *
 * @param scope - `{ scope?: 'global'|'project', workspace?: string }`。
 * @returns `{ dir, scope, workspace }`。
 */
function ruleScope(scope) {
  const isProject = scope?.scope === 'project'
  const workspace = isProject ? String(scope?.workspace ?? '').trim() : ''
  if (isProject && workspace.length === 0) throw new Error('项目规则必须指定工作区目录')
  return { dir: isProject ? projectRulesDir(workspace) : RULES_DIR, scope: isProject ? 'project' : 'global', workspace }
}

/**
 * 列出某个作用域的全部规则。
 *
 * 单个文件解析失败不会拖垮整个列表：失败的条目以 `error` 字段返回。
 *
 * @param scope - 见 {@link ruleScope}。
 * @returns 规则数组（按文件名排序），每条都带 `scope` / `workspace`。
 */
export async function listRules(scope) {
  const target = ruleScope(scope)
  const entries = await listDirOrEmpty(target.dir)
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
  const rules = []
  for (const file of files) {
    const path = join(target.dir, file)
    try {
      const text = await readFile(path, 'utf8')
      rules.push({ ...parseRule(file, text, path), scope: target.scope, workspace: target.workspace })
    } catch (error) {
      rules.push({
        file,
        path,
        name: file.replace(/\.md$/i, ''),
        description: '',
        mode: 'ondemand',
        enabled: false,
        body: '',
        extra: [],
        bytes: 0,
        scope: target.scope,
        workspace: target.workspace,
        error: error?.message ?? String(error),
      })
    }
  }
  return rules
}

/**
 * 读取单条规则；不存在时返回 `undefined`。
 */
export async function readRule(file, scope) {
  const target = ruleScope(scope)
  const path = join(target.dir, file)
  try {
    return { ...parseRule(file, await readFile(path, 'utf8'), path), scope: target.scope, workspace: target.workspace }
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw explain(error, `读取规则 ${file}`)
  }
}

/** 为一条新规则挑选不与现有文件冲突的文件名。 */
function availableRuleFile(name, existing) {
  const base = slugify(name)
  if (!existing.has(`${base}.md`)) return `${base}.md`
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}.md`
    if (!existing.has(candidate)) return candidate
  }
  throw new Error(`无法为「${name}」生成不冲突的文件名`)
}

/**
 * 新建或覆盖一条规则。
 */
export async function writeRule(input, scope) {
  const target = ruleScope(scope)
  const name = String(input.name ?? '').trim()
  if (name.length === 0) throw new Error('规则名称不能为空')
  const body = String(input.body ?? '')
  if (body.trim().length === 0) throw new Error('规则正文不能为空')
  const mode = input.mode === 'always' ? 'always' : 'ondemand'

  await ensureDir(target.dir)
  const existing = new Set((await listDirOrEmpty(target.dir)).map((entry) => entry.name))
  const file =
    typeof input.file === 'string' && input.file.length > 0
      ? (() => {
          if (!existing.has(input.file)) throw new Error(`规则 ${input.file} 不存在`)
          return input.file
        })()
      : availableRuleFile(name, existing)

  const current = await readRule(file, target)
  const rule = {
    file,
    path: join(target.dir, file),
    name,
    description: String(input.description ?? '').trim(),
    mode,
    enabled: input.enabled !== false,
    body: body.replace(/^\s*\n/, '').replace(/\s+$/, ''),
    extra: current?.extra ?? [],
  }
  try {
    await writeFile(rule.path, serializeRule(rule), 'utf8')
  } catch (error) {
    throw explain(error, `保存规则 ${file}`)
  }
  return { ...parseRule(file, serializeRule(rule), rule.path), scope: target.scope, workspace: target.workspace }
}

/**
 * 切换一条规则的启用状态。
 *
 * 刻意不复用 {@link writeRule}：开关只需要一个布尔，走这里保证「停用」绝不会因为少传字段而清空正文。
 */
export async function setRuleEnabled(file, enabled, scope) {
  const target = ruleScope(scope)
  const rule = await readRule(file, target)
  if (rule === undefined) throw new Error(`规则 ${file} 不存在`)
  const text = serializeRule({ ...rule, enabled: enabled !== false })
  try {
    await writeFile(rule.path, text, 'utf8')
  } catch (error) {
    throw explain(error, `切换规则 ${file}`)
  }
  return { ...parseRule(file, text, rule.path), scope: target.scope, workspace: target.workspace }
}

/**
 * 删除一条规则（物理删除，不留备份文件）。
 */
export async function deleteRule(file, scope) {
  const target = ruleScope(scope)
  const path = join(target.dir, file)
  try {
    await rm(path)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`规则 ${file} 不存在`)
    throw explain(error, `删除规则 ${file}`)
  }
}

/* ──────────────────────────────── MCP ──────────────────────────────── */

/** 校验并规范化一个 MCP 服务器条目。 */
export function normalizeServer(input) {
  const name = String(input.name ?? '').trim()
  if (!SERVER_NAME.test(name)) {
    throw new Error('MCP 服务器名只能包含字母、数字、下划线、连字符，长度 1–32')
  }
  const transport = input.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  const server = { name, enabled: input.enabled !== false, transport }
  if (transport === 'stdio') {
    const command = String(input.command ?? '').trim()
    if (command.length === 0) throw new Error('stdio 传输必须填写启动命令')
    server.command = command
    server.args = Array.isArray(input.args)
      ? input.args.map((value) => String(value))
      : String(input.args ?? '')
          .split(/\s+/)
          .filter((value) => value.length > 0)
    const env = input.env
    server.env =
      env !== null && typeof env === 'object' && !Array.isArray(env)
        ? Object.fromEntries(Object.entries(env).map(([key, value]) => [key, String(value)]))
        : {}
    if (typeof input.cwd === 'string' && input.cwd.trim().length > 0) server.cwd = input.cwd.trim()
  } else {
    const url = String(input.url ?? '').trim()
    if (!/^https?:\/\//.test(url)) throw new Error('streamable-http 传输必须填写 http(s) URL')
    server.url = url
    const headers = input.headers
    server.headers =
      headers !== null && typeof headers === 'object' && !Array.isArray(headers)
        ? Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, String(value)]))
        : {}
  }
  const timeout = Number(input.toolCallTimeoutMs)
  if (Number.isFinite(timeout) && timeout > 0) server.toolCallTimeoutMs = Math.floor(timeout)
  if (input.failOnStartupError === true) server.failOnStartupError = true
  return server
}

/**
 * 读取旧 MCP 注册表（`~/.dsh/mcp.json`）。
 *
 * 文件不存在、或内容不是合法 JSON 时不抛错，而是返回空表 + `error`，
 * 让界面能显示「文件坏了」并允许用户迁移。
 *
 * @returns `{ servers, error? }`。
 */
export async function readMcp() {
  let raw
  try {
    raw = await readFile(MCP_FILE, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { servers: [] }
    throw explain(error, '读取 MCP 配置')
  }
  try {
    const parsed = JSON.parse(raw)
    const servers = Array.isArray(parsed?.servers) ? parsed.servers.map(normalizeServer) : []
    return { servers }
  } catch (error) {
    return { servers: [], error: `mcp.json 无法解析：${error?.message ?? String(error)}` }
  }
}

/**
 * 覆盖写入旧 MCP 注册表（仅迁移来源使用，官方行由 `mcp.js` 写在 profile patch 里）。
 */
export async function writeMcp(servers) {
  const normalized = servers.map(normalizeServer)
  const seen = new Set()
  for (const server of normalized) {
    if (seen.has(server.name)) throw new Error(`MCP 服务器名重复：${server.name}`)
    seen.add(server.name)
  }
  await ensureDir(DATA_ROOT)
  try {
    await writeFile(MCP_FILE, `${JSON.stringify({ servers: normalized }, null, 2)}\n`, 'utf8')
  } catch (error) {
    throw explain(error, '保存 MCP 配置')
  }
  return normalized
}

/**
 * Host HTTP API：`/api/z-dsh-control-center` —— 浏览器侧与 host 之间的唯一通道。
 *
 * 包含「规则 + MCP」两件事 + 输入框提示词优化需要的端点：
 * - `GET /state` / `/body` / `/revision`：读状态与正文；
 * - `GET /flags` / `/routes`：输入框按钮的开关与可选模型路由；
 * - `POST /optimize`：优化一段草稿；
 * - `POST /action`：规则、MCP、设置（规则审批）、reveal 的统一写入口。
 *
 * 设计约定（见 `.agents/rules.md`）：
 * - **写操作一律返回变更后的完整 state**，客户端不做乐观更新，单一真源在 host；
 * - 所有失败都以 `{ ok: false, error }` 返回，HTTP 状态码保持粗粒度。
 *
 * @module z-dsh-control-center/api
 */

import { DATA_ROOT, RULES_DIR, MCP_FILE, CONFIG_DIR, SETTINGS_FILE, MAX_INJECT_BYTES, projectRulesDir } from './paths.js'
import { byteLength } from './profile.js'
import { SETTLE_MS, withDeadline } from './mcp.js'
import { renderInjection } from './rules.js'
import { reveal } from './reveal.js'
import { dshDefaultModel, readSettings, writeSettings } from './settings.js'
import { deleteRule, listRules, readRule, setRuleEnabled, writeRule } from './store.js'

/** 对外暴露 reveal（测试可从本模块导入，也可直接从 reveal.js 导入）。 */
export { reveal }

/** API 前缀。客户端只允许访问这个前缀。 */
const BASE = '/api/z-dsh-control-center'

/** 普通 POST body 的字节上限。 */
const MAX_BODY_BYTES = 2 * 1024 * 1024

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/** 读取并解析 POST body。 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolveBody, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error(`请求体过大（超过 ${Math.round(limit / 1024 / 1024)} MB）`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** 读取并解析 JSON body。 */
async function readJson(req, limit) {
  const raw = (await readBody(req, limit)).toString('utf8')
  if (raw.trim().length === 0) return {}
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`请求体不是合法 JSON：${error?.message ?? String(error)}`)
  }
}

/** 把状态里的条目压到 UI 真正需要的字段。 */
function ruleView(rule) {
  return {
    file: rule.file,
    path: rule.path,
    name: rule.name,
    description: rule.description,
    mode: rule.mode,
    enabled: rule.enabled,
    bytes: rule.bytes,
    error: rule.error,
  }
}

/**
 * 组装完整状态。这是客户端唯一的数据源。
 *
 * @param runtime - 插件共享运行时。
 * @param workspace - 要看项目规则的工作区目录；空串表示只看全局。
 * @returns 可序列化的状态对象。
 */
async function buildState(runtime, workspace = '') {
  const settings = await readSettings()
  const [rules, mcpView, legacyMcp, projectRules] = await Promise.all([
    listRules(),
    // MCP 从官方 Loader 读：真正生效的是 profile patch 里的官方行。
    runtime.mcp.list(),
    // 旧文件里还没迁移的服务器要在页面上显式提示。
    runtime.mcp.legacy(),
    workspace === '' ? Promise.resolve([]) : listRules({ scope: 'project', workspace }).catch(() => []),
  ])
  const rendered = renderInjection(rules, MAX_INJECT_BYTES)
  const activeRules = rules.filter((rule) => rule.enabled !== false)
  const projectRendered = workspace === '' ? undefined : renderInjection(projectRules, MAX_INJECT_BYTES)
  return {
    root: DATA_ROOT,
    paths: {
      rules: RULES_DIR,
      // 「打开配置」定位的文件：官方接入后 MCP 服务器写在 profile patch 里。
      mcp: runtime.mcp.patchPath ?? MCP_FILE,
      config: CONFIG_DIR,
      settingsFile: SETTINGS_FILE,
    },
    budget: { rules: MAX_INJECT_BYTES },
    rules: {
      items: rules.map(ruleView),
      activeCount: activeRules.length,
      alwaysCount: activeRules.filter((rule) => rule.mode === 'always').length,
      ondemandCount: activeRules.filter((rule) => rule.mode !== 'always').length,
      injectBytes: rendered === undefined ? 0 : byteLength(rendered),
    },
    project:
      workspace === ''
        ? null
        : {
            workspace,
            dir: projectRulesDir(workspace),
            items: projectRules.map(ruleView),
            activeCount: projectRules.filter((rule) => rule.enabled !== false).length,
            injectBytes: projectRendered === undefined ? 0 : byteLength(projectRendered),
          },
    mcp: {
      ready: runtime.mcp.ready,
      patch: runtime.mcp.patchPath ?? null,
      items: mcpView.servers,
      error: mcpView.error ?? null,
      syncError: runtime.mcp.status.get('__sync__')?.error ?? null,
      legacy: legacyMcp.servers.map((server) => ({ name: server.name, transport: server.transport })),
      legacyError: legacyMcp.error ?? null,
    },
    settings,
    optimize: {
      ...settings.optimize,
      available: runtime.optimize !== undefined,
      hasCustomPrompt: settings.optimize.prompt.trim() !== '',
    },
  }
}

/**
 * 处理一次 API 请求。
 *
 * @param runtime - 插件共享运行时。
 */
async function handle(req, res, runtime, url, launch) {
  /** 请求里带的工作区。 */
  const workspaceOfQuery = (source) => {
    const explicit = String(source.get('workspace') ?? '').trim()
    if (explicit !== '') return explicit
    const session = String(source.get('session') ?? '').trim()
    if (session === '' || runtime.sessionCwd === undefined) return ''
    return String(runtime.sessionCwd(session) ?? '').trim()
  }
  const workspaceOfPayload = (payload) => {
    const explicit = String(payload?.workspace ?? '').trim()
    if (explicit !== '') return explicit
    const session = String(payload?.session ?? '').trim()
    if (session === '' || runtime.sessionCwd === undefined) return ''
    return String(runtime.sessionCwd(session) ?? '').trim()
  }

  /* ───────────────── GET /state ───────────────── */
  if (req.method === 'GET' && url.pathname === `${BASE}/state`) {
    sendJson(res, 200, { ok: true, state: await buildState(runtime, workspaceOfQuery(url.searchParams)) })
    return
  }

  /* ───────────────── GET /body ───────────────── */
  if (req.method === 'GET' && url.pathname === `${BASE}/body`) {
    const section = url.searchParams.get('section')
    const id = url.searchParams.get('id') ?? ''
    if (section === 'rule') {
      const workspace = workspaceOfQuery(url.searchParams)
      const rule = await readRule(id, workspace === '' ? undefined : { scope: 'project', workspace })
      if (rule === undefined) {
        sendJson(res, 400, { ok: false, error: `规则 ${id} 不存在` })
        return
      }
      sendJson(res, 200, { ok: true, body: rule.body })
      return
    }
    sendJson(res, 400, { ok: false, error: `未知分区 ${String(section)}` })
    return
  }

  /* ───────────────── GET /flags ───────────────── */
  if (req.method === 'GET' && url.pathname === `${BASE}/flags`) {
    const settings = await readSettings()
    sendJson(res, 200, {
      ok: true,
      flags: {
        optimize: {
          enabled: settings.optimize.enabled,
          available: runtime.optimize !== undefined,
        },
      },
    })
    return
  }

  /* ───────────────── GET /revision ───────────────── */
  if (req.method === 'GET' && url.pathname === `${BASE}/revision`) {
    sendJson(res, 200, { ok: true, revision: runtime.revision })
    return
  }

  /* ───────────────── GET /routes ───────────────── */
  if (req.method === 'GET' && url.pathname === `${BASE}/routes`) {
    if (runtime.optimize === undefined) {
      sendJson(res, 200, { ok: true, routes: [], fallback: null, note: 'LLM 服务尚未就绪' })
      return
    }
    const routes = await runtime.optimize.routes()
    const fallback = await dshDefaultModel(runtime.readDefaultModel)
    sendJson(res, 200, { ok: true, routes, fallback: fallback ?? null })
    return
  }

  /* ───────────────── POST /optimize ───────────────── */
  if (req.method === 'POST' && url.pathname === `${BASE}/optimize`) {
    if (runtime.optimize === undefined) {
      runtime.log?.('warn', '[z-dsh-control-center] 优化请求被拒：llm 服务未就绪')
      sendJson(res, 400, { ok: false, error: 'LLM 服务尚未就绪，无法优化提示词' })
      return
    }
    const payload = await readJson(req)
    const settings = await readSettings()
    if (!settings.optimize.enabled) {
      sendJson(res, 400, { ok: false, error: '提示词优化已关闭' })
      return
    }
    try {
      const fallback = await dshDefaultModel(runtime.readDefaultModel)
      const result = await runtime.optimize.optimize(payload.text, {
        settings: settings.optimize,
        fallbackRoute: fallback,
      })
      sendJson(res, 200, { ok: true, ...result })
    } catch (error) {
      runtime.log?.('warn', `[z-dsh-control-center] 优化失败：${error?.message ?? String(error)}`)
      sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
    }
    return
  }

  if (req.method !== 'POST' || url.pathname !== `${BASE}/action`) {
    sendJson(res, 404, { ok: false, error: '未知接口' })
    return
  }

  /* ───────────────── POST /action ───────────────── */
  const payload = await readJson(req)
  const section = payload.section
  const op = payload.op
  let extra
  try {
    if (section === 'rule') {
      // `scope: 'project'` + `workspace` 表示改的是那个工作区的项目规则；缺省即全局规则。
      const target = payload.scope === 'project' ? { scope: 'project', workspace: workspaceOfPayload(payload) } : undefined
      if (op === 'save') await writeRule(payload.rule ?? {}, target)
      else if (op === 'delete') await deleteRule(String(payload.file ?? ''), target)
      else if (op === 'toggle') await setRuleEnabled(String(payload.file ?? ''), payload.enabled !== false, target)
      else throw new Error(`规则分区不支持的操作：${String(op)}`)
    } else if (section === 'mcp') {
      // 官方接入：改的是 profile `cordis.patch.yml` 里的官方 `@deepseek-ai/dsh-mcp-client` 行。
      if (op === 'save') await withDeadline(runtime.mcp.save(payload.server ?? {}), SETTLE_MS)
      else if (op === 'delete') await withDeadline(runtime.mcp.remove(String(payload.name ?? '')), SETTLE_MS)
      else if (op === 'toggle') {
        await withDeadline(runtime.mcp.setEnabled(String(payload.name ?? ''), payload.enabled !== false), SETTLE_MS)
      } else if (op === 'sync') await withDeadline(runtime.mcp.sync(), SETTLE_MS)
      else if (op === 'migrate') extra = (await withDeadline(runtime.mcp.migrate(), SETTLE_MS)) ?? { pending: true }
      else throw new Error(`MCP 分区不支持的操作：${String(op)}`)
    } else if (section === 'settings') {
      if (op !== 'save') throw new Error(`设置分区不支持的操作：${String(op)}`)
      await writeSettings(payload.settings ?? {})
    } else if (section === 'reveal') {
      // 打开目录 / 定位文件：必须 await——失败要变成界面上的错误，而不是静默。
      extra = await reveal({ file: payload.file, path: payload.path, dir: payload.dir }, launch)
    } else {
      throw new Error(`未知分区：${String(section)}`)
    }
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
    return
  }
  sendJson(res, 200, { ok: true, ...(extra === undefined ? {} : { result: extra }), state: await buildState(runtime, workspaceOfPayload(payload)) })
  // 写成功就 bump 一次版本号：浏览器侧轮询 /revision，看到变化会重拉 state。
  if (MUTATING_SECTIONS.has(section)) runtime.bumpRevision()
}

/** 会改数据的 section（reveal / mcp-sync 不算，它们不落盘到本插件的数据）。 */
const MUTATING_SECTIONS = new Set(['rule', 'mcp', 'settings'])

/**
 * 把 API 挂到宿主 web 服务器上。
 *
 * @param ctx - 插件上下文（需要 `webServer`）。
 * @param runtime - 插件共享运行时。
 * @param options - 可选依赖：`launch` 是启动器，测试注入假实现。
 * @returns disposer。
 */
export function registerApi(ctx, runtime, options = {}) {
  if (ctx.webServer === undefined) return () => {}
  // 后台对账结束时 bump 一次版本号：浏览器侧轮询 /revision 看到变化就重拉 state。
  runtime.mcp.onSettled = () => runtime.bumpRevision()
  return ctx.webServer.register({
    kind: 'prefix',
    path: BASE,
    handler: (req, res) => {
      const url = new URL(req.url ?? '/', 'http://dsh.invalid')
      handle(req, res, runtime, url, options.launch).catch((error) => {
        sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
      })
    },
  })
}

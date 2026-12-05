/**
 * 本插件自己的设置：`~/.dsh/z-dsh-control-center/settings.json`。
 *
 * 只保留「规则 + MCP」控制中心需要的字段，外加输入框提示词优化。
 * MCP 服务器本身写在 profile patch 里（见 `mcp.js`），不在这里。
 *
 * 读取一律**合并到默认值之上并逐字段校验类型**：手工改坏的字段退回默认值而不是让整页崩掉。
 *
 * @module z-dsh-control-center/settings
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CONFIG_DIR, SETTINGS_FILE, harnessRoot } from './paths.js'

/** 全部默认值——UI 与 host 共用这一份，避免两处漂移。 */
export const DEFAULT_SETTINGS = {
  optimize: {
    /** 是否在输入框显示 ✨ 优化按钮。 */
    enabled: true,
    /** 空字符串 = 跟随 DSH 默认模型（见 {@link dshDefaultModel}）。 */
    provider: '',
    model: '',
    /** 空字符串 = 用适配器默认思考强度。 */
    reasoningEffort: '',
    /** 自定义系统提示词；空字符串 = 内置提示词。 */
    prompt: '',
  },
  rules: {
    /**
     * AI 改规则前的审批档位（见 {@link RULE_APPROVALS}）。
     * 默认「每次询问」，与平台自带的行为一致，不替用户做主张。
     */
    approval: 'ask',
    /**
     * 「此工作区内始终允许」豁免的工作区绝对路径。
     */
    allowedWorkspaces: [],
  },
}

/** 保留的标签页 id（控制面板只显示规则与 MCP 两页）。 */
export const TAB_IDS = ['rule', 'mcp']

/**
 * 「AI 改规则」的三档审批（对应 `settings.rules.approval`），顺序即界面顺序：
 *
 * - `ask`：每次询问（默认）——闸门自己弹一个四按钮的框；
 * - `allow`：始终允许，直接放行；
 * - `deny-always`：禁止且不再询问，一律拒绝。
 *
 * 「禁止一次」**不是档位**：它只是那个弹框上的一个按钮。
 */
export const RULE_APPROVALS = ['ask', 'allow', 'deny-always']

/** 深拷贝默认值（结构化克隆，避免调用方改到常量）。 */
function defaults() {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS))
}

/** 取字符串，非字符串一律退回兜底值。 */
function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

/** 取布尔，严格 `true` 才算真（其余走兜底）。 */
function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * 把任意输入规整成一份合法设置。
 *
 * @param raw - 来自磁盘或 UI 的原始对象。
 * @returns 补齐默认值后的设置对象。
 */
export function normalizeSettings(raw) {
  const base = defaults()
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const optimize = source.optimize ?? {}
  const rules = source.rules ?? {}
  return {
    optimize: {
      enabled: bool(optimize.enabled, base.optimize.enabled),
      provider: text(optimize.provider, ''),
      model: text(optimize.model, ''),
      reasoningEffort: text(optimize.reasoningEffort, ''),
      prompt: text(optimize.prompt, ''),
    },
    rules: {
      approval: RULE_APPROVALS.includes(rules.approval) ? rules.approval : base.rules.approval,
      allowedWorkspaces: [
        ...new Set(
          (Array.isArray(rules.allowedWorkspaces) ? rules.allowedWorkspaces : [])
            .filter((item) => typeof item === 'string' && item.trim() !== '')
            .map((item) => item.trim()),
        ),
      ],
    },
  }
}

/**
 * 读取设置。文件不存在或损坏时返回默认值（首次使用是正常状态，不是错误）。
 *
 * @returns 设置对象。
 */
export async function readSettings() {
  try {
    return normalizeSettings(JSON.parse(await readFile(SETTINGS_FILE, 'utf8')))
  } catch {
    return defaults()
  }
}

/**
 * 覆盖写入设置。
 *
 * @param patch - 部分设置；与当前值深合并后落盘。
 * @returns 落盘后的完整设置。
 */
export async function writeSettings(patch) {
  const current = await readSettings()
  const next = normalizeSettings({
    optimize: { ...current.optimize, ...(patch?.optimize ?? {}) },
    rules: { ...current.rules, ...(patch?.rules ?? {}) },
  })
  await mkdir(dirname(SETTINGS_FILE), { recursive: true })
  await writeFile(SETTINGS_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

/** 读取设置文件所在目录（UI 上「打开目录」用）。 */
export const settingsDir = CONFIG_DIR

/**
 * DSH 全局默认模型。
 *
 * NEXT 上由 host 的 `agentDefaultModel` 服务持有（`currentSelection()` 返回
 * `{ provider, model, reasoningEffort? }`），旧文件兜底解析 `$DSH_HOME/settings.yaml`。
 *
 * ⚠️ **这里不能接 `ctx`**：cordis 的 Context 是 proxy，读不在 `inject` 里的服务名会抛
 * `cannot get property "agentDefaultModel" without inject`。取值由 `lib/index.js` 用
 * `ctx.inject(['agentDefaultModel'], …)` 接成取值函数传进来；服务没就绪时为 `undefined`。
 *
 * @param readSelection - 取当前默认选择的函数，或 `undefined`（服务未就绪）。
 * @returns `{ provider, model, reasoningEffort? }` 或 `undefined`。
 */
export async function dshDefaultModel(readSelection) {
  const selection = typeof readSelection === 'function' ? readSelection() : undefined
  if (
    selection !== null && typeof selection === 'object' &&
    typeof selection.provider === 'string' && selection.provider.length > 0 &&
    typeof selection.model === 'string' && selection.model.length > 0
  ) {
    return selection.reasoningEffort === undefined
      ? { provider: selection.provider, model: selection.model }
      : selection
  }
  let raw
  try {
    raw = await readFile(join(harnessRoot(), 'settings.yaml'), 'utf8')
  } catch {
    return undefined
  }
  let inside = false
  const found = {}
  for (const line of raw.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inside = /^agent-default-model\s*:/.test(line)
      continue
    }
    if (!inside) continue
    const match = /^\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    const value = match[2].trim().replace(/^["']|["']$/g, '')
    if (value !== '') found[match[1]] = value
  }
  if (found.provider === undefined || found.model === undefined) return undefined
  return { provider: found.provider, model: found.model }
}

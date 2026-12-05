/**
 * 本插件自己的设置：`~/.dsh/control-center/settings.json`。
 *
 * 精简后本插件只做「规则 + MCP」，因此设置里只剩规则审批相关的字段。
 * MCP 服务器本身写在 profile patch 里（见 `mcp.js`），不在这里。
 *
 * 读取一律**合并到默认值之上并逐字段校验类型**：手工改坏的字段退回默认值而不是让整页崩掉。
 *
 * @module dsh-control-center/settings
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { CONFIG_DIR, SETTINGS_FILE } from './paths.js'

/** 全部默认值——UI 与 host 共用这一份，避免两处漂移。 */
export const DEFAULT_SETTINGS = {
  rules: {
    /**
     * AI 改规则前的审批档位（见 {@link RULE_APPROVALS}）。
     * 默认「每次询问」，与平台自带的行为一致，不替用户做主张。
     */
    approval: 'ask',
    /**
     * 「此工作区内始终允许」豁免的工作区绝对路径。
     *
     * 只有用户在审批弹框上亲自点过那一项才会写进来（界面里可以清除），不受档位切换影响。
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

/**
 * 把任意输入规整成一份合法设置。
 *
 * @param raw - 来自磁盘或 UI 的原始对象。
 * @returns 补齐默认值后的设置对象。
 */
export function normalizeSettings(raw) {
  const base = defaults()
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rules = source.rules ?? {}
  return {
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
    rules: { ...current.rules, ...(patch?.rules ?? {}) },
  })
  await mkdir(dirname(SETTINGS_FILE), { recursive: true })
  await writeFile(SETTINGS_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

/** 读取设置文件所在目录（UI 上「打开目录」用）。 */
export const settingsDir = CONFIG_DIR

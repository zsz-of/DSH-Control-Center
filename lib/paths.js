/**
 * 路径真源：本插件的用户数据根（`~/.dsh`）与 DSH 安装根（`$DSH_HOME`）。
 *
 * 全项目只有本模块拼接这两棵目录树，其他模块一律从这里 import，避免路径漂移。
 * 只保留「规则 + MCP」两件事需要的路径：全局规则、项目规则、官方 MCP 行、设置文件。
 *
 * @module z-dsh-control-center/paths
 */

import { existsSync } from 'node:fs'
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 用户级数据根目录。 */
export const DATA_ROOT = join(homedir(), '.dsh')

/** 规则目录：一条规则一个 `<slug>.md`（**全局规则**，对所有工作区生效）。 */
export const RULES_DIR = join(DATA_ROOT, 'rules')

/**
 * 项目规则在某工作区里的落点：`<工作区>/.dsh/rules/`。
 *
 * 与全局规则**同构**（一条规则一个 Markdown + 同一套 frontmatter），因此 UI、校验、注入渲染
 * 全部复用同一份实现。
 *
 * @param workspace - 工作区绝对路径。
 * @returns 该项目规则目录的绝对路径。
 */
export function projectRulesDir(workspace) {
  return join(String(workspace ?? ''), '.dsh', 'rules')
}

/**
 * 旧 MCP 服务器注册表（`~/.dsh/mcp.json`）。
 *
 * 官方接入之后，MCP 服务器写在 profile 的 `cordis.patch.yml` 里（`@deepseek-ai/dsh-mcp-client` 行），
 * 这个文件只剩两个用途：迁移来源（`mcp.js` 的 `migrate()`）与官方 profile 服务缺席时的兜底路径。
 */
export const MCP_FILE = join(DATA_ROOT, 'mcp.json')

/** 本插件自己的配置目录。 */
export const CONFIG_DIR = join(DATA_ROOT, 'z-dsh-control-center')

/** 本插件设置（规则审批档位）。 */
export const SETTINGS_FILE = join(CONFIG_DIR, 'settings.json')

/**
 * 规则注入的字节硬上限：强加载正文 + 其余规则索引合计不得超过它。
 *
 * 超预算时强加载规则会降级为索引行（见 `rules.js`），因此调小它是安全的。
 */
export const MAX_INJECT_BYTES = 32768

/**
 * DSH 安装根目录（`$DSH_HOME`）。
 *
 * 每次调用重新读环境变量：DSH 的启动器可能在模块加载之后才设置它。
 *
 * @returns 安装根绝对路径。
 */
export function harnessRoot() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return join(homedir(), '.dsh')
}

/** profile 根目录（`$DSH_HOME/profiles/<name>`）。 */
export function profileDir(profile) {
  return join(harnessRoot(), 'profiles', profile)
}

/**
 * 当前正在运行本插件的 profile 名。
 *
 * 判定顺序（每一步都只看磁盘，不猜）：
 * 1. `$DSH_HOME/profiles/<name>/node_modules/z-dsh-control-center` 存在 → 就是它；
 * 2. 命令行参数里的 `--profile <name>`；
 * 3. 兜底 `desktop`（DSH NEXT 桌面壳的默认 profile）。
 *
 * @returns profile 名。
 */
export function resolveProfileName() {
  const root = harnessRoot()
  try {
    const names = readdirSync(join(root, 'profiles'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .filter((name) => existsSync(join(root, 'profiles', name, 'node_modules', 'z-dsh-control-center')))
    if (names.length > 0) return names[0]
  } catch {
    // profiles 目录不存在（首次安装）时继续走命令行与兜底。
  }
  const argv = process.argv ?? []
  const index = argv.indexOf('--profile')
  if (index >= 0 && typeof argv[index + 1] === 'string' && argv[index + 1].length > 0) return argv[index + 1]
  return 'desktop'
}

/**
 * 已被某个 profile 安装的插件包名清单（读 profile 的 `package.json`）。
 *
 * @param profile - profile 名。
 * @returns `{ dependencies, bundles }`，读取失败时两者都是空对象/空数组。
 */
export function readProfileManifest(profile) {
  const file = join(profileDir(profile), 'package.json')
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return {
      dependencies: parsed?.dependencies ?? {},
      bundles: Array.isArray(parsed?.dsh?.profile?.bundles) ? parsed.dsh.profile.bundles : [],
    }
  } catch {
    return { dependencies: {}, bundles: [] }
  }
}

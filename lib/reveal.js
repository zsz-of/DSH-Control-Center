/**
 * 「打开目录 / 定位文件」：用系统文件管理器打开一个目录，或定位到一个文件。
 *
 * 从 `api.js` 里单独拆出，因为它不依赖任何 `@deepseek-ai/*` peer——这样它能脱离宿主
 * 组合单独单测（test/reveal.test.js），也不会被 HTTP API 的其它 peer 依赖牵连。
 *
 * 四个坑都在这里补掉：
 * 1. **字段名要和客户端对得上**：浏览器侧发的是 `path`（打开目录）或 `file`（定位文件）。
 *    两个名字都认（`path` 优先），旧客户端 bundle 的 `dir` 仍被接受。
 * 2. **目标不存在时什么都不发生**：先把目录建出来（定位文件时建父目录）。
 * 3. **定位一个还不存在的文件**：退回打开它所在的目录，而不是开桌面
 *    （`explorer.exe /select,<不存在的文件>` 实测会开桌面）。
 * 4. **失败无处可报**：等 spawn 结果再返回，界面因此能显示原因。
 * 5. **窗口开出来了却是隐藏的**：`windowsHide: true` 会让 explorer 的新窗口不可见，
 *    所以这里必须显式关掉 `windowsHide`。
 *
 * @param target - `{ path }` 打开目录（也接受旧名 `{ dir }`），或 `{ file }` 定位文件。
 * @param launch - 启动器（默认 `node:child_process.spawn`；测试注入假实现）。
 * @returns `{ target, kind }`——实际打开的路径与方式（退回父目录时 `kind` 是 `dir`）。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DATA_ROOT } from './paths.js'

export async function reveal(target, launch = spawn) {
  const file = typeof target?.file === 'string' && target.file !== '' ? target.file : undefined
  const dir = [target?.path, target?.dir].find((value) => typeof value === 'string' && value !== '')
  const wanted = file ?? dir ?? DATA_ROOT

  // 定位文件时目标可能还没被创建；select 仅在真的存在时为真。
  const select = file !== undefined && existsSync(file)
  const path = select ? file : file !== undefined ? dirname(file) : wanted
  const parent = select ? dirname(path) : path
  try {
    await mkdir(parent, { recursive: true })
  } catch (error) {
    throw new Error(`无法创建目录 ${parent}：${error?.message ?? String(error)}`)
  }

  const [command, args] =
    process.platform === 'win32'
      ? ['explorer.exe', [select ? `/select,${path}` : path]]
      : process.platform === 'darwin'
        ? ['open', select ? ['-R', path] : [path]]
        : ['xdg-open', [select ? parent : path]]

  await new Promise((resolve, reject) => {
    let child
    try {
      // windowsHide 必须显式关掉：它会隐藏 explorer.exe 新建的窗口，用户看不见就以为按钮没反应。
      child = launch(command, args, { detached: true, stdio: 'ignore', windowsHide: false })
    } catch (error) {
      reject(new Error(`无法启动 ${command}：${error?.message ?? String(error)}`))
      return
    }
    child.once('error', (error) => reject(new Error(`无法启动 ${command}：${error?.message ?? String(error)}`)))
    child.once('spawn', () => {
      // explorer.exe 把请求转交外壳后立刻退出（退出码恒为 1），所以「成功启动」就是成功信号。
      child.unref?.()
      resolve()
    })
  })
  return { target: path, kind: select ? 'file' : 'dir' }
}

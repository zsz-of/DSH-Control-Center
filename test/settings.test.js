/**
 * 设置层测试：默认值合并、写坏的类型退回默认。
 *
 * 精简后本插件只保留规则审批相关设置；在临时 home + 临时 `$DSH_HOME` 下跑。
 */

import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

let settings
let paths
let home
let harness

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'dcc-settings-home-'))
  harness = await mkdtemp(join(tmpdir(), 'dcc-settings-harness-'))
  process.env.USERPROFILE = home
  process.env.HOME = home
  process.env.DSH_HOME = harness
  paths = await import('../lib/paths.js')
  settings = await import('../lib/settings.js')
})

after(async () => {
  await rm(home, { recursive: true, force: true })
  await rm(harness, { recursive: true, force: true })
})

test('设置：文件不存在时返回默认值', async () => {
  const current = await settings.readSettings()
  assert.equal(current.rules.approval, 'ask', '默认与平台自带行为一致：每次询问')
  assert.deepEqual(current.rules.allowedWorkspaces, [], '默认没有任何工作区豁免')
  assert.equal(current.optimize.enabled, true, '提示词优化默认开启')
  assert.equal(current.optimize.provider, '', '默认跟随 DSH 默认模型')
})

test('设置：优化段写坏的类型逐字段退回默认，保存时深合并', async () => {
  const normalized = settings.normalizeSettings({
    optimize: { enabled: 'yes', provider: 42, model: 'x', reasoningEffort: null, prompt: undefined },
  })
  assert.equal(normalized.optimize.enabled, true, '非布尔退回默认')
  assert.equal(normalized.optimize.provider, '', '非字符串退回空')
  assert.equal(normalized.optimize.model, 'x')
  await settings.writeSettings({ optimize: { enabled: false } })
  assert.equal((await settings.readSettings()).optimize.enabled, false)
  await settings.writeSettings({ optimize: { enabled: true } })
})

test('设置：损坏的 JSON 不抛错，退回默认值', async () => {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(paths.CONFIG_DIR, { recursive: true })
  await writeFile(paths.SETTINGS_FILE, '{ 这不是 json', 'utf8')
  const current = await settings.readSettings()
  assert.equal(current.rules.approval, 'ask')
})

test('设置：写坏的类型逐字段退回默认值', () => {
  const normalized = settings.normalizeSettings({
    rules: {
      approval: 42,
      allowedWorkspaces: ['  D:\\a  ', '', 7, null, 'D:\\a'],
    },
  })
  assert.equal(normalized.rules.approval, 'ask', '非法档位退回默认')
  assert.deepEqual(normalized.rules.allowedWorkspaces, ['D:\\a'], '去重 + 去空白 + 丢掉非字符串')
})

test('设置：审批档位只认三档，写坏了退回「每次询问」', async () => {
  assert.deepEqual(settings.RULE_APPROVALS, ['ask', 'allow', 'deny-always'])
  assert.equal(settings.normalizeSettings({ rules: { approval: 'always-allow' } }).rules.approval, 'ask', '没见过的档位不能透传到闸门')
  assert.equal(
    settings.normalizeSettings({ rules: { approval: 'deny-once' } }).rules.approval,
    'ask',
    '「禁止一次」是老版本的档位，现在只是弹框上的按钮',
  )
  assert.equal(settings.normalizeSettings({ rules: null }).rules.approval, 'ask', '整组写坏也要退回默认')

  await settings.writeSettings({ rules: { approval: 'deny-always' } })
  assert.equal((await settings.readSettings()).rules.approval, 'deny-always')
  await settings.writeSettings({ rules: { approval: 'ask' } })
})

test('设置：工作区豁免是去重后的路径清单，切档位不会把它抹掉', async () => {
  const normalized = settings.normalizeSettings({
    rules: { allowedWorkspaces: ['D:\\a', 'D:\\a', '  D:\\b  ', '', 42, null] },
  })
  assert.deepEqual(normalized.rules.allowedWorkspaces, ['D:\\a', 'D:\\b'], '去重 + 去空白 + 丢掉非字符串')
  assert.deepEqual(settings.normalizeSettings({ rules: { allowedWorkspaces: 'D:\\a' } }).rules.allowedWorkspaces, [], '不是数组就当没豁免')

  await settings.writeSettings({ rules: { allowedWorkspaces: ['D:\\a'] } })
  await settings.writeSettings({ rules: { approval: 'allow' } })
  assert.deepEqual((await settings.readSettings()).rules.allowedWorkspaces, ['D:\\a'], '切档位不该丢掉豁免名单')

  const raw = JSON.parse(await readFile(paths.SETTINGS_FILE, 'utf8'))
  assert.deepEqual(raw.rules.allowedWorkspaces, ['D:\\a'])
  await settings.writeSettings({ rules: { allowedWorkspaces: [] } })
})

# Z-DSH-Control-Center

> 把 DSH 里分散的**规则**与 **MCP 服务器**收进同一个图形化控制中心。
> 侧边栏底部「设置」上方进入；会话里另有「规则」页签编辑当前工作区的项目规则。

开发者：zsz　版本：1.1.0

- 仓库地址：<https://github.com/zsz-of/Z-DSH-Control-Center>
- 更新获取：<https://github.com/zsz-of/Z-DSH-Control-Center/releases/latest>

## 许可证

本程序基于 **GNU General Public License v3.0 (GPLv3)** 开源协议发布。

Copyright (C) 2026 zsz

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

本程序分发时附带希望其有用的保证，但不提供任何担保；甚至不提供适销性或特定用途适用性的默示担保。详见 [LICENSE](LICENSE)。

---

编写语言：JavaScript（ESM，Node.js 20+，运行时零第三方依赖）
依赖环境：DeepSeek Harness（dsh）NEXT 及其 peer 包（cordis / dsh-llm / dsh-app-boot /
dsh-atomic-write / dsh-tools），由 dsh 以链接方式提供，随宿主版本走。

## 功能

- **规则（全局 + 项目）**：`~/.dsh/rules` 的全局规则对所有工作区生效；`<工作区>/.dsh/rules`
  的项目规则只在该工作区会话里注入。两种规则格式相同、共用一套 CRUD。每条规则可选两种加载方式：
  - **强加载**：正文全文注入每个会话；
  - **普通模式**：只注入名称 + 描述 + 绝对路径，模型按需 `read`。
  注入预算 32 KiB，超预算时强加载降级为索引行而不是消失（见 `lib/rules.js`）。
- **AI 改规则要审批**：Agent 调 `z_dsh_control_center_rule_write` / `_delete` 时会弹确认框。
  审批档位三选一：每次询问（默认）/ 始终允许 / 禁止且不再询问；「此工作区始终允许」可豁免并在规则页清除。
- **MCP 服务器（官方接入）**：每台服务器是 profile `cordis.patch.yml` 里的一条
  `@deepseek-ai/dsh-mcp-client` 行，写在带标记的**托管块**里，由官方 Loader 挂载/重连/卸载。
  支持 stdio 与 streamable-http、环境变量与请求头、超时、对 Agent 启停、实时挂载状态与失败原因；
  一键把旧 `~/.dsh/mcp.json` 迁移成官方行（同名跳过，旧文件保留）。手工写进 profile 的行只读展示。
- **输入框 ✨ 提示词优化**：聊天输入框上的按钮把当前草稿交给 DSH 已配置的模型改写，结果**直接写回输入框**，
  并在旁边给一次「撤销」回到原文。默认跟随 DSH 默认模型、默认关闭思考；优化进行中只给文字区盖灰罩与扫光，
  下排按钮照常可用。可在设置里关闭、指定专属路由或自定义系统提示词（见 `lib/optimize.js`）。

### Agent 可调用的工具

| 工具 | 作用 | 审批 |
|---|---|---|
| `z_dsh_control_center_overview` | 看一眼规则与 MCP 现状 | 否 |
| `z_dsh_control_center_rule_list` | 列规则（可连正文） | 否 |
| `z_dsh_control_center_rule_write` / `_delete` | 新建 / 覆盖 / 删除规则 | **是** |
| `z_dsh_control_center_mcp` | MCP 的 list / add / update / remove / enable / disable / reload / migrate | 否 |

## 目录结构

```
Source/
├── package.json / cordis.patch.yml / LICENSE / README.md
├── lib/
│   ├── index.js      host 入口：规则注入 + MCP 运行时 + 工具 + API 接线
│   ├── paths.js      ~/.dsh 与 $DSH_HOME 路径真源
│   ├── profile.js    frontmatter 读写与文本工具（零依赖）
│   ├── rules.js      规则模型与注入渲染（纯函数）
│   ├── store.js      规则与旧 MCP 注册表的文件 IO
│   ├── settings.js   本插件设置（规则审批档位 + 优化开关）
│   ├── mcp.js        MCP 官方行：profile patch 托管块读写 + 官方重载
│   ├── optimize.js   提示词优化（复用平台 llm，默认关闭思考）
│   ├── reveal.js     打开目录 / 定位文件（无 peer 依赖，可单测）
│   ├── tools.js      z_dsh_control_center_* 工具 + 规则审批闸门
│   ├── api.js        /api/z-dsh-control-center
│   ├── client/       浏览器侧分片（00-head → 99-tail），规则页 / MCP 页 / 输入框优化按钮
│   └── client.js     由分片拼接生成（勿手改）
├── scripts/          build-client.mjs / install.mjs / import-rules.mjs
└── test/             node --test 单元 + 集成测试
```

## 开发

```bash
cd Source
node --test                       # 单测（不需 dsh 在运行）
npm run check:client              # 校验 client.js 与分片同步
node scripts/build-client.mjs     # 改了 lib/client/*.js 后重新生成 client.js
node scripts/install.mjs          # 生成 bundle + 装到 profile + 组合校验
node scripts/install.mjs --dry-run / --revert
```

改客户端代码一律改 `lib/client/*.js` 再跑 `build-client.mjs`（不要手改 `lib/client.js`）。
host 半侧在 DSH 启动时加载，client 半侧按 URL 取：升级后**先重启 DSH Desktop，再刷新页面**。

### 从源码恢复开发环境

```bash
mkdir -p node_modules && ln -s "<DSH_HOME>/profiles/node_modules/@deepseek-ai" node_modules/@deepseek-ai
node --test
node scripts/install.mjs
```

`node_modules/@deepseek-ai` 这一层链接是必需的：插件以链接方式装进 profile 后，Node 从真实路径
向上找依赖，只有补齐这一层 `@deepseek-ai/*` 才能解析。缺少它时依赖相关测试会跳过（不是失败）。

## 数据落点

| 内容 | 路径 |
|---|---|
| 全局规则 | `~/.dsh/rules/<名称>.md` |
| 项目规则 | `<工作区>/.dsh/rules/<名称>.md` |
| MCP 服务器（官方行） | profile `cordis.patch.yml` 里的托管块 |
| 旧 MCP 注册表 | `~/.dsh/mcp.json`（仅迁移来源） |
| 本插件设置 | `~/.dsh/z-dsh-control-center/settings.json` |

规则文件 frontmatter：

```markdown
---
name: 驾驭工程核心规则
description: 总则：上下文治理、验证闭环
mode: always          # always = 强加载；ondemand = 普通模式
---

正文…
```

## host ↔ client（`/api/z-dsh-control-center`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/state?workspace=\|session=` | 各分区数据形状（唯一真源）；带工作区/会话时附带项目规则 |
| GET | `/body?section=rule&id=&workspace=` | 读取单条规则正文 |
| GET | `/flags` | 输入框优化按钮的开关（是否启用 / llm 是否就绪） |
| GET | `/routes` | 可选模型路由 + DSH 默认模型 |
| GET | `/revision` | 数据版本号（写操作 +1，前端轮询刷新） |
| POST | `/optimize` | 优化一段草稿，返回改写后的文本 |
| POST | `/action` | `{ section, op, ... }` 统一写入口，返回最新 state |

`section` ∈ `rule | mcp | settings | reveal`。写操作一律返回变更后的完整 state，客户端不做乐观更新。
`reveal` 给 `path`（打开目录）或 `file`（定位文件），失败返回 400。
写操作 bump 版本号，开着的界面轮询 `/revision` 自动刷新。

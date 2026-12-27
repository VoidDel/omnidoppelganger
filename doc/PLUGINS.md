# 灵宝（通用插件包）规范与开发指南

OmniDoppelganger 的**灵宝（Plugins）**是一套兼容 Antigravity `plugin.json` 目录规范的声明式通用扩展包。一个灵宝目录可将 **MCP 法器（`mcp_config.json`）**、**按需秘籍（`skills/*/SKILL.md`）**、**常驻领域规矩（`rules/*.md`）**、**专属角色分身（`agents/*.md`）** 与 **参数化提示词模板（`prompts/*.md`）** 聚合在一起统一安装、启停、覆写环境变量与跨项目共享。

> 你可以直接在对话中对分身说「帮我把……做成灵宝插件并装好」（或开启内置秘籍 `/plugin-authoring`）：分身会自动加载内置 `plugin-authoring` 规范，在当前洞府内搭好插件目录、做完 JSON 与 MCP 握手自检，再调用 `install_plugin` 请你审阅批准安装。

---

## 1. 目录结构与边界

```text
<plugin-name>/
├── plugin.json                # 必需（亦兼容 .antigravity-plugin/plugin.json 或 .gemini-plugin/plugin.json）
├── mcp_config.json            # 可选：MCP 法器服务配置（stdio 或 Streamable HTTP）
├── assets/
│   └── logo.svg               # 可选：图标（svg / png / jpg / jpeg / webp，<= 128 KB）
├── scripts/                   # 可选：包内本地 MCP 服务端或辅助脚本
├── skills/
│   └── <skill-name>/
│       └── SKILL.md           # 可选：渐进披露秘籍（支持 YAML > / >- / | 多行简介）
├── rules/
│   └── AGENTS.md              # 可选：领域规矩（*.md，AGENTS.md 排在最前，单文件 <= 16,000 字符）
├── agents/
│   └── <agent-name>.md        # 可选：专属子分身或主分身角色（单文件 <= 24,000 字符）
├── workflows/
│   └── <workflow-id>.json     # 可选：声明式多阶段工作流模板（受项目信任与非 Bypass 约束）
└── prompts/
    └── <command-name>.md      # 可选：参数化 /<command-name> 斜杠提示词模板
```

**包体积与安全限制**：
- 单个插件包文件数不超过 **4,000**，总字节数不超过 **100 MB**。
- 安装复制时自动跳过 `.git`、`node_modules`、`__pycache__` 及任何符号链接；所有包内相对路径禁止 `..` 逃逸。

---

## 2. 清单与各组件字段详解

### 2.1 `plugin.json`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `name` | `string` | 是 | 唯一插件 ID：`1..=64` 字符，字母或数字开头，仅限 `[A-Za-z0-9_-]` |
| `displayName` | `string` | 否 | 桌面端与 CLI 展示名（缺省回退为 `name`） |
| `version` | `string` | 否 | 语义化版本号，如 `"1.0.0"` |
| `description` | `string` | 否 | 一句话用途说明 |
| `author` | `string \| { name, url }` | 否 | 作者名或主页信息 |
| `repository` | `string \| { type, url }` | 否 | 源码仓库地址（`https://...` 在卡片上显示跳转按钮） |
| `logo` | `string` | 否 | 包内相对图标路径（如 `"assets/logo.svg"`，`<= 128 KB`） |
| `disabled` | `boolean` | 否 | 默认 `false`；即使为 `true`，通过 UI / CLI / `install_plugin` 新装时也会自动设为用户启用 |
| `suggestedPrompts` | `string[]` | 否 | 卡片底部最多展示前 4 条快捷试用指令胶囊 |

### 2.2 `mcp_config.json`

标准 `{"mcpServers": { "<server-name>": { ... } }}` 结构：

- **宏变量自动展开**：
  - `${PLUGIN_DIR}` / `${ODG_PLUGIN_DIR}`：展开为插件所在目录的绝对路径；
  - `${WORKSPACE_DIR}`：展开为当前会话所属洞府（工作区）目录的绝对路径；
  - `args` 中指向包内真实存在的相对脚本（如 `"scripts/server.py"`）会自动转为绝对路径，未指定 `cwd` 时默认以插件目录作为工作目录。
- **单次调用超时**：可选 `"timeoutSecs": 1800`（范围 `1..=3600` 秒，默认 `300` 秒），适配耗时编译、CAD 建模或批量测试类 MCP 工具。
- **命名消歧与工作区隔离**：
  - 未与 `~/.odg/mcp.json` 或更高优先级插件冲突时，保持原服务名 `mcp__<server>__<tool>`；冲突时自动加插件前缀消歧。
  - 项目级插件（`.odg/plugins` / `.agents/plugins`）提供的 MCP 服务严格限定在归属的已授信工作区可见可调，不会泄露到其他项目或闲谈会话。
- **无侵入环境变量覆写**：用户的覆写键值保存在 `~/.odg/settings.json` 的 `plugins.<name>.env` 中，永不改动磁盘上的插件包文件。

### 2.3 `skills/<skill-name>/SKILL.md`

遵循标准渐进式披露格式：顶部 `---` YAML 头声明 `name` 与 `description`（支持单行或 `>-` / `|` 多行文本），平时仅向模型展示名称和一句话简介，匹配任务时由 `load_skill` 读取正文。

### 2.4 `rules/*.md`

启用插件后，包内 `rules/*.md` 会拼入 `<plugin-rules plugin="<name>">` 系统提示词段（`AGENTS.md` 排最前）。请保持精炼，仅写核心领域红线与工具选用原则。

### 2.5 `agents/<agent-name>.md`

定义可由 `delegate(tasks: [{ name, task, agent: "<agent-name>" }])` 按名调度的专属子分身角色：

```markdown
---
name: security-auditor
description: 专注排查越权、注入与敏感凭据泄露的只读安全审计子分身
subagent: true
mainAgent: false
readOnly: false
tools: [read_file, search, find_files, batch_inspect, mcp:sec-scanner]
---

你是专属安全审计工程师……
```

- `readOnly: true` 会在内核层强制拦截一切文件修改、背景任务、非只读命令与外部 MCP 调用；
- `tools` 非空时，内核既在模型请求中裁剪工具列表，也在执行入口拒绝白名单外的调用（支持精确工具名、`Read`/`Edit`/`Write`/`Bash`/`Grep`/`Glob`/`LSP` 别名及 `mcp:<server>` 通配）。

### 2.6 `prompts/<command-name>.md`

自动注册为 `/<command-name>` 斜杠模板，正文支持 `$ARGUMENTS` 与 `$1`..`$9` 位置参数展开。

### 2.7 `workflows/<workflow-id>.json`

声明式多阶段工作流模板（与 `~/.odg/workflows/*.json` 和已授信项目的 `.odg/workflows/*.json` 共享同一 Schema），可通过 `/workflow` 启动，支持每阶段独立配置权限模式（严格禁止 `bypass`）、模型/角色、人类门控（`human_gate`）以及独立干净审查会话（`fresh_session: true`）。安装灵宝前的预览弹窗会明确列出包内附带的 `workflows` 模板清单。

---

## 3. 发现路径、优先级与 `plugins.json` 外挂

同名插件（`manifest.name` 相同）按以下优先级高者胜出（项目级路径须工作区已授信 `PROJECT_TRUST_GRANT` 才会加载）：

1. `<workspace>/.odg/plugins.json`
2. `<workspace>/.odg/plugins/*`
3. `<workspace>/.agents/plugins.json`
4. `<workspace>/.agents/plugins/*`
5. `~/.odg/plugins.json`
6. `~/.odg/plugins/*`

开发插件时，无需反复复制目录，可直接在 `~/.odg/plugins.json`（或已授信工作区的 `.odg/plugins.json`）中外挂源码目录并按类别裁剪：

```json
{
  "inherits": [],
  "entries": [
    {
      "path": "D:/dev/my-plugins/cad-suite",
      "includeOnly": ["mcp", "skills", "rules", "agents", "prompts"],
      "exclude": []
    }
  ]
}
```

---

## 4. 跨生态插件兼容与第三方灵宝坊（Marketplaces）

### 4.1 跨生态目录兼容垫片（开箱即装）

除原生 `plugin.json` + `mcp_config.json` 外，OmniDoppelganger 原生识别并兼容主流第三方编码 Agent 市场的插件格式：

- **Claude Code 插件包**：自动识别 `.claude-plugin/plugin.json`、`.mcp.json` 与 `plugin.json` 内联 `mcpServers`、`commands/*.md` 斜杠命令模板以及 `${CLAUDE_PLUGIN_ROOT}` 路径宏；
- **Gemini CLI 扩展包**：自动识别 `gemini-extension.json`（含内联 `mcpServers` 与 `httpUrl` Streamable HTTP 地址）、`contextFileName` / `GEMINI.md` 规则文件以及 `${extensionPath}` / `${workspacePath}` 路径宏。

### 4.2 接入或发布第三方灵宝坊（`.claude-plugin/marketplace.json` / `marketplace.json`）

第三方市场源配置保存在 `settings.json` 的 `plugin_sources` 中，目录索引缓存在 `~/.odg/cache/marketplaces/<id>.json`（**零静默后台联网**：仅在添加源或手动点击同步时拉取，打开界面仅读取本地缓存）。支持四类源址：

1. **GitHub 简写**：如 `anthropics/claude-plugins-official` 或 `<org>/<marketplace-repo>`；
2. **Git 仓库地址**：支持 HTTPS / SSH 及可选分支/Tag；若仓库未放索引清单，会自动扫描两层子目录中的有效插件包生成目录；
3. **独立 HTTPS `.json` 索引链接**：直接拉取静态 JSON 目录（`<= 2 MB`）；
4. **本机目录**：指向团队共享盘或本机多插件仓库目录。

市场清单示例（置于仓库 `.claude-plugin/marketplace.json` 或顶层 `marketplace.json`）：

```json
{
  "name": "Team Plugin Marketplace",
  "description": "团队内部工程与审查灵宝集",
  "owner": { "name": "Platform Team" },
  "plugins": [
    {
      "name": "arch-audit-suite",
      "displayName": "架构巡检灵宝",
      "version": "1.2.0",
      "description": "模块分层巡检 MCP + 秘籍 + 只读审查子分身",
      "category": "architecture",
      "source": "./plugins/arch-audit-suite"
    },
    {
      "name": "external-sec-pack",
      "version": "0.4.0",
      "description": "外部独立仓库插件（支持锁定分支与提交 SHA）",
      "category": "security",
      "source": {
        "source": "git-subdir",
        "url": "https://github.com/example/sec-plugins.git",
        "path": "packages/sec-pack",
        "ref": "main",
        "sha": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
      }
    }
  ]
}
```

> 当条目声明了 `sha`（`commit`）时，安装过程会在克隆后强制核验 `git rev-parse HEAD` 前缀匹配，防止上游分支被篡改。

---

## 5. 管理与命令行速查

- **桌面端**：打开 **设置 › 灵宝**（或输入 `/plugins` / `/灵宝`）：
  - **已收入**：从本地目录、Git 仓库或 `<灵宝>@<源名>` 谱名导入，一键启停、配置环境变量覆写与卸载；
  - **灵宝坊**：添加/同步/移除第三方插件源，按分类与关键词搜索，一键收入或检测新版本升炼更新。
- **分身自建与安装**：分身通过 `load_skill("plugin-authoring")` 读取规范并在洞府内构建校验后，调用 `install_plugin`（支持本地路径、Git URL 或 `<plugin>@<source>`；任何禁制下均须本尊在审批卡片确认后才会安装）。
- **CLI 命令**：
  ```bash
  odg plugin list [-C <workspace>] [--connect] [--json]
  odg plugin search [<query>] [--source <id>] [-C <workspace>] [--json]
  odg plugin install <source|plugin@source> [--path <subfolder>] [--project] [-C <workspace>] [--replace]
  odg plugin enable <name>
  odg plugin disable <name>
  odg plugin remove <name> [--project] [-C <workspace>]
  odg plugin source list [--json]
  odg plugin source add <url|owner/repo|dir> [--name <display>] [--branch <ref>]
  odg plugin source remove <id>
  odg plugin source refresh [<id>]
  ```

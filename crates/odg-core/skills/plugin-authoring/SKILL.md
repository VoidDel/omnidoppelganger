---
name: plugin-authoring
description: 设计、创建、校验、打包与安装 OmniDoppelganger 灵宝（兼容 Antigravity plugin.json 的通用插件包：聚合 MCP 法器、SKILL.md 秘籍、rules 规矩、agents 专属子分身与 prompts 模板）。当本尊要求开发新插件、把脚本/规则/工具打包成插件或排查插件结构问题时用
---

# 炼制灵宝（开发与打包通用插件）

灵宝（Plugin）是 OmniDoppelganger 兼容 Antigravity 目录规范的一站式扩展包，可把 **MCP 服务**、**专项秘籍（Skills）**、**领域规矩（Rules）**、**专属角色分身（Agents）** 与 **参数化指令模板（Prompts）** 收于同一目录，支持一键启停、无侵入环境变量覆写及跨项目复用。

## 1. 先做组件选型（各司其职，莫塞错处）

动手建目录前，先把要封装的能力按职责对号入座：

- **`mcp_config.json`（身外法器）**：需要让分身调用可执行程序、本地 Python/Node 服务或远程 HTTP 接口拿结构化结果时使用。
- **`rules/*.md`（常驻规矩）**：插件启用期间**每轮都会注入系统提示词**的领域红线与简短铁律（例如安全校验顺序、命名约定）。保持精炼，长篇教程放进 `skills/`。
- **`skills/<skill-name>/SKILL.md`（按需秘籍）**：平时只向模型展示名称与一句话简介，不占上下文；命中具体流程时才由 `load_skill` 展开全文，同目录可放辅助脚本与参考资料。
- **`agents/<agent-name>.md`（专属子分身）**：有独立人设、专属领域知识或严格工具白名单（如只读审计员、CAD 工程师）的角色，供主分身通过 `delegate(tasks: [{ name, task, agent: "<agent-name>" }])` 按名调度。
- **`prompts/<cmd>.md`（斜杠模板）**：高频固定句式的参数化快捷指令，自动注册为 `/<cmd> 参数`。

## 2. 标准目录布局与硬性限制

```text
<plugin-name>/
├── plugin.json                # 必需（亦兼容 .antigravity-plugin/plugin.json 或 .gemini-plugin/plugin.json）
├── mcp_config.json            # 可选：MCP 服务配置
├── assets/
│   └── logo.svg               # 可选：图标（svg/png/jpg/jpeg/webp，<= 128 KB）
├── scripts/                   # 可选：包内本地 MCP 服务端脚本或工具脚本
├── skills/
│   └── <skill-name>/
│       └── SKILL.md           # 可选：一部或多部专项秘籍
├── rules/
│   └── AGENTS.md              # 可选：领域规矩（*.md，AGENTS.md 排最前，单文件上限 16,000 字符）
├── agents/
│   └── <agent-name>.md        # 可选：专属子分身或主分身扩展角色（单文件上限 24,000 字符）
└── prompts/
    └── <command-name>.md      # 可选：参数化斜杠提示词模板
```

**硬性边界**：
- 单插件最多 **4,000 个文件**、总大小不超过 **100 MB**。
- 安装时自动忽略 `.git`、`node_modules`、`__pycache__` 与符号链接；包内任何相对路径严禁包含 `..` 或指向包外。

## 3. 各文件精确规范与示例

### 3.1 清单 `plugin.json`（必需）

- `name`（必填）：插件唯一标识，长度 `1..=64`，以 ASCII 字母或数字开头，仅允许字母、数字、`-`、`_`（如 `"api-doc-suite"`）。安装后的目录名即为此 `name`。
- `displayName`（推荐）：界面展示名称。
- `version`（推荐）：语义化版本号（如 `"0.1.0"`）。
- `description`（推荐）：一句话说明插件解决什么问题。
- `author`（可选）：字符串 `"作者"` 或对象 `{ "name": "作者", "url": "https://..." }`。
- `repository`（可选）：`"https://github.com/..."` 或 `{ "type": "git", "url": "https://..." }`。
- `logo`（可选）：包内图标相对路径（如 `"assets/logo.svg"`）。
- `disabled`（可选）：布尔值，默认 `false`（即使设为 `true`，通过 `install_plugin`、桌面端或 CLI 新安装时也会自动为用户启用）。
- `suggestedPrompts`（可选）：字符串数组，桌面端灵宝卡片上会展示前 4 条作为一键填入输入框的示例指令。

```json
{
  "name": "repo-inspector-suite",
  "displayName": "仓库深度巡检套件",
  "version": "0.1.0",
  "description": "聚合架构依赖扫描 MCP、巡检秘籍与只读安全审计子分身",
  "author": { "name": "Engineering Team" },
  "logo": "assets/logo.svg",
  "suggestedPrompts": [
    "扫描当前仓库模块循环依赖并生成报告",
    "派架构审计子分身检查未授信外部输入边界"
  ]
}
```

### 3.2 法器配置 `mcp_config.json`（可选）

支持 **stdio 进程**（`command` + `args` + 可选 `cwd`/`env`）与 **Streamable HTTP**（`url` + 可选 `headers`）：

- **路径宏自动展开**：
  - `${PLUGIN_DIR}`（或 `${ODG_PLUGIN_DIR}`）：展开为插件实际所在目录的绝对路径。
  - `${WORKSPACE_DIR}`：展开为当前会话所属洞府（工作区）目录的绝对路径。
  - 包内存在的相对脚本参数（如 `"scripts/mcp_server.py"`、`"scripts/server.mjs"`）会自动解析为绝对路径，且未填 `cwd` 时默认在插件根目录启动进程。
- **长任务超时**：默认单次调用超时 `300` 秒，耗时编译/建模/批处理工具可设 `"timeoutSecs": 1800`（范围 `1..=3600`）。
- **环境变量与密钥纪律**：**严禁把真实 API Key 或私钥写进 `mcp_config.json`**。在 `env` 中放公开默认地址或留给本尊在「设置 › 灵宝」卡片齿轮面板里覆写（覆写值保存在 `~/.odg/settings.json`，不改动插件目录文件）。

```json
{
  "mcpServers": {
    "dep-graph": {
      "command": "python",
      "args": ["scripts/dep_mcp_server.py", "--plugin-root=${PLUGIN_DIR}"],
      "env": {
        "INSPECT_MAX_DEPTH": "6",
        "WORKSPACE_HINT": "${WORKSPACE_DIR}"
      },
      "timeoutSecs": 600
    }
  }
}
```

> **编写本地 stdio MCP 服务的铁律**：
> 1. 协议采用标准 MCP JSON-RPC 2.0（按行 NDJSON 读写 `stdin` / `stdout`），至少正确响应 `initialize`、`notifications/initialized`、`tools/list` 与 `tools/call`。
> 2. **`stdout` 只能输出合法 JSON-RPC 消息**，严禁 `print()` 任何普通日志或横幅到 `stdout`，所有调试信息一律写入 `sys.stderr` / `console.error`，且每次写出 JSON 行后立即 `flush`。
> 3. 工具名保持简短清晰（暴露给模型时会自动拼为 `mcp__<server>__<tool>`，总长上限 64 字符）。

### 3.3 秘籍 `skills/<skill-name>/SKILL.md`（可选）

`skill-name` 仅使用小写字母、数字和 `-`（不与内置秘籍重名）：

```markdown
---
name: arch-audit
description: >-
  对代码库执行分层边界与依赖循环巡检的标准步骤。
  当需要生成架构体检报告或重构模块耦合时使用。
---

# 架构分层巡检

1. 先调用 `mcp__dep-graph__scan_imports` 获取模块依赖图……
```

### 3.4 规矩 `rules/*.md`（可选）

`rules/AGENTS.md` 会排在该插件其他规则文件之前加载。只写精炼的领域硬约束，指明遇到具体任务时优先调用哪个 MCP 工具、哪部秘籍或哪个子分身。

### 3.5 专属角色 `agents/<agent-name>.md`（可选）

通过 YAML frontmatter 定义角色属性与权限边界：

- `subagent`: 默认 `true`，允许主分身在 `delegate` 中通过 `"agent": "<name>"` 指派。
- `mainAgent`: 默认 `false`；设为 `true` 时其正文也会注入主分身提示词。
- `readOnly`: 默认 `false`；设为 `true` 时强制只读（拦截一切写文件、背景进程、非只读命令与外部 MCP 调用）。
- `tools`: 可选工具白名单（如 `[read_file, search, find_files, mcp:dep-graph]`；支持常见别名 `Read`/`Edit`/`Write`/`Bash`/`Grep`/`Glob`/`LSP` 及 `mcp:<server>` 服务级通配；不填则允许全部子分身常规工具）。

```markdown
---
name: arch-auditor
description: 只读架构与安全边界审查专家，专注排查跨层违规依赖与注入风险
subagent: true
readOnly: false
tools: [read_file, search, find_files, batch_inspect, mcp:dep-graph]
---

你是专属架构审查工程师。只根据代码事实与依赖图工具给出带文件路径与行号的结论，不修改业务源码。
```

### 3.6 斜杠模板 `prompts/<command-name>.md`（可选）

支持 `$ARGUMENTS`（全部参数文本）及 `$1`..`$9`（按空格/引号切分的位置参数）：

```markdown
---
description: 对指定目录执行快速模块依赖体检
argument-hint: <目标目录路径>
---

请加载 `arch-audit` 秘籍，针对目录 `$1` 执行模块依赖扫描并输出体检清单。额外要求：$ARGUMENTS
```

## 4. 标准构建、校验与安装流程（必循步骤）

1. **在当前洞府内搭架子，绝不直写系统插件目录**
   - 在当前工作区（例如 `plugins/<plugin-name>/` 或临时构建目录 `.plugin-build/<plugin-name>/`）中用 `write_file` / `edit_file` 编写全部插件文件。
   - **严禁**绕过审批直接用文件工具或 shell 命令往 `~/.odg/plugins`、`.odg/plugins` 或 `.agents/plugins` 拷写文件。

2. **安装前静态与运行自检（零缺陷门禁）**
   - 用命令或脚本校验 `plugin.json` 与 `mcp_config.json` 为合法 JSON（无尾随逗号、无语法错误），确认 `name` 合法且 `logo`（如有）真实存在且 `<= 128 KB`。
   - 若编写了本地 MCP 脚本（Python / Node），**必须**先在命令行做一次真实握手冒烟测试：向脚本 `stdin` 发送一行 `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}` 与 `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`，验证 `stdout` 干净返回合法 JSON 且退出无报错。
   - 核查所有 `SKILL.md`、`agents/*.md`、`prompts/*.md` 的 `---` frontmatter 闭合完整，且未遗留真实密钥或无关缓存目录。

3. **调用 `install_plugin` 请示安装**
   - 自检通过后，调用 `install_plugin` 工具：
     - `source`: 指向刚在工作区构建好的插件目录路径（亦支持 Git 仓库 URL 或已添加灵宝坊中的 `<plugin>@<source>` 谱名；若为含多个插件的仓库根目录，配合 `path` 指定子目录）；
     - `scope`: 默认 `"user"`（装入 `~/.odg/plugins/<name>`，对所有会话生效）；若仅服务当前仓库，传 `"project"`（装入 `.odg/plugins/<name>`，当前已授信工作区生效）；
     - `replace`: 若更新已装同名插件，传 `true`。
   - 本尊在审批卡片上确认包内组件清单并批准后，OmniDoppelganger 会自动完成原子安装、启用插件并连接其 MCP 服务。
   - **跨生态兼容提示**：OmniDoppelganger 同时兼容 Claude Code 插件（`.claude-plugin/plugin.json`、`.mcp.json`、`commands/*.md`、`${CLAUDE_PLUGIN_ROOT}`）与 Gemini CLI 扩展（`gemini-extension.json`、`httpUrl`、`GEMINI.md`、`${extensionPath}`），若本尊要求将第三方市场仓库打包或迁移为灵宝坊（`.claude-plugin/marketplace.json` 或 `marketplace.json`），可直接沿用标准 `{"name", "plugins": [{"name", "version", "description", "source"}]}` 清单格式。

4. **交付或外挂说明**
   - 若本尊希望在源码目录原地开发调试而不复制文件，可告知在 `~/.odg/plugins.json`（或已授信项目的 `.odg/plugins.json`）中配置外挂清单：
     ```json
     {
       "entries": [
         {
           "path": "D:/path/to/my-plugin",
           "includeOnly": ["mcp", "skills", "rules", "agents", "prompts"],
           "exclude": []
         }
       ]
     }
     ```
   - 若本尊要求导出独立压缩包（如 `.zip`）以便分发给他人，在洞府内打包（排除 `.git`、`node_modules`、`__pycache__`）并调用 `deliver_files` 交付。

# AGENTS.md — OmniDoppelganger 开发指南

本文件面向在 OmniDoppelganger（`odg`）仓库中工作的 Agent，只记录读代码不容易直接看出、跨模块隐性联动、或容易踩坑的架构约束与工程约定。

## 1. 项目定位与术语对照

OmniDoppelganger 是一个本地优先（local-first）的编码 Agent 桌面应用与命令行工具：Rust 2024 核心引擎（`odg-core`）+ CLI（`odg-cli`）+ Tauri v2 桌面壳（`src-tauri`）+ React 19 / TypeScript 前端（`src`）。支持多家原生 LLM 协议（Anthropic、OpenAI Responses、Gemini、DeepSeek/Kimi/GLM/通用 Chat Completions）以及 6 种本机编码 Agent CLI 无头流式驱动（`agy`、`codex`、`claude`、`cursor-agent`、`grok`、`opencode`）。

界面默认语言（`zh-CN`）与文档使用修仙雅言，而代码标识使用英文。改代码或查问题时请按此表对齐：

| 雅言术语 | 现代含义 | 代码标识 / 位置 |
|---|---|---|
| 本尊 / 分身 / 子分身 | 用户 / Agent 会话 / 并行子 Agent | `Session` / `delegate` 工具（`parent` 字段） |
| 洞府 / 闲谈 | 工作区目录 / 无项目纯聊天目录 | `workspace` / `$ODG_HOME/闲谈`（`settings::chat_folder()`） |
| 宗门 / 心法 / 境界 | 模型供应商 / 模型 ID / 推理深度 | `provider` / `model`（含 `auto` 智能路由）/ `effort` |
| 禁制（五档） | 权限审批模式 | `policy::Mode`: `manual`（步步请示）、`edit`（府内自便，默认）、`plan`（先谋后动）、`auto`（放手施为）、`bypass`（全权托付） |
| 护法 / 结界 | 自动模式命令审核模型 / OS 写沙箱 | `agent::GUARDIAN` / `sandbox.rs`（Linux Landlock、macOS `sandbox-exec`，Windows 暂无） |
| 灵宝 | 通用插件包（聚合 MCP + 秘籍 + 规矩 + 子分身 + 模板） | `plugins.rs`（`~/.odg/plugins`、`~/.odg/plugins.json`、`.odg/plugins`、`.agents/plugins`） |
| 身外法器 / 秘籍 | MCP 服务 / 可按需加载的 Skill | `mcp.rs`（`~/.odg/mcp.json`）/ `skills.rs`（`~/.odg/skills`、`.odg/skills`） |
| 文房 / 丹青 | 独立 Python 文档运行时 / 图像生成 | `runtime.rs`（`~/.odg/runtime`）/ `imagegen.rs`（`generate_image`） |
| 功课 / 旁聊 / 识海 / 灵石 | 定时任务 / 侧边只读对话 / 跨会话记忆 / Token 与费用 | `schedule.rs` / `aside.rs` / `memory.rs`（`~/.odg/memory`）/ `pricing.rs`、`model_usage.rs` |

## 2. 目录结构与边界

| 路径 | 职责与边界 |
|---|---|
| `crates/odg-core/` | 纯核心引擎，**严禁依赖 Tauri**。包含追加式会话日志（`session.rs`、`events.rs`）、Agent 循环（`agent.rs`、`agent/`）、协议流式客户端、CLI 驱动（`cli_agents.rs`、`cli_agents/`）与通用 ACP 驱动（`acp/`）、Git 引擎与 Hunk/行级补丁（`git/`）、声明式工作流引擎（`workflows/`）、离席 IM/Webhook 传讯桥（`channels/`）、回环预览审查代理（`preview_proxy.rs`）、工具集（`tools.rs`、`tools/`）、审批与命令安全（`policy.rs`、`safety.rs`、`sandbox.rs`、`grants.rs`）、Plugins/LSP/MCP/Skills/Memory/Documents/Worktree/Daemon，以及内置 16 部秘籍（`crates/odg-core/skills/`，含 `plugin-authoring` 灵宝开发规范） |
| `crates/odg-cli/` | 命令行入口 `odg`（含 `odg daemon`），与桌面端共享 `$ODG_HOME` 状态和核心循环 |
| `src-tauri/` | Tauri v2 桌面壳：`AppCore`（`state.rs`）刻意与 `tauri::State`/窗口解耦以支持无头单测；`commands/` 按域拆分为 `sessions`、`workbench`、`workflows`、`channels`、`git`、`remote`、`runtime_lsp`、`settings_ext` 并统一注册于 `commands/mod.rs`；另含 `pty.rs`、`watcher.rs`、`notify.rs`、`tray.rs`、`window_state.rs` |
| `src/` | React 19 + TS 前端：`lib/fold.ts` 从事件日志纯函数折叠出对话视图，`lib/streamStore.ts` 承接高频流式块，`lib/api.ts` 与 `lib/types.ts` 对接 Tauri IPC，`hooks/` 封装会话/斜杠命令/工作台状态，`i18n/` 三套词典，`styles/` 设计令牌与样式 |
| `e2e/` | Windows 专用 WebView2 CDP 实窗端到端测试（`run.mjs` + `mock-llm.mjs` + `mcp-server.mjs`），在临时隔离目录运行 |
| `scripts/` | CI 门禁与发版脚本：`check-version.mjs`、`check-docs.mjs`、`bump-version.mjs` |
| `doc/` | 用户文档与设计文档（部分内容受 `scripts/check-docs.mjs` 强校验） |
| `packaging/arch/` | Arch Linux `PKGBUILD` 与 `.SRCINFO`（版本号纳入全仓一致性校验） |

运行时数据目录由 `ODG_HOME` 环境变量决定，默认 `~/.odg`。桌面端、CLI 与后台守护进程共用该目录，并通过 `desktop.pid` 协调功课执行避免重复触发。

## 3. 构建、运行与验证

环境要求：**Rust 1.85+**（edition 2024）、**Node.js 24**、**pnpm 12** 及平台 Tauri v2 系统依赖（Windows 需 VS C++ 生成工具与 WebView2；Linux 需 `libwebkit2gtk-4.1-dev`、`librsvg2-dev`、`libappindicator3-dev`、`libssl-dev` 等）。

### 日常开发

```bash
pnpm install
pnpm tauri dev                      # 带热重载的桌面应用（Vite 端口固定 1420）
cargo run -p odg-cli -- --help      # 仅调试核心库或 CLI，无需起桌面窗口
```

### 提交前完整检查（与 `.github/workflows/ci.yml` 对齐）

> **重要顺序**：`src-tauri` 在编译期通过 `tauri::generate_context!()` 内嵌 `../dist`，因此修改前后端后必须先运行 `pnpm build`，再跑 `cargo clippy` / `cargo test --workspace`。

```bash
node scripts/check-version.mjs                         # 校验全仓清单版本号一致
node scripts/check-docs.mjs                            # 校验内置秘籍、斜杠命令、工具与隐私文档同步
pnpm lint                                              # Biome 静态检查（仅 src/）
pnpm test                                              # Vitest 前端单测（happy-dom）
pnpm build                                             # tsc 类型检查 + Vite 打包到 dist/
cargo fmt --all -- --check                             # Rust 格式检查（见 rustfmt.toml）
cargo clippy --workspace --all-targets -- -D warnings  # Rust 零警告静态检查
cargo test --workspace                                 # 核心库、CLI 与桌面壳全量测试
pnpm run eval                                          # 确定性 Agent 场景回归评测（odg-core/tests/evals.rs）
```

常用专项测试：
- 协议与 CLI 流式契约测试：`cargo test -p odg-core --test contracts`（覆盖 7 家云端 SSE 与 6 种外部 CLI NDJSON 在任意字节切分下的解析）。
- Windows 实窗 E2E：`pnpm e2e --build`（首次或改过代码后构建到 `target/e2e`，避免与运行中的 `tauri dev` 冲突 `target/debug`）或 `pnpm e2e`（复用上次构建）。
- 供应链审计（CI 中运行）：`pnpm audit --prod --audit-level=high` 与 `cargo deny check advisories bans sources`。

## 4. 核心架构铁律与编码约定

1. **追加式事件日志是唯一事实来源**：
   - 每个会话只追加写入 `session.v1.jsonl`（历史绝不原地修改）。当前 `FORMAT_VERSION = 24`（`crates/odg-core/src/session.rs`）。
   - 发给模型的上下文（`session.rs::derive_messages`）和前端界面（`src/lib/fold.ts`）必须纯粹从事件序列推导。任何模型可见的新输入都要先定义对应的 `Event`。
   - 对日志格式做不向后兼容的新增/调整时，必须递增 `FORMAT_VERSION` 并更新头部注释；旧版本构建会拒绝读取更高版本日志（`FutureFormat`）。
2. **绝不留下悬空的 `tool_use`**：
   - 无论回合正常结束、被用户取消、审批拒绝/超时还是异常中断，日志中每个工具调用都必须落盘对应的工具结果。
3. **新增或修改工具必须四件套齐全**：
   - 工具实现与 Schema：`crates/odg-core/src/tools/` 与 `tools/specs.rs`（注意是否应对只读子分身 `read_only: true` 或旁聊剥离）。
   - 审批策略：`crates/odg-core/src/policy.rs` 中五档 `Mode` 的判定逻辑（以及是否允许 `GrantStore::keeps` 持久化“此府永准”）。
   - 前端卡片：`src/components/ToolCard.tsx` 中的单字印章（`sealOf`）、视觉权重（`LOOKS` / `weigh`）及结果渲染；改动文件的工具需同步更新 `editsFiles`（Rust `tools/files.rs` 与 TS `lib/fold.ts` 两处）。
   - 自动化测试与 `doc/TOOLS.md`。
4. **跨端协议与结构化错误码**：
   - 新增或修改 Tauri command 需同步：`src-tauri/src/commands/mod.rs` 注册 -> `src/lib/api.ts` 调用 -> `src/lib/types.ts` 类型对齐。
   - 需要前端本地化或分支处理的后端错误，使用 `src-tauri/src/error.rs`（或 `odg_core::skills::ERR_*`）输出 `[ERR_<CODE>] <msg>` / `[ERR_<CODE>] k=v | <msg>`，在 `src/lib/errorCode.ts` 解析，禁止用正则匹配英文报错句子。
5. **三套 i18n 强一致约束**：
   - `src/i18n/zh-CN.ts`、`src/i18n/zh-plain.ts`、`src/i18n/en.ts` 的键集合及每个键里的 `{placeholder}` 变量名必须 100% 一致（`src/i18n/i18n.test.ts` 硬校验）。
   - 英文模式下发给模型的内置提示词（如 `/init`、`/review`、旁聊转发）不得出现中文字符（同上测试校验）。
6. **高频流式更新不进顶层 React State**：
   - 后端 `src-tauri/src/state.rs::forward_session_events` 以 12ms 窗口合并相邻同索引 `TextDelta`/`ThinkingDelta`（控制/日志事件立即按序刷出）。
   - 前端通过 `src/lib/streamStore.ts`（`useSyncExternalStore` + rAF 合并）仅让叶子 `<Streaming>` 组件重渲染。
7. **样式令牌与“符箓”语义**：
   - 支持四套调色板：`light`（白昼）、`pure-white`（素雪）、`dark`（玄夜）、`one-dark-pro`（墨韵），修改样式需兼顾明暗主题和键盘可达性（`Esc` 关闭弹层、`aria-label`）。
   - 青玉色（`--jade`）用于发送/传令，朱砂色（`--cinnabar`）专用于批准与警示，不要混用。
   - `src/styles/tokens.test.ts` 强制检查：`src/` 内所有 `var(--*)` 必须有定义，且禁止使用已废弃的 `--border`、`--paper`、`--paper-2`、`--gold-ink`、`--hover`。
8. **Rust 与前端风格细节**：
   - Rust 锁统一优先使用 `odg_core::sync_ext::MutexExt::lock_unpoisoned()`，防止单个任务 panic 导致锁中毒并连累其他会话。
   - Rust 格式化按 `rustfmt.toml`（`max_width = 120`、`reorder_imports = true`、`reorder_modules = true`）。
   - `biome.json` 仅开启 linter（关闭 formatter），未使用变量/导入和 Hooks 顶层规则为 error。
   - 提交信息使用 `类型(范围): 说明`（`feat`/`fix`/`refactor`/`test`/`docs`/`style`/`build`/`ci`/`chore`）。

## 5. 容易踩坑的地方

- **忘记先 `pnpm build` 导致 Cargo 报错或测到旧前端**：`src-tauri` 直接打包 `dist/`，改过前端或刚拉新分支时先跑 `pnpm build`。
- **改动内置秘籍/斜杠命令触发 `check-docs.mjs` 失败**：
  - `scripts/check-docs.mjs` 会解析 `crates/odg-core/src/skills.rs` 中的 `pub const BUILTINS`，要求 `README.md` 和 `doc/user-guide.md` 同时包含每个秘籍的 `` `id` `` 以及对应的中文总数词（例如 16 部须写“十六部”，并禁止残留“十四部”、“十五部”等旧词）。
  - 同时强校验 `/usage`、`/files`、`/git`、`/terminal`、`/plugins`、`/memory`、`/init` 别名（`/立规矩`、`/规矩`）、“30 秒”超时说明、`doc/TOOLS.md`（`batch_inspect`、`read_only` 与当前版本号）与 `doc/privacy.md`（`auto_update_runtime`、`/v1/models`、`agy`），以及 `README.md`（“当前是 X”）、`doc/ROADMAP.md` 的现状标题和 `doc/TOOLS.md` 的基准版本号，三者须与 `package.json` 版本一致。
- **手改版本号漏掉清单**：发版改版本号不要手改单个文件，使用：
  ```bash
  node scripts/bump-version.mjs <版本号>
  cargo check --workspace
  node scripts/check-version.mjs
  ```
  会自动同步根 `Cargo.toml`、`Cargo.lock` 里的工作区包、`package.json`、`src-tauri/tauri.conf.json`、`packaging/arch/PKGBUILD` 与 `.SRCINFO`，以及 `README.md` / `doc/ROADMAP.md` / `doc/TOOLS.md` 里的版本字样（各 crate 通过 `version.workspace = true` 继承）。
- **切勿将根 `Cargo.toml` `[profile.release]` 的 `panic = "unwind"` 改为 `abort`**：`documents.rs` / `pdf.rs` 依赖 `std::panic::catch_unwind` 捕获第三方 PDF/Office 解析库内部 panic，改为 `abort` 会导致解析畸形文档直接杀掉整个应用。
- **三端 CI 的 `#[cfg]` 死代码与导入警告**：CI 在 Windows、Ubuntu、macOS 均以 `clippy --all-targets -- -D warnings` 运行。修改 `notify.rs`（macOS 原生通知）、`sandbox.rs`（Linux Landlock / macOS `sandbox-exec`）、`pty.rs` 或 `cli_agents.rs`（Windows `.cmd` shim）时，所有平台专属类型、常量和 `use` 必须加齐 `#[cfg(...)]`。
- **安全与权限红线**：
  - `Mode::Bypass` 仅限由用户在单个会话内手动确认开启（或 CLI 显式指定 `--mode bypass`），不得设为默认模式或用于定时功课。
  - 凡会持久改变后续行为的安装动作（`install_plugin`、`install_skill`、`add_mcp_server`、`language_server(install: true)`、`document_runtime(install: true)`）在 `policy::check_in` 中先于 `Bypass` 判断，**任何模式下都必须请示**（`Plan` 模式下拒绝）。
  - 陌生工作区的 `AGENTS.md` / `CLAUDE.md` / `.odg/skills/` / `.odg/prompts/` / `.odg/plugins*` / `.agents/plugins*` 受 `PROJECT_TRUST_GRANT` 门禁限制，未信任前不会加载，且未授信探测不得跟随外部路径或符号链接。
  - `run_command` 会剥离 `SENSITIVE_ENV_VARS`；外部 CLI 进程通过 `cli_agents::scrubbed_env_keys` 剥离无关供应商 API Key，新增供应商环境变量时两处都需同步检查。
- **跨宗门切换会话的协议兼容**：会话在两轮之间可切换 `provider`（`ModelChanged { provider: Some(...) }`），此时 `session.rs` 会把先前供应商的回复降级为通用内容块并剥离原供应商专属的 `thinking`/签名块；不要假设日志里所有历史块都属于当前协议。
- **桌面窗口生命周期与清理**：`src-tauri/tauri.conf.json` 默认 `"visible": false`，启动时在 `lib.rs` 恢复窗口几何信息后再显示（`--background` 启动保持隐藏）；`close_to_tray` 默认开启，拦截窗口关闭为隐藏，真正的资源清理（清除 `desktop.pid`、杀后台任务、关闭 MCP/LSP/PTY/Watcher、`model_usage.flush_sync()`）都在 `RunEvent::Exit` 中执行，新增常驻子进程或状态缓存时必须在那里挂退出钩子。
- **CSP 与字体打包**：`tauri.conf.json` 的 CSP 禁止前端直连外部网络或加载远端图片/字体；`vite.config.ts` 的 `woff2Only` 插件会裁掉 `@fontsource` 与 `katex` 的 `.woff`/`.ttf` 回退以减小包体积，本地自定义字体放 `public/fonts/` 并在 `src/styles/tokens.css` 声明。
- **依赖供应链冷却期与 crate 审计**：CI 使用 `pnpm 12`（默认对发布不满 24 小时的 npm 版本启用冷却期拦截），升级或新增前端依赖时避免选用刚发布的版本；新增 Rust 依赖需满足 `deny.toml`（禁止通配符版本、非 crates.io 源与未豁免的安全公告）。
- **测试隔离**：所有测试绝不读写本机真实 `~/.odg`，使用临时目录覆盖 `ODG_HOME` 或直接实例化隔离的 `SessionStore` / `AppCore`。

# OmniDoppelganger 六大能力演进开发与测试计划

> **文档状态**：规划定稿（v1.0）  
> **基线版本**：`v0.8.19`（`FORMAT_VERSION = 22`）  
> **覆盖范围**：面向多 Agent 生态、精细化代码审阅、并行调度、可视化批注、声明式流水线与离桌审批的 6 项核心增强（`WS-1` ~ `WS-6`）  
> **目标版本线**：`v0.9.0` ~ `v0.9.3`（为 `v1.0` 正式版筑底）

---

## 目录

- [一、总体架构原则与演进路线](#一总体架构原则与演进路线)
- [二、六大方向详细开发设计](#二六大方向详细开发设计)
  - [WS-1：ACP（Agent Client Protocol）通用驱动](#ws-1acpagent-client-protocol通用驱动)
  - [WS-2：Git 工作台升级（Hunk/行级局部提交 + 内联 Diff 审阅批注池）](#ws-2git-工作台升级hunk行级局部提交--内联-diff-审阅批注池)
  - [WS-3：分屏工作台升级（全局会话看板 + 多栏对比 + 跨分身 Handoff）](#ws-3分屏工作台升级全局会话看板--多栏对比--跨分身-handoff)
  - [WS-4：预览与产物（Artifacts）可视化元素/区域批注](#ws-4预览与产物artifacts可视化元素区域批注)
  - [WS-5：声明式多阶段工作流（Workflow Templates）](#ws-5声明式多阶段工作流workflow-templates)
  - [WS-6：轻量“离桌通知与远程候旨审批”通道（IM Bot Bridge）](#ws-6轻量离桌通知与远程候旨审批通道im-bot-bridge)
- [三、全链路测试与验证计划](#三全链路测试与验证计划)
- [四、分期里程碑、并发分工与风险控制](#四分期里程碑并发分工与风险控制)
- [五、上线与合入总门禁（Definition of Done）](#五上线与合入总门禁definition-of-done)

---

## 一、总体架构原则与演进路线

### 1.1 必须遵守的仓库铁律（与 `AGENTS.md` 对齐）

1. **追加式事件日志单一事实来源**：凡是影响模型上下文、会话谱系或状态机恢复的新输入（如跨分身交接、工作流阶段推进、远程通道审批来源），必须在 `crates/odg-core/src/events.rs` 中定义对应 `Event`，并按计划统一递增 `crates/odg-core/src/session.rs` 的 `FORMAT_VERSION`（旧版构建按 `FutureFormat` 安全拒绝，新版对 `v1..v22` 保持 100% 向前读取兼容）。
2. **绝不留下悬空 `tool_use` 与悬空审批**：无论 ACP 外部代理崩溃、用户取消、审批超时还是 IM 通道与桌面端同时点击审批，日志与状态机都必须落盘唯一、终态的结果事件。
3. **安全红线 Fail-Closed**：
   - 项目内声明的 `workflows/*.json`、ACP 配置等一律纳入 `PROJECT_TRUST_GRANT` 信任门禁，未授信前绝不加载，也不跟随外部符号链接。
   - 安装类动作、绕过沙箱、`Mode::Bypass` 开关等高危权限保持严格边界；远程 IM 通道默认**禁止**开启 `Bypass` 或授予跨会话永久通行符。
   - 新增凭证（IM Bot Token / App Secret / ACP 专有密钥）一律走系统凭据管理器（`SettingsStore` / `SystemVault`），外部进程沿用 `scrubbed_env_keys` 剥离无关密钥。
4. **跨端协议与错误码规范**：新增 Tauri Command 须同步注册 `src-tauri/src/commands/mod.rs` → `src/lib/api.ts` → `src/lib/types.ts`（并同步规划 `remote` RPC 透传能力）；面向前端分支处理或本地化的错误使用 `[ERR_<CODE>]` 结构化格式并在 `src/lib/errorCode.ts` 解析。
5. **三套 i18n 与“符箓”令牌强一致**：`src/i18n/{zh-CN,zh-plain,en}.ts` 键集合与 `{placeholder}` 100% 对齐，英文模式下发往模型的模板与交接提示词不得混入中文；样式仅使用定义令牌，严禁引入已废弃变量，并兼顾四套调色板与键盘可达性（`Esc`、`aria-label`）。
6. **核心引擎与壳层解耦**：新业务逻辑优先沉淀在 `crates/odg-core/`（严禁依赖 Tauri），桌面壳 `src-tauri/src/` 保持薄桥接，使绝大部分流程可在 `AppCore` 无头单测中验证；Rust 锁统一使用 `MutexExt::lock_unpoisoned()`。
7. **禁止在已过重的单文件中继续堆砌**：新增功能一律按独立子模块拆分（如 `crates/odg-core/src/acp/`、`workflows/`、`channels/`，前端拆分独立组件与 hooks），避免继续膨胀 `session.rs`（4,190 行）、`plugins.rs`（2,968 行）、`Settings.tsx`（1,992 行）等热点文件。

### 1.2 日志格式版本（`FORMAT_VERSION`）收敛规划

为避免频繁提升日志格式版本，将 6 个方向中需要新增持久化事件的改动按里程碑打包收敛为两次版本演进：

| 版本 | 对应里程碑 | 新增事件 / 字段 | 向后兼容策略 |
|---|---|---|---|
| `FORMAT_VERSION = 23` | **M2**（`WS-1` + `WS-3`） | `Event::SessionHandoff`（记录源/目标会话交接谱系与摘要）；`Event::ExternalSession` 扩展 `acp` 后端标识与能力元数据；`Event::ApprovalResolved` 增加可选 `source` 字段（`#[serde(default)]`） | 新增可选字段均加 `#[serde(default, skip_serializing_if = "...")]`；旧 `v1..v22` 日志零迁移直读 |
| `FORMAT_VERSION = 24` | **M3**（`WS-5` + `WS-6`） | `Event::WorkflowStarted`、`Event::WorkflowStageUpdated`、`Event::WorkflowFinished`；`ApprovalResolved.source` 扩展记录远程通道审计标识（如 `channel:telegram` / `channel:feishu`） | 同上；回溯模式（`Replay`）同步支持渲染交接节点与工作流阶段跃迁 |

### 1.3 总体依赖拓扑与分期规划

```mermaid
flowchart LR
    subgraph M1["Milestone 1 (v0.9.0) · 高频写代码闭环"]
        WS2["WS-2: Git Hunk 局部提交\n+ 内联 Diff 审阅批注池"]
        WS3A["WS-3a: Studio i18n 修复\n+ 会话总览看板"]
    end

    subgraph M2["Milestone 2 (v0.9.1) · 生态破壁与多窗协同"]
        WS1["WS-1: ACP 通用协议驱动\n+ 双向权限审批接入"]
        WS3B["WS-3b: 多栏分屏布局\n+ 跨分身 Handoff 交接"]
    end

    subgraph M3["Milestone 3 (v0.9.2) · 视觉反馈与流程编排"]
        WS4["WS-4: 预览页与产物\n可视化点选/框选批注"]
        WS5["WS-5: 声明式多阶段\nWorkflow 工作流引擎"]
    end

    subgraph M4["Milestone 4 (v0.9.3) · 离桌闭环与全局加固"]
        WS6["WS-6: 轻量 IM Bot\n通知与远程候旨审批"]
        E2E["全量 WebView2 E2E\n+ 三端 CI & 文档同步"]
    end

    WS2 --> WS3B
    WS3A --> WS3B
    WS1 --> WS5
    WS3B --> WS5
    WS2 --> WS4
    WS5 --> WS6
    WS4 --> E2E
    WS6 --> E2E
```

---

## 二、六大方向详细开发设计

---

### WS-1：ACP（Agent Client Protocol）通用驱动

#### 1. 目标与价值
在保留现有 6 个原生 CLI 驱动平滑兼容的前提下，引入标准 **Agent Client Protocol（JSON-RPC 2.0 over stdio）** 通用客户端，实现：
- 零代码改动接入 40+ 支持 ACP 的外部编码 Agent（如 Claude Code ACP、Codex ACP、OpenCode、Pi、Cline、Gemini CLI、DeepSeek Harness 等）；
- 通过 ACP 反向请求 `session/request_permission`，将外部 Agent 的敏感操作重新接入 ODG 原生五档禁制、审批卡片、护法审核与超时自动驳回状态机。

#### 2. 架构设计与模块拆分

**新增 Rust 核心模块（`crates/odg-core/src/acp/`）：**
- `mod.rs`：模块导出、错误码（`ERR_ACP_SPAWN_FAILED`、`ERR_ACP_HANDSHAKE_FAILED`、`ERR_ACP_PROTOCOL`、`ERR_ACP_TIMEOUT`）。
- `protocol.rs`：ACP JSON-RPC 2.0 消息定义（严格 typed serde）：
  - Client → Agent：`initialize`、`session/new`、`session/load`（能力协商支持时）、`session/prompt`、`session/cancel`、`session/set_mode`。
  - Agent → Client Notification：`session/update`（`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`plan`、`current_mode_update`）。
  - Agent → Client Reverse Request：`session/request_permission`、可选 `fs/read_text_file`、`fs/write_text_file`（开启时由 ODG 统一落盘并接入 `undo.rs` 逐轮快照！）。
- `client.rs`：长生命周期异步双向 JSON-RPC 传输层（参考 `crates/odg-core/src/lsp/client.rs` 经验，采用行分隔 JSON-RPC / Content-Length 兼容帧解析，单行上限 `MAX_ACP_LINE_BYTES = 16 MiB`，读写分离任务、请求 ID 关联表、Drop 时优雅终止进程树）。
- `permissions.rs`：将 `session/request_permission` 桥接到 ODG `policy::Mode` 与审批通道：
  - `Mode::Manual`：一律弹出 ODG 审批卡片；
  - `Mode::Edit`：工作区内普通文件写入自动选 `allow_once`，命令/越界路径/敏感目录（`.git`、`.odg`）弹出审批卡片；
  - `Mode::Plan`：写操作与命令直接返回 `reject`（并在回复中说明当前为先谋后动模式）；
  - `Mode::Auto`：先经 `safety.rs` / 护法判定，高危或不确定项弹出审批卡片并遵循 `approval_timeout`（默认 30s 超时自动返回 `reject`）；
  - `Mode::Bypass`：自动选 `allow_once`（但仍识别并拦截显式安装类动作或不可信上下文边界）。
- `registry.rs`：内置常见 ACP Agent 预置探测清单（二进制名、启动参数、版本探针）+ 用户自定义配置读写（`~/.odg/acp.json`，格式兼容主流 `command`/`args`/`env`/`cwd` 声明，允许用户在设置页新增/启停自定义 ACP 宗门）。

**核心集成点：**
- `crates/odg-core/src/providers.rs`：`Protocol` 新增 `Protocol::Acp`（或 `CliKind::Acp` 携带 `agent_id`），在 `Router` 中路由至 `AcpRunner`；支持在会话内按 `Event::ExternalSession { backend: "acp:<id>", session_id }` 持久化与恢复。
- `crates/odg-core/src/agent.rs`：当回合路由到 ACP 后端时，将 `session/update` 实时映射为 `StreamDelta`、`Event::ToolUse` / `Event::ToolResult`、`Event::TodoUpdated`，将 `session/request_permission` 走与原生工具一致的 `UiEvent::ApprovalRequested` + `oneshot` 通道；收到 `CancellationToken` 取消时发送 `session/cancel` 并确保所有挂起审批返回拒绝、所有未闭合 `tool_call` 补齐 `ToolResult`（严守“绝不悬空 `tool_use`”铁律）。
- `crates/odg-core/src/undo.rs`：若外部 ACP Agent 支持 `fs/write_text_file` 委托给客户端执行，直接纳入 ODG 原生文件快照；否则沿用现有外部 CLI 工作区变更快照机制。

**Tauri IPC 与前端改动：**
- `src-tauri/src/commands/settings_ext.rs` & `commands/mod.rs`：新增 `list_acp_agents`、`detect_acp_agents`、`save_acp_agent`、`remove_acp_agent`、`test_acp_agent`。
- `src/components/AcpSettingsSection.tsx`（独立拆出，不继续塞进 1,992 行的 `Settings.tsx`）：展示已探测/自定义 ACP Agent 列表、一键检测连通性、启停开关、参数/环境变量配置。
- `src/components/Pickers.tsx`：模型/宗门选择器中平滑呈现已启用的 ACP 宗门，带明确徽标区分“原生协议 / 本机 CLI / ACP”。
- `src/components/ApprovalCard.tsx`：支持渲染 ACP 来源的自定义权限选项（映射到 ODG「准一次 / 之后都准 / 驳回」文案与朱砂印语义）。

#### 3. 安全边界
- 启动 ACP 子进程前必须通过 `cli_agents::scrubbed_env_keys` 剥离无关供应商 API Key，仅注入用户为该 ACP 显式配置的 `env`。
- 若 ACP 配置来自工作区级文件（如未来支持 `.odg/acp.json`），必须经过 `PROJECT_TRUST_GRANT` 信任门禁且安装/新增操作永不跳过审批。
- 限制单个会话同时仅持有一个活跃 ACP 子进程，应用 `RunEvent::Exit` 时在 `AppCore` 退出钩子中统一清理所有常驻 ACP 进程。

#### 4. 验收标准
- 使用 Mock ACP Server 跑通 `initialize` → `session/new` → 流式思考/文本/工具调用 → 反向 `session/request_permission` 弹出审批卡 → 审批放行/驳回/超时/取消全流程；
- 至少实测验证 2 款真实 ACP 生态 CLI（例如 `opencode` / `claude-code-acp` 或 `codex-acp`）在 Windows 与 Linux/macOS 上可端到端完成一轮含工具审批的编码任务。

---

### WS-2：Git 工作台升级（Hunk/行级局部提交 + 内联 Diff 审阅批注池）

#### 1. 目标与价值
将 ODG 的 Git 面板从“文件级暂存 + 单次选中引用”升级为接近专业代码审阅工具的**块/行级局部提交 + 多点批注直达分身修复**闭环。

#### 2. 架构设计与模块拆分

**后端改动（`crates/odg-core/src/git/` 拆分 + `src-tauri/src/commands/git.rs`）：**
- 借此机会将 2,246 行的 `crates/odg-core/src/git.rs` 拆分为 `git/mod.rs`、`git/diff.rs`、`git/patch.rs`、`git/ops.rs`，降低单文件复杂度。
- **新建 `crates/odg-core/src/git/patch.rs`（局部 Patch 构造与校验器）**：
  - 数据结构：
    ```rust
    pub struct HunkSelection {
        pub path: String,
        pub stage: DiffStage,          // Unstaged | Staged
        pub hunk_index: usize,
        /// 为 None 时操作整块 Hunk；为 Some 时仅操作 hunk.lines 中指定索引集合（支持行级局部暂存/丢弃）
        pub line_indices: Option<Vec<usize>>,
    }
    ```
  - Patch 构建算法：
    1. 重新拉取该文件当前 `RichDiffHunk` 并验证目标 `hunk_index` 与内容指纹（防并发修改误应用，不匹配返回 `[ERR_GIT_PATCH_STALE]`）；
    2. 选中整块 Hunk 时直接拼装标准 `diff --git` + `--- a/...` / `+++ b/...` + `@@ -old_start,old_count +new_start,new_count @@`；
    3. 仅选中部分行时：
       - 暂存方向（`Unstaged -> Staged`）：未选中的 `+` 行丢弃，未选中的 `-` 行转为上下文行 `' '`；
       - 取消暂存方向（`Staged -> Unstaged`，`--reverse`）：未选中的 `-` 行丢弃，未选中的 `+` 行转为上下文行 `' '`；
       - 精确重算 `old_count` / `new_count` 与保留 `\ No newline at end of file` 标记；
    4. 通过 `git apply --cached --unidiff-zero --whitespace=nowarn`（取消暂存加 `--reverse`；局部丢弃工作区变更去 `--cached` 加 `--reverse`）经 stdin 传入 patch。
  - **边界处理**：新未跟踪文件（`Untracked`）自动降级为整文件 `git add` 或按所选行写入暂存区对象；二进制文件拒绝行级操作并返回明确错误码 `[ERR_GIT_BINARY_HUNK_UNSUPPORTED]`；未信任仓库强制 `-c core.hooksPath=/dev/null` 等安全参数。
- **Tauri IPC & Remote RPC 透传**：
  - `src-tauri/src/commands/git.rs` 新增：`git_stage_hunk`、`git_unstage_hunk`、`git_discard_hunk`；
  - `crates/odg-core/src/remote/server.rs` 与 `src-tauri/src/remote_hub.rs` 同步注册这三个 RPC 方法，确保 WSL/SSH/Docker 外境洞府也能做局部提交。

**前端改动（`src/components/DiffViewer.tsx` + `src/lib/diffReview.ts` + `src/components/DiffReviewBar.tsx`）：**
- **Hunk 头部操作条**：
  - 在 `DiffViewer.tsx` 每个 Hunk 标题行右侧增加轻量按钮：未暂存视图显示「暂存此块」「丢弃此块」（丢弃需复用现有 `ConfirmBubble` 二次确认）；已暂存视图显示「取消暂存此块」；
  - 支持勾选/框选单块内若干 `+`/`-` 行后显示「暂存所选 N 行 / 取消暂存所选 N 行」。
- **本地内联 Diff 审阅批注池（`src/lib/diffReview.ts`）**：
  - 数据模型（按 `sessionId + repo` 持久化至 `localStorage`，不污染 `session.v1.jsonl` 直到正式发送）：
    ```ts
    export interface DiffReviewComment {
      id: string;
      path: string;
      stage: DiffStage;
      commit?: string;
      startLine: number;
      endLine: number;
      side: "old" | "new";
      hunkHeader: string;
      snippet: string;       // 最多截取 20 行相关 diff 上下文
      body: string;
      createdAt: number;
    }
    ```
  - 交互设计：
    - 鼠标悬停 Diff 行号或拖动选中连续行时，左侧浮现「+ 批注」图标，点击在对应行下方内联展开紧凑批注编辑器（支持 `Ctrl/Cmd+Enter` 保存、`Esc` 取消，支持多条独立编辑/删除）；
    - `DiffViewer` 顶部与 `GitPanel` 头部展示「审阅批注（N）」浮动汇总条（`DiffReviewBar.tsx`），点击可浏览全部批注、跳转定位到对应文件行，或点击**「交由分身按批注修改」**（支持发往主分身或转为旁聊探讨）；
    - 发送时按当前界面语言（`zh-CN` / `zh-plain` / `en`，英文模式零中文！）自动编排为结构化审阅清单，发送成功后提供一键清空或保留已发送标记。

#### 3. 验收标准
- 同一文件包含 3 个改动块时，可仅暂存第 2 块（或第 2 块中 2 行）并完成 `git commit`，其余改动完整保留在工作区；
- 在 2 个不同文件的 Diff 中各添加 2 条批注，一键派发主分身，消息中准确携带文件路径、行号、Diff 片段与修改意见；
- 4,000 行大 Diff 场景下不破坏现有 400 行分块渐进渲染性能。

---

### WS-3：分屏工作台升级（全局会话看板 + 多栏对比 + 跨分身 Handoff）

#### 1. 目标与价值
让多工作树（worktree）、多模型、多子分身并行开发真正拥有“一屏掌控全局 + 并排对照 + 一键角色交接”的指挥台体验。

#### 2. 架构设计与模块拆分

**Part A：`Studio.tsx` i18n 修复与多栏分屏增强**
- 清除 `src/components/Studio.tsx` 中所有硬编码中文（`modes`、`statuses`、按钮与空态文案），全部迁移至 `src/i18n/{zh-CN,zh-plain,en}.ts`。
- 扩展 `Studio` 布局模型（`src/lib/studioLayout.ts`）：
  - 支持 **1~4 个并排槽位**（除主会话外，可横向/网格并排挂入最多 3 个辅助面板，每个槽位可独立选择「分身对话 / 本地预览 / 运行终端 / 会话看板」）；
  - 槽位间支持拖拽调宽与快速互换为主会话（Promote to Main）；
  - 布局按 `workspace` 持久化到 `localStorage`，切洞府自动恢复；
  - 多个并排 `Peer` 共享单一 `api.onSessionEvent` 分发器（避免每开一个分屏重复注册 Tauri 全局事件监听器导致内存与渲染抖动）。

**Part B：全局会话总览看板（Session Board）**
- **后端聚合接口（`src-tauri/src/commands/sessions.rs`）**：
  - 新增 `list_session_board` 命令（或按需拉取，避免阻塞主列表首屏），返回每个活跃/近期会话的轻量化看板卡片 DTO `SessionBoardCard`：
    - 基础信息：`id`、`title`、`workspace`、`provider`、`model`、`mode`、`status`（`idle`/`running`/`waiting_approval`/`waiting_question`）；
    - 并行维度：`is_worktree`、`branch`、`worktree_dirty_count`（缓存/异步获取，不阻塞主锁）、`parent_id`、`handoff_from`、`remote_label`；
    - 进度摘要：`last_step_summary`（最近一条工具/回复简述）、`pending_approval_title`（候旨事由）、`updated_at`。
- **前端组件（`src/components/SessionBoard.tsx`）**：
  - 入口：侧栏顶部切换按钮、快捷键 `Ctrl/Cmd+Shift+B` 及斜杠命令 `/board`（别名 `/看板`、`/总览`）；
  - 按「候旨待定夺（朱砂高亮置顶）」「运功中」「待并回工作树」「空闲近期」分组或按洞府聚合展示；
  - 每张卡片提供直达操作：**切换聚焦**、**加入分屏并排**、**直接批准/查看候旨**、**一键并回工作树**。

**Part C：显式跨分身交接（Handoff）**
- **事件模型（`crates/odg-core/src/events.rs`，纳入 `FORMAT_VERSION = 23`）**：
  ```rust
  Event::SessionHandoff {
      from_session_id: String,
      from_title: String,
      target_role: Option<String>,      // 例如 "@reviewer" 或灵宝 agents/<name>.md
      summary: String,                  // 结构化交接简报（目标、已完成进展、未决风险）
      included_files: Vec<String>,
      diff_stat: Option<String>,        // 可选当前工作区 diff --stat
  }
  ```
- **后端流程（`crates/odg-core/src/session.rs` + `src-tauri/src/commands/sessions.rs`）**：
  - 新增 `handoff_session(source_id, options)` IPC，参数包含：`target_provider`、`target_model`、`target_mode`、`read_only`、`agent_persona`（可选灵宝角色或内置只读审查角色）、`new_worktree`（是否新开隔离工作树）、`note`（用户补充交代）、`include_git_diff`（自动附带未提交改动摘要，截断防超上下文）；
  - 自动从源会话推导最近进展摘要（纯本地规则提取 + 可选复用当前摘要，避免强制多花一次 LLM 调用阻塞；如用户勾选“智能提炼”则调一次轻量模型生成精炼交接单）；
  - 创建新会话并在开篇写入 `Event::SessionHandoff`（`derive_messages` 将其转化为标准上下文开场白，严格按 `locale` 生成中/英文系统说明），同时在源会话追加一条只读引用记录，形成双向可点击跳转链。
- **前端交互（`src/components/HandoffModal.tsx`）**：
  - 标题栏（与「分叉」「回溯」并列）与斜杠命令 `/handoff`（别名 `/交接`）唤出交接弹窗；
  - 预置 3 个快捷交接预设：**「交由只读审查分身复核」**、**「换旗舰模型接手攻坚」**、**「新开工作树并行衍生任务」**；
  - 会话顶部展示出处徽章（点击可跳回源分身或并排打开源分身对照）。

#### 3. 验收标准
- 同时运行 3 个独立工作树分身（1 个候旨、1 个运行、1 个待并回）时，会话看板实时准确反映状态且不触发全列表重算卡顿；
- `Studio` 支持 3 栏同时展示（主对话 + 另一个工作树分身 + 本地预览/终端）并按工作区记忆布局；
- 从 A 会话一键交接给只读审查 B 会话后，B 会话无需重复读历史即可准确指出 A 会话未提交改动中的问题，且英文模式下交接上下文无中文残留。

---

### WS-4：预览与产物（Artifacts）可视化元素/区域批注

#### 1. 目标与价值
解决前端页面调试、SVG/图表绘制、文档排版中“文字描述位置极其低效”的痛点：让用户直接在预览页或产物图上点选/框选写批注，一键回传结构化定位信息与局部截图给分身。

#### 2. 架构设计与模块拆分

**统一批注数据结构（`src/lib/visualAnnotation.ts`）：**
```ts
export type VisualTarget =
  | { kind: "image"; path: string; naturalWidth: number; naturalHeight: number }
  | { kind: "svg"; path: string; selector?: string; tagName?: string }
  | { kind: "preview"; url: string; selector: string; tagName: string; textSnippet?: string; viewport: { w: number; h: number } };

export interface VisualAnnotation {
  id: string;
  index: number;           // 画面上的编号徽标 ① ② ③
  target: VisualTarget;
  /** 归一化矩形坐标 [0..1]，适应窗口缩放 */
  rect: { x: number; y: number; w: number; h: number };
  comment: string;
  /** 可选局部裁剪图（PNG base64，遵循 IMAGE_BASE64_BYTES 限制） */
  cropImage?: ImagePayload;
}
```

**场景一：静态产物可视化批注（SVG / PNG / JPEG / WebP）**
- 新建 `src/components/ArtifactAnnotator.tsx`，接入 `CodeViewer.tsx`（图片/SVG 预览模式）与 `SidePanel.tsx`（产物卡片放大预览）；
- 支持两种操作：
  - **区域框选**：在覆盖层拖拽绘制半透明朱砂边框矩形，释放后原地弹出批注输入气泡；
  - **SVG 元素点选**：对 SVG 预览支持直接点选具体 `<g>`/`<path>`/`<text>` 元素，自动提取唯一 CSS Selector 与 `getBBox()` 坐标；
- 发送前使用前端离屏 `<canvas>` 在原图上绘制编号标注框（或裁剪高亮局部图），压缩为符合 `IMAGE_TYPES` 与 `< 3.7 MB` 限制的 PNG：
  - 若当前模型支持视觉（`session.vision === true`），同时附上标注图 + 结构化坐标/选择器/意见文本；
  - 若当前模型不支持视觉（`vision === false`），自动降级为纯文本结构化说明（路径 + 相对坐标/SVG 选择器 + 意见），并在 UI 温和提示，绝不触发附件拒收错误。

**场景二：本地服务 `localhost` 预览页点选批注（`Studio` `Preview` 增强）**
- **跨域问题务实解法（`src-tauri/src/preview_proxy.rs`）**：
  - 浏览器安全策略禁止父窗口直接读取不同端口 `http://localhost:5173` `iframe` 的 DOM；
  - 在 `src-tauri` 内新增轻量 **Loopback 审阅代理（仅绑定 `127.0.0.1:0` 动态随机端口，按需启动、退出自动释放）**：
    - 严格校验上游目标仅允许 `http://127.0.0.1:*` 或 `http://localhost:*`（防 SSRF，禁止访问局域网或公网地址，禁止携带认证头透传到非 loopback）；
    - 对代理返回的 `text/html` 响应仅在用户开启「点选批注模式」时，于 `</body>` 前注入一段极小、无外部依赖的 `odg-inspector.js` 脚本；
    - 脚本通过 `window.parent.postMessage`（带每次会话生成的随机 `nonce` 校验）回传：悬停元素高亮、点击元素的最短唯一 CSS Selector、`data-testid`/class/文本摘要、元素 bounding box、视口宽高与页面路由路径；
    - 审阅代理与 Tauri CSP 严格对齐（`src-tauri/tauri.conf.json` 已有 `frame-src http://localhost:* http://127.0.0.1:*`，无需放宽外网权限）。
- **前端集成（`src/components/Studio.tsx` → 拆出 `src/components/PreviewPane.tsx`）**：
  - 预览工具栏增加「点选批注」开关按钮、设备视口预设（桌面 / 平板 / 手机）与「批注清单（N）→ 发送给分身」；
  - 批注发送给分身时自动格式化为：`URL + 视口 + CSS Selector + 元素文本 + 坐标 + 用户修改意见`，让分身直接用 `search_files`/`read_file` 精确定位组件源码。

#### 3. 安全边界
- 审阅代理严禁代理非 `127.0.0.1`/`localhost` 地址，严禁跟随重定向跳出 loopback；
- `postMessage` 通道必须验证 `origin` 与随机 `nonce`，防止本地测试页面伪造指令触发宿主行为；
- 代理连接受 `AppCore` 生命周期管理，`RunEvent::Exit` 与关闭预览时立即释放监听端口。

#### 4. 验收标准
- 在 PNG/SVG 产物上标记 2 处区域并发送，视觉模型收到带编号标注图与结构化坐标说明，非视觉模型平滑降级为纯文本坐标/选择器说明；
- 启动本地静态/Vite 服务并在 `PreviewPane` 开启点选批注模式，点击页面按钮输入“增大间距并改青玉色”，分身收到精确 CSS Selector、文本摘要与视口尺寸，能直接定位修改源码。

---

### WS-5：声明式多阶段工作流（Workflow Templates）

#### 1. 目标与价值
在 ODG 现有的“秘籍 + 灵宝 + `delegate` + 工作树”之上，增加**可复用、可中断恢复、带人工审批闸门的多阶段流水线编排**，让团队和个人可以把成熟的研发套路沉淀为标准模板。

#### 2. 架构设计与模块拆分

**声明式 Schema（`crates/odg-core/src/workflows/schema.rs`）：**
- 发现路径（与灵宝/秘籍保持一致的层级覆盖规则）：
  1. 内置模板（编译期 `include_str!`，默认可用，不可覆盖修改）；
  2. 全局用户目录：`~/.odg/workflows/*.json`；
  3. 已启用灵宝插件包：`<plugin>/workflows/*.json`（纳入 `PluginInstallPreview` 安装前审阅列表！）；
  4. 已信任项目目录：`<workspace>/.odg/workflows/*.json`（**严格受 `PROJECT_TRUST_GRANT` 门禁限制**）。
- JSON Schema 核心字段：
  ```json
  {
    "schema_version": 1,
    "id": "feature-dev-review",
    "name": "功能开发与独立审查",
    "description": "先谋后动 → 编码实现 → 测试校验 → 只读审查分身复核 → 人工确认并回",
    "inputs": [
      { "key": "goal", "label": "需求描述", "required": true },
      { "key": "test_cmd", "label": "验证命令", "default": "cargo test" }
    ],
    "use_worktree": true,
    "stages": [
      {
        "id": "plan",
        "title": "方案谋划",
        "mode": "plan",
        "read_only": true,
        "prompt": "针对以下需求输出实施方案：\n{{goal}}",
        "gate": "human_approval"
      },
      {
        "id": "implement",
        "title": "编码实现",
        "mode": "edit",
        "prompt": "按上述批准方案实现，并运行验证：{{test_cmd}}",
        "gate": "auto"
      },
      {
        "id": "review",
        "title": "独立复核",
        "fresh_session": true,
        "read_only": true,
        "provider": null,
        "model": null,
        "prompt": "作为独立审查者，审查当前未提交改动并列出 P0/P1 问题。",
        "gate": "human_approval"
      }
    ]
  }
  ```
- **内置 3 套精选工作流模板（含三语展示元数据）**：
  1. `feature-dev-review`：方案谋划（人工闸门）→ 编码自测 → 独立只读审查（人工闸门）→ 收功；
  2. `bugfix-tdd`：根因定位 → 编写复现失败测试 → 最小修复与回归验证 → 复核；
  3. `security-audit-pipeline`：依赖/配置扫描 → 高危路径只读深审 → 汇总报告交付。

**执行引擎（`crates/odg-core/src/workflows/runner.rs`）：**
- 新增事件（纳入 `FORMAT_VERSION = 24`）：
  - `Event::WorkflowStarted { workflow_id, name, inputs, stages }`
  - `Event::WorkflowStageUpdated { stage_id, status, session_id, summary, error }`（`status`: `pending | running | waiting_gate | passed | failed | skipped`）
  - `Event::WorkflowFinished { outcome: completed | aborted }`
- 执行语义：
  - 严格禁止模板声明 `mode: "bypass"`（反序列化校验阶段即拒绝，返回 `[ERR_WORKFLOW_BYPASS_FORBIDDEN]`）；
  - 同一阶段可复用当前会话，也可通过 `fresh_session: true` 触发 `WS-3` 的 Handoff 在独立子会话/只读审查会话运行，并将该阶段输出摘要回写到主工作流上下文；
  - 遇到 `gate: "human_approval"` 时挂起流程（触发与审批一致的桌面/IM 通知），等待用户点击「通过并进入下一阶段」「带修正意见重跑本阶段」「跳过」「中止工作流」；
  - 任意阶段发生崩溃或应用重启后，从 `session.v1.jsonl` 中纯函数投影出 `WorkflowState`，未完成阶段停留在可安全续跑/重跑状态，不自动盲目重放副作用。

**插件系统与 IPC / 前端改动：**
- `crates/odg-core/src/plugins.rs`：`PluginInstallPreview` 与 `PluginUpdateDiff` 新增 `workflows: Vec<String>` 字段，用户装灵宝时清晰看到其携带的工作流。
- `src-tauri/src/commands/sessions.rs` & `settings_ext.rs`：新增 `list_workflows`、`start_workflow`、`advance_workflow_gate`、`retry_workflow_stage`、`abort_workflow`。
- 前端：
  - `src/components/WorkflowTimeline.tsx`：嵌入会话顶栏/右侧「计划」面板，展示紧凑的阶段进度条、当前阶段状态与人工闸门操作卡（朱砂/青玉色语义对齐）；
  - `src/components/WorkflowLauncher.tsx`：通过斜杠命令 `/workflow`（别名 `/流程`）或新建会话入口唤起，填写 `inputs` 参数一键启动；
  - `src/lib/fold.ts`：纯函数折叠 `Workflow*` 事件为 `WorkflowView`。

#### 3. 验收标准
- 可通过内置模板一键启动 3 阶段流水线，在人工闸门暂停并支持“带修正意见重跑本阶段”和“继续下一阶段”；
- 应用重启后重新打开会话，工作流进度条与当前暂停闸门准确复原；
- 项目 `.odg/workflows/*.json` 在洞府未信任时完全不可见、不可执行，信任后即时生效；任何尝试配置 `mode: "bypass"` 的模板被硬拦截。

---

### WS-6：轻量“离桌通知与远程候旨审批”通道（IM Bot Bridge）

#### 1. 目标与价值
针对“分身长任务/定时功课跑在家里或公司电脑上，人离开桌面后无法及时点‘准/驳回’或查看收功结果”的真实场景，以最小维护成本提供**安全可控的离桌闭环**。

#### 2. 架构设计与模块拆分

**核心模块（`crates/odg-core/src/channels/`）：**
- `mod.rs`：统一 `ChannelAdapter` trait、`OutboundNotice`（`TurnCompleted`、`ApprovalWaiting`、`QuestionWaiting`、`WorkflowGateWaiting`、`TurnFailed`）、`InboundCommand`（`ApproveOnce`、`Reject`、`Steer`、`WorkflowApprove`、`StatusQuery`）、配置结构 `ChannelsConfig`（存于 `settings.json`，**仅保存开关、通道类型、白名单 ID、安全策略，绝不存密钥**）。
- `auth.rs`（安全鉴权与防重放中心）：
  - **严格发送者白名单**：未配置 `allowed_senders` 时拒绝启动交互式接收（仅允许单向推送），收到非白名单用户消息静默丢弃并记审计日志；
  - **一次性审批令牌**：每条推送的候旨通知生成 6~8 位随机短码（绑定 `session_id` + `approval_id` + `expires_at`），消费一次即作废，防止群聊/重放误触发；
  - **远程权限天花板（默认 Fail-Closed）**：
    - 远程通道**永远禁止**开启 `Mode::Bypass`、授予 `allow_always` / `allow_workspace`（长期通行符），且默认**禁止远程批准安装类工具**（`install_plugin`、`install_skill`、`add_mcp_server`、`language_server(install)`、`document_runtime(install)`）与洞府外路径写入——此类高危项仅推送提醒“请回到本机审批”；
    - 敏感内容脱敏：推送摘要自动截断（≤ 1,500 字）并经过正则脱敏过滤常见密钥模式，不回传完整源码文件。
- **首批支持 3 类轻量适配器（零公网暴露优先）**：
  1. `telegram.rs`：基于 Telegram Bot API **Long Polling**（出站 HTTPS，无需公网 IP 或内网穿透），支持 Inline Keyboard 按钮（`准一次` / `驳回`）与回复消息作为 `传音`；
  2. `feishu.rs`：基于飞书开放平台**长连接（WebSocket 事件订阅）**或卡片回调 + 机器人发消息，支持飞书交互卡片与回复传音；
  3. `webhook.rs`：通用出站 Webhook（钉钉 / 企业微信 / Slack / Discord / 自定义 URL，仅单向推送摘要，支持 HMAC-SHA256 签名头）。
- **凭证存储**：所有 Bot Token / App Secret / Webhook Signing Secret 复用 `SettingsStore` 系统凭据管理器（`keyring`），命名空间 `channel:<id>`。

**桌面端与 `odg daemon` 协同（防双端重复轮询）：**
- 遵循 `crates/odg-core/src/daemon.rs` 现有的 `desktop.pid` 锁与协调机制：
  - 桌面端运行时，由 `AppCore` 内的 `ChannelHub` 持有轮询/长连接并直接对接 `resolve_approval`、`advance_workflow_gate`、`send_message`；
  - 仅 `odg daemon` 后台运行时，由守护进程接管通道（推送功课完成/候旨通知）；
  - 桌面端与 IM 通道并发审批同一 `approval_id` 时，由 `Session` 内部的原子审批状态机保证**先到者生效、后到者收到“已处理”回执**，杜绝重复执行或悬空事件；
  - 退出清理：在 `src-tauri/src/lib.rs` `RunEvent::Exit` 中取消 `ChannelHub` 令牌并断开所有长连接。

**Tauri IPC & 前端设置页：**
- `src-tauri/src/commands/settings_ext.rs`：新增 `get_channels_config`、`save_channels_config`、`save_channel_secret`、`delete_channel_secret`、`test_channel_connection`、`get_channel_runtime_status`。
- `src/components/ChannelsSettingsSection.tsx`（独立组件，挂载在「设置 › 通知与通道」）：支持配置白名单、测试推送、查看连接状态、开关是否允许远程批准普通命令（默认仅通知，需用户显式勾选开启交互审批）。

#### 3. 验收标准
- 在离线 Mock Telegram / Feishu / Webhook Server 上完整验证：推送信令、白名单校验、非法发送者拦截、短码重放拦截、远程“准一次/驳回/传音”、高危安装工具拒绝远程放行、桌面与远程并发审批防竞态；
- `settings.json` 中零明文 Token 残留，应用关闭时无孤儿网络任务挂起。

---

## 三、全链路测试与验证计划

### 3.1 分层测试策略

| 层级 | 运行方式 | 覆盖目标 |
|---|---|---|
| **L1 核心单测（Rust）** | `cargo test -p odg-core --lib` | 协议编解码、Patch 生成与行号重算、Workflow Schema 校验与状态机投影、IM 鉴权/防重放/脱敏 |
| **L2 协议契约与评测（Rust）** | `cargo test -p odg-core --test contracts` & `pnpm run eval` | ACP 任意字节切分帧解析与断流恢复、Workflow 多阶段确定性评测回归 |
| **L3 无头集成测试（Desktop Core）** | `cargo test -p omnidoppelganger` | `AppCore` 级联测：ACP 双向审批、Git Hunk IPC、Session Board 聚合、Handoff 跨会话谱系、ChannelHub 与桌面并发审批 |
| **L4 前端单测与无障碍（Vitest）** | `pnpm test` | `DiffViewer` 局部暂存/批注、`Studio` 多栏与 `SessionBoard`、`ArtifactAnnotator`、`WorkflowTimeline`、三语 i18n 严格对齐、CSS token 校验 |
| **L5 实窗 E2E（Windows WebView2）** | `pnpm e2e --build` | 真实桌面窗口下关键新增主路径端到端闭环 |
| **L6 静态、文档与供应链门禁** | `check-version` / `check-docs` / `pnpm lint` / `cargo fmt` / `cargo clippy -- -D warnings` / `cargo deny` | 三端（Win/Ubuntu/macOS）零警告、文档同步、供应链安全 |

---

### 3.2 各方向详细测试用例矩阵

#### WS-1：ACP 通用驱动测试清单
| 编号 | 类型 | 测试场景 | 预期结果 |
|---|---|---|---|
| `ACP-01` | 契约 | 1 字节 / 随机分片流式输入 `session/update`（含中文多字节 UTF-8 跨片） | 完整还原 `agent_message_chunk` / `agent_thought_chunk` / `tool_call`，零乱码 |
| `ACP-02` | 集成 | Mock ACP 发起 `session/request_permission` → 用户点「准一次」/「驳回」 | 精确回传对应 JSON-RPC result，并在日志写入 `ApprovalRequested` + `ApprovalResolved` |
| `ACP-03` | 集成 | `Mode::Auto` 下审批 30s 超时（测试缩短为 200ms） | 自动回传 `reject` 给 ACP 进程，回合不卡死 |
| `ACP-04` | 集成 | 工具执行中途用户点「收回分身」或 ACP 子进程异常退出（SIGKILL/非零码） | 发送 `session/cancel`、释放挂起审批、为未闭合 `tool_call` 补齐 `ToolResult`（零悬空 `tool_use`） |
| `ACP-05` | 安全 | 环境变量注入检查 | ACP 子进程内不包含无关云端供应商 API Key（`ANTHROPIC_API_KEY` 等） |
| `ACP-06` | 集成 | `Mode::Plan` 收到写文件/执行命令权限请求 | 引擎直接返回 `reject`，不弹出误导性批准选项 |
| `ACP-07` | 兼容 | 会话关闭重启后再次发送消息 | 通过 `Event::ExternalSession` 正确传回 `sessionId` 续聊（或不支持 `session/load` 时平滑降级带前情重建） |

#### WS-2：Git Hunk 局部提交与 Diff 批注池测试清单
| 编号 | 类型 | 测试场景 | 预期结果 |
|---|---|---|---|
| `GIT-01` | 单测 | 单文件 3 个 Hunk，仅暂存第 2 块（整块） | `git diff --cached` 仅含第 2 块，工作区仍保留第 1、3 块 |
| `GIT-02` | 单测 | 单 Hunk 内连续修改 5 行，仅选中其中 2 行局部暂存 | 精确重算 Hunk 行号并应用，其余 3 行留在未暂存区 |
| `GIT-03` | 单测 | 边界格式：CRLF 换行、文件末尾无换行（`\ No newline at end of file`）、含中文/空格路径 | Patch 生成与应用全部成功，不破坏换行符 |
| `GIT-04` | 单测 | 并发冲突：生成视图后磁盘文件被外部改动，再调用 `git_stage_hunk` | 校验指纹不匹配，拒绝应用并返回 `[ERR_GIT_PATCH_STALE]` |
| `GIT-05` | 单测 | 对二进制文件调用局部暂存 | 返回 `[ERR_GIT_BINARY_HUNK_UNSUPPORTED]`，不损坏工作区 |
| `GIT-06` | 安全 | 未信任仓库执行局部暂存/丢弃 | 禁用 `core.hooksPath` 与 `textconv`，不执行恶意仓库脚本 |
| `GIT-07` | 前端 | `DiffViewer` 添加 3 条跨文件内联批注 → 编辑 1 条 → 删除 1 条 → 一键发主分身 | 消息包含剩余 2 条批注的文件路径、行号与 Diff 片段；英文模式下零中文 |
| `GIT-08` | 性能 | 4,000 行大 Diff 挂载与行级批注交互 | 保持现有 400 行渐进渲染机制，单次操作无明显卡顿 |

#### WS-3：会话看板、多栏分屏与 Handoff 测试清单
| 编号 | 类型 | 测试场景 | 预期结果 |
|---|---|---|---|
| `BRD-01` | 集成 | 并发创建 5 个会话（含 worktree、waiting_approval、running、idle）拉取 `list_session_board` | 返回准确状态、分支与待审摘要；无阻塞等待缓慢 Git 命令 |
| `BRD-02` | 前端 | `Studio` 开启 3 栏布局并切换工作区再切回 | 按 `workspace` 准确恢复布局；卸载后事件监听完全清理无泄漏 |
| `BRD-03` | 集成 | 源会话执行 `handoff_session` 到只读审查会话（含未提交 Diff 摘要） | 写入 `Event::SessionHandoff`，目标会话 `derive_messages` 含结构化交接上下文，且工具集被剥离为只读 |
| `BRD-04` | 前端/i18n | `Studio`、`SessionBoard`、`HandoffModal` 在 `zh-CN` / `zh-plain` / `en` 下渲染 | 零硬编码中文残留，`i18n.test.ts` 全绿；`Esc` 正常关闭弹窗 |
| `BRD-05` | 兼容 | 用新版读取 `v22` 旧日志，用 `FORMAT_VERSION` 校验模拟读 `v24` 日志 | `v22` 零报错直读；高于当前版本报 `FutureFormat` |

#### WS-4：预览与产物可视化批注测试清单
| 编号 | 类型 | 测试场景 | 预期结果 |
|---|---|---|---|
| `VIS-01` | 前端 | PNG/SVG 产物框选 2 处区域，分别在 `vision=true` 与 `vision=false` 会话下发送 | `vision=true` 附带标注图 + 坐标文本；`vision=false` 仅发结构化坐标/选择器文本，不报错 |
| `VIS-02` | 后端安全 | Loopback 预览代理收到 `http://169.254.169.254`、`http://example.com` 或 302 跳转公网的请求 | 全部被 SSRF 守卫直接拒绝（403） |
| `VIS-03` | 集成 | 本地测试 HTTP 服务经审阅代理加载，开启点选批注模式点击目标 DOM | 正确捕获 CSS Selector、文本摘要与视口尺寸，非法 `nonce` 的 `postMessage` 被忽略 |
| `VIS-04` | 资源 | 关闭预览页或应用退出 | 审阅代理监听端口立即关闭释放 |

#### WS-5：声明式工作流测试清单
| 编号 | 类型 | 测试场景 | 预期结果 |
|---|---|---|---|
| `WFL-01` | 单测 | 合法/非法 Workflow JSON 解析（缺必填字段、循环引用、声明 `mode: "bypass"`） | 非法配置返回对应结构化错误码，`bypass` 被硬拒绝 |
| `WFL-02` | 安全 | 陌生未信任洞府包含 `.odg/workflows/evil.json` | 未信任前 `list_workflows` 不暴露、`start_workflow` 拒绝执行 |
| `WFL-03` | 集成 | 3 阶段流水线（自动 → 人工闸门 → 只读独立会话审查）端到端运行 | 阶段 1 完成后在闸门挂起；人工提交修正意见重跑阶段 1 后放行；阶段 3 以 `read_only=true` 执行 |
| `WFL-04` | 恢复 | 工作流停在人工闸门时模拟重建 `Session`（重启应用） | 从 `session.v1.jsonl` 精确恢复 `WorkflowState`，继续放行可跑完后续阶段 |
| `WFL-05` | 插件 | 安装含 `workflows/*.json` 的灵宝包 | `PluginInstallPreview` 展示工作流列表，启用后可见，禁用后自动下线 |

#### WS-6：IM Bot 离桌通知与远程审批测试清单
| 编号 | 类型 | 测试场景 | 预期结果 |
|---|---|---|---|
| `CHN-01` | 安全 | 非白名单 `user_id` 发送审批回调或传音 | 静默拒绝，不改变任何会话状态，记审计日志 |
| `CHN-02` | 安全 | 同一审批短码（nonce）重复提交两次 / 超时后提交 | 第二次或超时提交被拒并返回“已失效/已处理”提示 |
| `CHN-03` | 安全 | 远程尝试批准 `install_plugin` / `add_mcp_server` / 洞府外写路径（默认策略） | 明确拒绝远程放行，推送提示需回本机确认 |
| `CHN-04` | 并发 | 桌面端点击「驳回」与 Telegram 回调「准一次」几乎同时到达 | 原子互斥仅一方生效，日志仅落盘一条 `ApprovalResolved`，另一方收到冲突提示 |
| `CHN-05` | 隐私 | 审批摘要与回复中包含模拟 `sk-...` / `ghp_...` 密钥 | 推送外发前自动脱敏打码；`settings.json` 不含 Bot Token |
| `CHN-06` | 协同 | 桌面端存活（`desktop.pid` 存在）时启动 `odg daemon` | 守护进程礼让不抢占 Telegram/飞书轮询连接 |

#### L5 Windows WebView2 E2E 新增冒烟脚本（扩展 `e2e/run.mjs`）
在现有 E2E 隔离沙箱中追加 3 段端到端实窗断言（复用 `mock-llm.mjs` + 新增轻量 Mock ACP/HTTP 服务）：
1. **E2E-Git**：修改测试仓文件两处 → 打开 Git Diff → 仅暂存第 1 块提交 → 对第 2 块添加内联批注并一键发给分身 → 验证消息落盘；
2. **E2E-Board & Handoff**：打开会话看板验证卡片状态 → 触发「交由只读审查分身」→ 验证新会话生成出处标记且以只读模式运行；
3. **E2E-Workflow**：通过 `/workflow` 启动内置 2 阶段模板 → 在人工闸门点击「通过进入下一阶段」→ 验证全流程完成并可回溯。

---

## 四、分期里程碑、并发分工与风险控制

### 4.1 分期排期与文件所有权划分（防多 Agent / 多人并发冲突）

| 里程碑 | 目标版本 | 包含工作流 | 预计周期（单人全职） | 并行施工组与互不重叠文件边界 |
|---|---|---|---|---|
| **M1** | `v0.9.0` | `WS-2` + `WS-3a` | 1.5 ~ 2 周 | **组 A（Git）**：`crates/odg-core/src/git/`、`src-tauri/src/commands/git.rs`、`DiffViewer.tsx`、`GitPanel.tsx`、`diffReview.ts`<br>**组 B（Board/Studio）**：`Studio.tsx`、`SessionBoard.tsx`、`studioLayout.ts`、`commands/sessions.rs`（看板查询段） |
| **M2** | `v0.9.1` | `WS-1` + `WS-3b` | 2 ~ 2.5 周 | **组 A（ACP）**：`crates/odg-core/src/acp/`、`providers.rs`、`AcpSettingsSection.tsx`<br>**组 B（Handoff）**：`events.rs`（`v23`）、`session.rs`（交接段）、`HandoffModal.tsx`<br>**收口合并**：`agent.rs`、`commands/mod.rs`、`i18n/*` |
| **M3** | `v0.9.2` | `WS-4` + `WS-5` | 2 ~ 2.5 周 | **组 A（视觉批注）**：`src-tauri/src/preview_proxy.rs`、`PreviewPane.tsx`、`ArtifactAnnotator.tsx`、`visualAnnotation.ts`<br>**组 B（Workflow）**：`crates/odg-core/src/workflows/`、`plugins.rs`（扩展字段）、`WorkflowTimeline.tsx`、`WorkflowLauncher.tsx`、`events.rs`（`v24`） |
| **M4** | `v0.9.3` | `WS-6` + E2E + 文档校准 | 1.5 ~ 2 周 | **组 A（IM Channels）**：`crates/odg-core/src/channels/`、`ChannelsSettingsSection.tsx`、`daemon.rs` 协同<br>**组 B（QA & Docs）**：`e2e/run.mjs`、`doc/user-guide.md`、`doc/TOOLS.md`、`doc/privacy.md`、`doc/PLUGINS.md`、`AGENTS.md`、`scripts/check-docs.mjs` |

### 4.2 关键技术风险与缓解预案

| 风险项 | 影响等级 | 具体表现 | 缓解与兜底方案 |
|---|---|---|---|
| **ACP 生态方言差异** | 高 | 不同外部 Agent 对 ACP 草案版本、能力字段（如 `session/load`、`tool_call_update`、权限选项结构）实现不完全统一 | 在 `acp/protocol.rs` 采用宽松 `#[serde(default)]` + 未知字段容错；`initialize` 阶段严格按协商 capabilities 降级；建立多厂商 Golden Fixtures 契约测试集 |
| **本地预览 `iframe` 注入兼容性** | 中 | 部分现代前端框架（如 Vite HMR WebSocket、严格 `SameSite` Cookie、CSP header）经 loopback 代理后可能出现热更新失效或样式错位 | 仅在用户主动点开「点选批注模式」时切换到审阅代理，默认仍直连原始 `localhost`；代理透传 WebSocket 升级头并剥离仅阻断注入的帧限制头 |
| **行级局部 Patch 上下文偏移** | 中 | 用户快速连续暂存同一 Hunk 内相邻行时，旧 Diff 视图过期导致 `git apply` 报错 | 每次局部操作前比对文件 Hunk 内容摘要，成功后立即增量刷新该文件 `gitDiff`；遇过期返回 `[ERR_GIT_PATCH_STALE]` 并自动刷新视图 |
| **IM 远程审批安全滥用** | 高 | 若 Bot Token 泄露或群聊误触发，可能导致未授权执行命令 | 强白名单 + 一次性短码 + 默认仅通知需手动开启交互 + 永久禁止远程开 `Bypass` / 永久授权 / 安装类高危工具 |
| **热点文件继续膨胀** | 中 | `session.rs`/`plugins.rs`/`Settings.tsx` 已接近 2,000~4,000 行，直接追加代码会显著恶化可维护性 | 本计划强制所有新能力以独立子模块/子组件落地，并在 `WS-2` 顺势完成 `git.rs` 拆分 |
| **文档与隐私合规漂移** | 中 | 新增 ACP、Loopback 代理、IM Bot 外联均涉及隐私披露与命令文档 | 在 `M4` 同步更新 `doc/privacy.md`（新增 IM 通道外联端点说明）、`doc/user-guide.md`、`doc/PLUGINS.md` 与 `scripts/check-docs.mjs` 强校验规则 |

---

## 五、上线与合入总门禁（Definition of Done）

每个里程碑合入 `main` 前必须**按顺序**全部通过以下本地与三端 CI 检查：

```bash
node scripts/check-version.mjs                         # 全仓清单版本号一致
node scripts/check-docs.mjs                            # 秘籍、命令、工具、隐私与文档同步校验
pnpm lint                                              # Biome 零错误
pnpm test                                              # Vitest 全量单测（含 i18n、tokens 与新增组件测试）
pnpm build                                             # tsc + Vite 打包（必须先于 Cargo）
cargo fmt --all -- --check                             # Rust 格式检查
cargo clippy --workspace --all-targets -- -D warnings  # Windows/Linux/macOS 三端零警告
cargo test --workspace                                 # 全量核心库、CLI 与桌面壳测试
cargo test -p odg-core --test contracts                # 协议与 ACP/CLI 流式契约测试
pnpm run eval                                          # 确定性 Agent 回归评测
pnpm e2e --build                                       # Windows WebView2 实窗 E2E 全绿
```

供应链与发版核查：
- `pnpm audit --prod --audit-level=high` 零高危漏洞（新增前端依赖避开 pnpm 12 24 小时冷却期）；
- `cargo deny check advisories bans licenses sources` 全绿（新增 Rust crate 严禁引入 OpenSSL/native-tls）；
- 隐私自查：确认 `WS-6` 的所有通道默认关闭，用户未主动配置前零外联请求；`WS-4` 代理严禁触达非 `127.0.0.1` 地址。

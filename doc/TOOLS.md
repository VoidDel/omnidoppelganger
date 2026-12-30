# 内置工具对照

分身的内置工具与 Claude Code、Codex 的能力对照及演进记录。基线更新至 `v0.9.0`（初稿写于 v0.4.3）。

"本项目"一列对照代码核实过（`crates/odg-core/src/tools.rs`、`crates/odg-core/src/tools/`、`agent.rs`、`mcp.rs`）。Claude Code 和 Codex 两列凭对它们的了解写成，没有逐一对照最新版本核实，用之前先查一下。

工作量的估法和[路线图](ROADMAP.md)一样：小是几天，中是一两周，大是数周。

## 对照

| 能力 | 本项目 | Claude Code | Codex |
|---|---|---|---|
| 读、搜、找、改、写文件，跑命令 | 有（`read_file`、`search`、`find_files`、`edit_file`、`write_file`、`run_command`） | 有 | 有（编辑用 `apply_patch`） |
| 批量只读探查 | 有：`batch_inspect`，单次调用合并最多 16 条读/搜/列查询并按字符预算返回紧凑摘要 | 无单独合并工具（靠并行工具调用） | 无单独合并工具 |
| 后台命令：读输出、停掉 | 有（`command_output`、`stop_command`） | 有 | 有 |
| 看图片文件 | 有：`read_file` 把图片交给能看图的模型（v0.4.4 起） | Read 能读图片 | `view_image` |
| 删除、移动、重命名文件 | 有：`delete_file`、`move_file`，可撤回（v0.4.4 起） | 走 Bash | `apply_patch` 能增删和移动 |
| 联网搜索 | 有：GLM 密钥走智谱；没有时 Anthropic、OpenAI 用自家的搜索（v0.4.5 起） | 内置 | 内置 |
| 取网页 | 有（`fetch_url`） | 有 | 无单独工具 |
| 计划清单 | 有（`update_todos`） | 有 | 有 |
| 子分身 | 有：`delegate` 一次最多并行派 8 个初始子分身，支持 `read_only: true` 只读探查型子分身、`agent: "<名称>"` 调用灵宝（插件包）内置专属角色子分身、`resume_session` 复用既有空闲子分身续聊、`background: true` 后台异步派发配 `await_subagents` / `stop_subagent`，以及 `self_managing: true`（SMAT 自组织团队模式，配 `team_board` 可修订共享看板与 `team_manage` 平权动态 `recruit/wait/wake/retire/roster`） | 有，分类型，可在后台跑、可续聊 | 新版有 |
| 问用户问题 | 有（`ask_user`，v0.4.3 起） | 有 | 有 |
| 呈上计划后切换禁制 | 有：`present_plan`，计划单独成卡，这一轮随之结束（v0.4.8 起） | 有专门工具 | 无 |
| 代码导航（跳到定义、查引用、看诊断） | 有：`code_nav`，接本机或按需下载的语言服务（v0.4.6 起） | 有 LSP 工具 | 无 |
| 给运行中的命令输入 | 有：`command_input`，写进后台命令的标准输入（v0.4.8 起） | 无 | 有 `write_stdin` |
| MCP 资源 | 有：`list_mcp_resources`、`read_mcp_resource`（v0.4.8 起） | 有 | 有 |
| 编辑 Jupyter 笔记本 | 无 | 有 | 无 |
| 模型自己安排定时任务和唤醒 | 无：功课由用户在界面里创建 | 有 | 无 |

本项目也有几样另外两家默认没有的：单次字符预算受控的批量只读探查（`batch_inspect`）、生成和读取 Office 与 PDF 文档的独立运行时（`document_runtime`）、把产物显式交付给本尊（`deliver_files`）、丹青生图（`generate_image`）、按需安装灵宝插件包、秘籍与法器（`install_plugin`、`install_skill`、`add_mcp_server`）、护法模型审命令。

## 第一优先

| 事项 | 工作量 |
|---|---|
| ~~看图：`read_file` 读 PNG、JPEG、GIF、WebP，把图片交给能看图的模型~~ 已完成。按文件头认图，不看扩展名；已知不能看图的模型会被告知图是什么、该怎么办；超过约 3.7 MB 的图要先缩小。Anthropic 把图放在工具结果里，OpenAI 的两种接口放在工具结果之后的用户消息里。对话里在这一步下面显示这张图 | 中 |
| ~~删除和移动文件：加 `delete_file`、`move_file`，走和 `edit_file` 一样的批准规则、撤回和改动记录~~ 已完成。一次一个文件，不收文件夹和链接；删除或移动前留一份副本，超过 50 MB 的不收。移动不覆盖已有文件，跨磁盘时改为复制后删除。撤回能把删掉的、挪走的放回原处，但移动时新建的空文件夹会留下 | 中 |
| ~~搜索不依赖 GLM 密钥：没存 GLM 密钥时，改用当前服务商自带的搜索（Anthropic、OpenAI 都有）~~ 已完成。`web_search` 仍是应用自己的工具，每次照旧先请示；没有 GLM 密钥时另发一次请求给分身所用的那一家，让它用自家的搜索工具（Anthropic 的 `web_search_20260209`，较旧的模型用 `web_search_20250305`；OpenAI 的 `web_search`）搜完，再把找到的网页和引文整理成和智谱一样的结果列表。DeepSeek、Kimi 和自定义服务没有可用的自带搜索，仍要 GLM 密钥 | 中 |

## 第二优先

| 事项 | 工作量 |
|---|---|
| ~~批量只读探查（`batch_inspect`）：将多步摸底合并为单次受字符预算约束的批处理调用，减少多轮往返与上下文膨胀~~ 已完成。单次 `queries` 数组按序执行 1～16 条只读子查询（支持 `read_file`、`search`、`find_files` 三种 `kind`），单条结果默认保留 4,000 字符（`max_chars` 上限 20,000），整批汇总默认上限 32,000 字符（`max_total_chars` 上限 80,000），超限时自动截断并标注剩余未执行项；界面工具卡片印章为「览」。审批策略逐项检查 `queries` 中所有路径，凡涉及洞府外路径均按 `outside_read` 先行请示 | 小 |
| ~~代码导航：跳到定义、查引用、看编译器诊断。要按语言接 rust-analyzer、tsserver 这类语言服务~~ 已完成。`code_nav` 一个工具七种问法：定义、引用、实现、类型和文档、文件大纲、按名找符号、一个文件的错误和警告。支持 Rust（rust-analyzer）、C/C++（clangd）、TypeScript/JavaScript（typescript-language-server / TypeScript 7 原生 LSP）、Python（pyright / ty）、Go（gopls），按洞府和语言共享常驻实例并在应用关闭时统一回收。除 `PATH` 上的 typescript-language-server 会加载项目内的 TypeScript（启动前需请示，可"此府永准"）外，其余均配置为不执行项目代码 | 大 |
| ~~语言服务按需下载~~ 已完成（Rust、TypeScript/JavaScript、Python）：没装时由应用经本尊同意下载，按内置版本和校验码核对后放进 `~/.odg/lsp`（分身通过 `language_server` 工具查看或下载，设置的「神通」里也能一键下载和移除）：Rust 下载 `rust-analyzer`（约 15 MB）；TypeScript/JavaScript 下载 TypeScript 7 原生包（约 9–10 MB，`tsc --lsp --stdio`，`runExternalCode` 关闭且 `npm_config_offline=true`，无需请示）；Python 下载 Astral `ty`（约 14–18 MB，`ty server`）。三者均为独立原生程序，不依赖本机 Node 或 Python。C/C++（`clangd`）与 Go（`gopls`）仍由用户自行安装 | 中 |
| ~~给后台命令写输入（`command_input`）：交互式脚手架、REPL、要按 y 确认的命令现在只能绕开~~ 已完成。后台命令的标准输入留着不关，`command_input` 往里写一行（默认带回车），也可以结束输入，写完等一会儿把它的回应一并带回来；前台命令仍然没有输入，问话会立刻失败而不是卡住。每次输入都先请示，请示上写着是哪条命令、打进去什么，"之后都准"只管这一个后台命令，不能永准。写进去的是管道不是伪终端（完整交互式终端见右侧「终端」面板） | 中 |
| ~~呈上计划（`present_plan`）：先谋后动用专门工具呈交方案卡片~~ 已完成。先谋后动下分身用它呈上计划（Markdown，可带标题），对话里单独成一张计划卡片，这一轮随之结束，不再多问模型一次；"照计划动手"的按钮以它为准。别的禁制下调用它会被告知直接动手。子分身不提供 | 小 |
| ~~MCP 资源（`list_mcp_resources`、`read_mcp_resource`）~~ 已完成。有法器提供资源时才提供这两个工具。列出（含地址模板、分页）不用请示；读在放手施为与全权托付下自动放行，其余禁制下要先请示（因为地址会发给那个服务），可以对这个法器"之后都准"或"此府永准"。读到的文字照给，图片交给能看图的模型，别的二进制内容只说明是什么 | 小 |
| ~~只读探查型子分身（`delegate` `read_only: true`）~~ 已完成。主分身调用 `delegate` 拆派任务时可为单个子任务指定 `"read_only": true`：该子分身的工具表自动剥离 `edit_file`、`write_file`、`delete_file`、`move_file`、`generate_image`、`install_skill`、`add_mcp_server` 等一切写操作工具，且执行 `run_command` 时强制经 `safety::check_read_only` 校验，即便父分身处于「全权托付」（`Mode::Bypass`）下也严禁修改任何文件，专用于并发代码走读、架构摸底与安全审计 | 小 |

## 第三优先

看需要再做。

| 事项 | 工作量 |
|---|---|
| 编辑 Jupyter 笔记本 | 小 |
| 分身自己建功课、定时回来查看结果 | 中 |
| ~~子分身后台异步运行与单独续聊（`delegate` `background`/`resume_session`、`await_subagents`、`stop_subagent`）~~ 已完成。主分身可在 `delegate` 中为任务指定 `resume_session` 续聊既有空闲直接子分身（保留上下文与独立工作树，只读子分身不可提权），也可设置 `background: true` 立即返回并在后续步骤用 `await_subagents`（支持 `sessions` 与 `timeout_secs`）按需汇合或用 `stop_subagent` 单点停止；回合结束或取消时未汇合的后台子分身会自动回收并落盘 `subagent/finished` 事件 | 中 |
| MCP 工具很多时按需加载工具定义，省上下文 | 中 |

## 协作工具

`delegate` 的每个任务可指定 `name`、`task`、`agent`（插件角色）、`read_only`、`provider`、`model`、`worktree`、`allow_delegate` 和 `resume_session`（复用既有空闲子分身 ID 续聊）；顶层还可指定 `background: true` 后台派发，配合 `await_subagents`（支持 `sessions` 过滤与 `timeout_secs` 超时）汇合结果，或用 `stop_subagent` 单独中止某个运行中的子分身。同批名称唯一，最多八个名额，获授权的第一层成员共同消耗余下名额。受限角色与只读任务不能再委派，只读子分身续聊时亦不可提权。显式指定供应商需要逐次审批，全权托付除外。返回的 `meta.agents` 按输入顺序记录会话、供应商、模型、状态、摘要、改动文件列表、耗时、独立分支或启动错误。示例：

```json
{"tasks":[
  {"name":"api","task":"实现列表接口，用 team_message 给 ui 发送约定","worktree":true,"allow_delegate":true},
  {"name":"ui","task":"用 team_message 查收 api 的约定，再实现列表","worktree":true},
  {"name":"audit","task":"检查现有测试范围","read_only":true,"provider":"openai","model":"gpt-5"}
]}
```

`team_message` 在多成员批次或自组织团队内可用。发送用 `{"to":"ui","message":"GET /items"}`（若对方正处于 `wait` 休眠会立即唤醒），查收用 `{}`，或用 `{"wait":true}` 等待最多五秒（若其余同伴均已结束会立即唤醒返回，不再空等 5 秒）。接收一次取出当前队列中的消息，每条带有系统设置的发件人。每条最多 2000 字符，每个收件箱最多 32 条。禁止发给自己或其他批次，队列满或目标同伴已结束会立即返回错误。收发走普通工具调用与结果日志，消息不能授予新权限。

`team_board`（共享可修订看板）在多成员批次与自组织团队内自动可用，支持 `post`（发布 `claim` / `finding` / `decision` / `result` / `issue`）、`search`（按关键词与类别检索最新有效条目）、`edit`（任意成员可原地更新标题、正文或状态 `open`/`done`）与 `delete`（移除过时或重复条目，即使原作者已退出）。看板更新不改写私有对话历史，保持 KV Cache 复用友好；成员退出时自动关闭本人未完成的 `claim` 而保留 `finding` / `result` / `decision`。

`team_manage`（SMAT 自组织生命周期）在 `delegate` 指定 `self_managing: true` 时提供给全员（`max_agents` 可配置累计成员上限，默认 12、最高 24，含已退役成员）。每个非只读成员都享有平等的组织权：
- `recruit`：按需动态招募平等新队友（可设 `inherit_context: true` 继承招募者进展摘要，或 `false` 干净起步；支持 `worktree`、`read_only`、`agent`），新成员可继续招募并在招募者退役后独立推进；
- `wait` / `wake`：被依赖阻塞时零 LLM 消耗挂起（最多 120 秒，保留私有上下文），被队友 `wake`、收到 `team_message` 或其余同伴全部退役时立即唤醒（含全员互等防死锁）；
- `retire`：完成本职后主动永久退出并附交接摘要，自动释放未关闭的 `claim` 认领；
- `roster`：查看实时全员状态（`active`/`waiting`/`retired`）、剩余招募额度与开放认领数。

根会话 `delegate`（及后台模式下的 `await_subagents`）会自动等待初始成员与全部运行期招募成员收功，汇总全员报告与共享看板终态摘要。详见[多分身协作](user-guide.md#多分身协作)。

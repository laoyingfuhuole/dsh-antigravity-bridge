# dsh-antigravity-bridge

面向 **DeepSeek Harness (DSH) 桌面端**的本机私有工作区桥接插件。

插件运行在 DSH 桌面端内。Antigravity 和 Codex 共用一条带身份校验的本机通道，在当前任务所属的工作区创建或接续原生会话。

## 共用工作区规则

**用户已确认，助手在哪个工作区工作，DSH 就在哪个工作区工作。** 桥接只能使用用户已在 DSH 登记的工作区。助手可以在其中新建会话，不能新建工作区，也不能切到其他工作区派活。

- 在任务目录运行 CLI。插件按实际目录逐级向上查找最近的已登记根目录。比如当前目录为 `VSCode/项目甲/src`，若只登记了 `VSCode`，则在 `VSCode` 内创建会话。派发时写清项目相对路径和文件范围。
- 工作区没有登记、当前目录不可用或同一根目录对应多个工作区时停止。即使只登记了一个无关工作区，也不会借用。禁止为派活临时切换目录。
- `workspace --json` 只读检查当前匹配。传入 `--workspace` 只能核对当前工作区。跨区的创建、续聊、查询、等待、审批答复和会话管理都会失败。续聊及会话操作同时核对会话登记归属与实时执行目录（`workingDirectory`），若会话已切到其他目录或外部 git worktree 则停止。
- DSH 0.4 工作区的附加资源目录与外部 git worktree 暂不作为自动匹配入口（宿主创建会话时会固定落到工作区主目录）；不在已登记目录树内时需回到原工作区或由用户在 DSH 中登记。
- 旧版的 `--create-workspace` 和 `createWorkspaceIfMissing: true` 已禁用。升级后同步更新 CLI 与桌面端插件，`doctor` 的 `workspace-policy` 项可确认插件已加载新规则。

---

## 为什么需要它？

如果你平时用 Antigravity 或 Codex 做总控、架构或综合开发，同时在 **DeepSeek Harness 桌面端**里配置了工作区隔离记忆、浏览器自动化、长上下文压缩、安全拦截锁与各类 Skills：

- **只调裸 API**：只能文本问答，没有文件/终端工具，也用不上你在 DSH 中精心选配或开发的插件。
- **另起独立 headless 进程**：需要重装依赖，无法复用桌面端登录态与插件运行态，新开对话也不会实时出现在桌面端侧栏。
- **使用 `dsh-antigravity-bridge`**：直接桥接正在运行的 DSH 桌面端——**原生会话实时出现在侧栏、100% 复用已装插件与工作区记忆、随时可以点开围观或人工接管**。

---

## 核心特性

- **完整复用桌面端插件生态**：原生继承你在 DSH 桌面端安装的所有后端能力插件（如 `dsh-browser-use-automation`、`dsh-mnemon` 工作区隔离记忆、`billion-context`、`cc-safety-net`、`agentero-dsh`、`@michengai/dsh-skills-manager` 以及 `~/.dsh/skills/`）。
- **桌面端侧栏实时可见、随时接管**：通过 DSH 官方 `workspaceRegistry` 与 `sessionController` 创建并挂载会话，桌面端侧栏立即出现对应对话，支持随时打开查看过程、直接插话或接管。
- **图片附件输入（`--image`）**：直接接入 DSH 原生 `ctx.attachments`，支持传入单张或多张本地图片（PNG / JPEG / WebP / GIF），自动识别魔数 MIME 类型，视觉模态由 DSH 宿主 `SessionController.prompt` 校验。桥接单图上限 20 MiB，HTTP JSON 请求体上限 25 MiB（通过本地路径传参时不将图片字节计入请求体；直接内联 Base64 时需预留约 33% 编码开销）。
- **实时流式进度（`--stream` / NDJSON）**：执行长任务时实时输出每一步工具调用（名称与参数预览）、工具结果、审批事件与阶段回复，不再黑盒干等，发现跑偏可随时 `send --steer` 纠偏。
- **会话归档、置顶与防刷屏**：支持 `archive` / `unarchive` / `pin` / `unpin` 及 `--auto-archive`——一次性跑腿任务成功交卷后自动归档，保持桌面端侧栏清爽；若遇到超时或 `input-required` 则自动保留在侧栏方便排查。
- **不污染桌面端默认模型 + 新模型自动发现**：委派会话默认走 DeepSeek 官方账号渠道（`deepseek-account/deepseek-flash`，思考强度默认 `high`，支持 `max`），仅作用于该对话本身，**不会修改**你桌面端的全局默认模型设置；通过 `ctx.llm` 动态读取实时模型目录，未来上线新模型无需改代码即可用 `--model` 调用。
- **完全权限 + 安全锁与人机确认闭环**：委派会话默认使用 `danger-full-access`（免频繁弹窗），由工具层 `cc-safety-net` 拦截高危操作；支持完整透出挂起的 `ask_user_question` 与 `approval/asked` 审批详情。
- **一键体检与一键安装 Skill**：内置 `doctor`（检查 Node、插件状态、Socket 权限、官方模型、`cc-safety-net` 安全锁、所选助手的 Skill）与 `install-skill`（一行自动安装全局 `SKILL.md`）。
- **跨平台本地通信，零网络端口暴露**：不监听任何 TCP 端口，macOS / Linux 使用 `0600` Unix Socket（自动兼容 macOS 104 字节 `sun_path` 上限），Windows 自动切换 Named Pipe，支持热重载（HMR）无损切换。

---

## 架构概览

```text
Antigravity / Codex / 本机脚本
        │
        │  dsh-antigravity CLI（HTTP over 0600 Unix Socket / Windows Named Pipe + Bearer Token）
        ▼
~/.dsh/antigravity-bridge/state.json  ──>  b-<pid>-<tag>.sock / \\.\pipe\dsh-antigravity-bridge-...
        │
        ▼
dsh-antigravity-bridge（运行于 DeepSeek Harness 桌面端 Host 内）
  ├── ctx.workspaceRegistry   ── 查找工作区、挂载/归档/置顶会话（侧栏实时刷新）
  ├── ctx.sessionController   ── 创建/续聊/等待/流式监听/历史/取消原生会话
  ├── ctx.attachments         ── 接纳多模态图片附件
  ├── ctx.llm & agent.model   ── 按会话指定官方渠道模型与思考强度
  └── permissionPresets       ── 按会话应用权限预设（工具层保留 cc-safety-net）
```

---

## 快速上手

### 1. 安装到 DSH 桌面端

使用 DSH 桌面端自带的官方 CLI 安装（以 macOS 为例）：

```bash
# 从 GitHub 安装
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add github:laoyingfuhuole/dsh-antigravity-bridge

# 或从本地克隆目录安装（开发/热重载推荐）
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add /path/to/dsh-antigravity-bridge
```

安装后，运行中的 DSH 桌面端通常会在数秒内热重载生效；若未自动加载，在桌面端重载插件或重启 DSH 即可。

### 2. 让 Antigravity 和 Codex 共用桥接

DSH 只安装一次插件。两端使用同一个 CLI、同一个本机通道和同一份工作区列表。原有 Antigravity 用户只需执行 Codex 的安装命令，保留已有的定制 Skill。

```bash
node bin/dsh-antigravity.mjs install-skill --client codex
node bin/dsh-antigravity.mjs install-skill --client antigravity
```

- Codex 的技能入口是 `~/.agents/skills/dsh-codex-bridge/SKILL.md`，可用 `$dsh-codex-bridge` 指定。
- Antigravity 的技能入口仍是 `~/.gemini/config/skills/dsh-antigravity-bridge/SKILL.md`。省略 `--client` 安装时沿用该位置。
- 从同一份 `src/skill-template.js` 生成。用 `--print` 预览，`--target DIR` 指定技能目录。已有文件只在明确使用 `--force` 时覆盖。

### 3. 检查两端与接力方式

```bash
node bin/dsh-antigravity.mjs doctor --client codex
node bin/dsh-antigravity.mjs doctor --client antigravity
node bin/dsh-antigravity.mjs workspace --json
```

体检只读。安装时从桥接仓库运行命令。委派时留在任务目录，用 CLI 的绝对路径。不同任务各自执行 run，指定 `--client` 时新会话标题自动带 `[Codex]` 或 `[Antigravity]`。接力前核对会话归属、权限和运行状态，使用同一个会话 ID 续聊。先确定彼此负责哪些文件。

示例中的 `BRIDGE_CLI` 为本仓库 `bin/dsh-antigravity.mjs` 的绝对路径。

```bash
# 环境变量 WORKSPACE_ID 和 SESSION_ID 分别取自 workspace.workspaceId 和 run 的 sessionId
node "$BRIDGE_CLI" run --client antigravity --workspace "$WORKSPACE_ID" \
  --title "文档审阅" --permission read-only --json "列出需要核对的段落。"
node "$BRIDGE_CLI" status "$SESSION_ID" --json
node "$BRIDGE_CLI" send "$SESSION_ID" --client codex --workspace "$WORKSPACE_ID" \
  --permission read-only --json "按刚才的清单核对第 2 项。"
```

`client` 是协作标记，不能充当权限凭证。两端能在当前工作区内接力。续聊保留原题，只改思考强度时沿用会话模型。相同会话并发提交或忙时切换模型、权限会收到 409。正常的无配置变更续聊仍可入队或纠偏。

### 4. 卸载

```bash
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop remove dsh-antigravity-bridge
```

---

## CLI 使用指南（`dsh-antigravity`）

后续示例用环境变量 `BRIDGE_CLI` 表示本仓库 `bin/dsh-antigravity.mjs` 的绝对路径，运行命令时保持当前任务目录。仓库内置零外部依赖命令行工具 `bin/dsh-antigravity.mjs`，所有命令均支持 `--json` 输出结构化 JSON（搭配 `--stream` 时逐行输出 NDJSON 事件）。

### 环境检查、工作区与模型

```bash
# 体检 / 健康检查
node "$BRIDGE_CLI" doctor
node "$BRIDGE_CLI" health

# 查看当前匹配与已登记工作区的只读清单
node "$BRIDGE_CLI" workspace --json
node "$BRIDGE_CLI" workspaces

# 查看官方渠道可用模型、视觉支持与思考强度（加 --all 查看全部渠道）
node "$BRIDGE_CLI" models
node "$BRIDGE_CLI" models --all

# 列出当前工作区最近会话（加 --archived 包含已归档会话）
node "$BRIDGE_CLI" sessions --limit 20
```

### 派发任务（支持图片、流式进度、自动归档）

可选的 `--workspace` 可用工作区 ID、唯一名称或已登记的根目录绝对路径来核对归属。

```bash
# 基础同步执行（默认 deepseek-account/deepseek-flash + effort=high + danger-full-access）
node "$BRIDGE_CLI" run \
  --title "[Antigravity] 文档核对" \
  "请读取当前目录的业务规范，汇总待确认问题清单。"

# 开启实时流式进度 + max 思考强度
node "$BRIDGE_CLI" run \
  --title "[Antigravity] 架构审查" \
  --effort max \
  --stream \
  "请深入分析模块边界并提出重构建议。"

# 附带单张或多张本地图片（截图、设计稿、长图）
node "$BRIDGE_CLI" run \
  --title "[Antigravity] 界面核对" \
  --image ./screenshots/page-1.png \
  --image ./screenshots/page-2.png \
  "请对比两张截图的布局差异并指出异常点。"

# 一次性跑腿单：成功完成后自动归档，不刷屏桌面端侧栏
node "$BRIDGE_CLI" run \
  --title "[Antigravity] 快速查询" \
  --auto-archive \
  "统计当前目录下各 Markdown 文件的字数与最后修改时间。"

# 切换模型（如 Pro 或未来新发布的官方模型）
node "$BRIDGE_CLI" run \
  --model deepseek-v4-pro \
  --effort high \
  "请审阅本次设计方案。"

# 通过标准输入传入长提示词
node "$BRIDGE_CLI" run --title "[Antigravity] 长任务" --stdin <<'EOF'
请逐项检查目录中的最新文档，并输出带文件路径的核对表。
EOF
```

### 异步派活、流式挂载、续聊、归档与中止

```bash
# 异步发起，立即返回 sessionId、beforeSeq 和 requestId
node "$BRIDGE_CLI" run --title "[Antigravity] 后台整理" --async --json "整理目录文件清单"

# 查看运行状态、待答提问与待审批命令
node "$BRIDGE_CLI" status <sessionId> --json

# 实时挂载观看某个正在执行的会话进度（可配合 --after-seq 与 --request-id 核验归属）
node "$BRIDGE_CLI" stream <sessionId> --after-seq <beforeSeq> --request-id <requestId> --timeout 300

# 等待指定请求结束。若另一条消息已接手，会返回 superseded，不把后续回复归给该任务
node "$BRIDGE_CLI" wait <sessionId> --after-seq <beforeSeq> --request-id <requestId> --timeout 300 --json

# 在同一会话继续追问（支持 --image、--stream、--steer 纠偏）
node "$BRIDGE_CLI" send <sessionId> --stream "请补充第 3 部分的细节"

# 分页查看历史
node "$BRIDGE_CLI" history <sessionId> --limit 30

# 侧栏归档、恢复、置顶、取消置顶、重命名与中止
node "$BRIDGE_CLI" archive <sessionId>
node "$BRIDGE_CLI" unarchive <sessionId>
node "$BRIDGE_CLI" pin <sessionId>
node "$BRIDGE_CLI" unpin <sessionId>
node "$BRIDGE_CLI" rename <sessionId> "[Antigravity] 已完成核对"
node "$BRIDGE_CLI" cancel <sessionId>

# 回复挂起的 ask_user_question（仅 continued 可用，open 请在桌面端回答）
node "$BRIDGE_CLI" answer <sessionId> \
  --call-id <callId> \
  --answers-json '[{"id":"q1","selected":["允许"]}]'
```

### 常用参数速查

| 参数 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `--client <name>` | 客户端标记或安装和体检目标，可用 codex、antigravity | 兼容旧调用 |
| `--workspace <ref>` | 核对调用方工作区（标题 / ID / 根目录绝对路径） | 自动匹配当前目录 |
| `--title <text>` | 设置会话标题（便于在桌面端侧栏识别） | 自动生成 |
| `--provider <id>` | 模型渠道 ID | `deepseek-account` |
| `--model <id>` | 模型 ID（通过 `models` 查看实时列表） | `deepseek-flash` |
| `--effort <level>` | 思考强度（如 `off` / `low` / `high` / `max`，不支持时自动降级并提示） | `high` |
| `--permission <preset>` | 本会话权限预设（`read-only` / `workspace-write` / `danger-full-access`） | `danger-full-access` |
| `--image <path>` | 附加本地图片文件（可重复传入多张） | 无 |
| `--stream` | 实时流式输出工具调用与事件进展（NDJSON） | 关闭 |
| `--auto-archive` | 仅在已验证本次轮次正常完成且没有待处理输入时自动归档 | 关闭 |
| `--async` | 仅入队不阻塞等待结果 | 关闭（默认等待） |
| `--request-id <id>` | `wait` / `stream` 核对异步请求的 requestId，配合 `--after-seq` 使用 | 不指定时查看会话级结果且 `verified` 为 `false` |
| `--timeout <sec>` | 等待超时时间（秒） | `300` |
| `--steer` | 以 `steer` 模式向正在运行的对话插入纠偏指令 | `queue` |
| `--json` | 输出原始 JSON（搭配 `--stream` 输出逐行 NDJSON） | 关闭 |

---

## HTTP-over-Socket 接口文档

插件启动后会在 `~/.dsh/antigravity-bridge/state.json`（POSIX 权限 `0600`）写入当前活跃的 `socketPath`、`transport` 与 `token`。所有请求均须携带请求头：

```http
Authorization: Bearer <token>
```

除 `GET /health`、`GET /models` 和 `GET /workspaces` 外，须同时设置 `X-DSH-Cwd` 为 `encodeURIComponent(process.cwd())`。插件解析真实路径并核对工作区与会话归属。该目录由本机客户端声明，用于防止误派。它无法验证调用方的 IDE 窗口或阻止持有令牌的程序谎报路径。

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /health` | 插件版本、PID、平台/传输类型、默认配置、`cc-safety-net` 状态与官方模型概览 |
| `GET /workspace` | 当前工作目录匹配的工作区 ID、名称和路径 |
| `GET /workspaces` | 列出桌面端已注册工作区及归档/置顶会话列表 |
| `GET /models?provider=&all=1` | 查询实时模型目录、视觉模态、上下文窗口与思考强度 |
| `GET /sessions?workspace=&limit=&includeArchived=` | 查询工作区会话列表与运行状态 |
| `POST /sessions` | 在当前工作区创建并挂载原生会话 |
| `POST /run` | 一步完成创建（或续聊）+ 模型/权限配置 + 文本/图片发送 + 可选流式等待与自动归档 |
| `POST /sessions/:id/prompt` | 向指定会话发送新消息（支持 `images` 与 `stream: true`） |
| `GET /sessions/:id/state` | 读取会话运行状态、当前模型、权限预设、挂起提问与待审批详情 |
| `GET /sessions/:id/stream?afterSeq=&requestId=&timeoutMs=` | 实时流式推送 NDJSON 会话事件直至停止，传 `afterSeq` 和 `requestId` 可核验最终回复归属 |
| `POST /sessions/:id/wait` | 等待会话进入 `idle`、`input-required` 或 `timeout`。传 `afterSeq` 和 `requestId` 可限定回复归属 |
| `GET /sessions/:id/history?limit=&beforeSeq=&throughSeq=` | 分页读取会话历史记录 |
| `POST /sessions/:id/archive` | 归档会话（可选 `{ "stopActivity": true }`） |
| `POST /sessions/:id/unarchive` | 取消归档 |
| `POST /sessions/:id/pin` / `POST /sessions/:id/unpin` | 置顶 / 取消置顶会话 |
| `POST /sessions/:id/rename` | 修改会话标题 |
| `POST /sessions/:id/cancel` | 取消当前执行中的轮次 |
| `POST /sessions/:id/answer` | 回复挂起的 `ask_user_question` |

---

## 会话结果与错误处理

`POST /run`、`POST /sessions` 和 `POST /sessions/:id/prompt` 的 JSON 可带 `client`。工作区同名时可用 ID 核对。同一目录对应多个工作区时停止。即使未提供 workspace，续聊也会核对归属。显式权限切换未确认就会停止投递。CLI 在 JSON 不完整、流中断、缺少 done 或答复未被接收时返回非零退出码。断线请先查原会话，避免重复派发。

- `reason` 描述等待停止的原因。空闲时还要看 `turnReason`（例如 `completed`、`error`、`aborted`、`blocked` 或 `max-tokens`）、`turnError`（出错时的宿主错误详情）和 `verified`（仅表示请求归属与终态核验；出错轮次若确认归属本请求，`verified` 仍可能为 `true`，但绝不会触发自动归档）。未提供 `requestId` 时 `verified` 恒为 `false`。
- `superseded` 表示此后有其他用户输入或不明外部回合，检查 history 再判断。若触发 DSH `goal` 自动续轮或存在活跃 `goal`，会保留本请求轮自己的回复区间并标记 `goalContinued` / `goalActive`（同时保持 `verified: false` 并跳过 `--auto-archive`），不把后续 goal 轮文本混入原请求。纯上下文维护消息（如 `compact-checkpoint`）不会清空已记录的结束原因。
- `pendingQuestions` 包括仍可补答的 `continued` 问题（`wait` 超时后也会限时补读投影；若读取失败会标记 `questionsUnknown: true` 以区分未知与为空）。`open` 或审批应由用户在桌面端处理。不同宿主版本能提供的详情可能不同。

## 安全说明

1. **仅本机当前用户可访问**：运行时目录权限 `0700`，Socket 与 `state.json` 权限均为 `0600`（Windows 使用当前用户命名空间下的 Named Pipe），每次启动生成随机 256-bit Bearer Token 并采用常量时间比较校验，不监听任何网络端口。
2. **建议配合 `cc-safety-net` 使用**：委派会话默认使用 `danger-full-access` 以免频繁弹窗，强烈建议在 DSH 桌面端启用 `cc-safety-net` 拦截破坏性命令与敏感文件访问（可用 `doctor` 一键确认）；如需严格只读调研，可在单次调用传入 `--permission read-only`。
3. **人机交互不越权**：若目标会话触发网页弹框确认、`ask_user_question` 或受限命令审批，`run` / `wait` / `stream` 会以 `reason: "input-required"` 返回可获取的 `pendingQuestions` 与 `pendingApprovals` 详情（并且跳过 `--auto-archive`），交还用户确认，不会自动放行。

---

## 版本记录

- **`v0.5.1`**：按三方联合复审意见加固边界与生命周期：续聊/会话操作叠加核对在线 `workingDirectory.get(session)` 与离线 `projections.values.workingDirectory` 实时目录（并在恢复离线会话后、改配置前复核）；拆分本轮结束、回复归属与 `goal` 活跃状态（过滤 `compact-checkpoint` 等替换事件、保留原轮回复区间不被 `goal` 续轮清空或混入、归档前复查 `ctx.goals.get(agent)` 与持久投影）；未绑定 `requestId` 时不再报告 `verified: true`，CLI/Socket/`streamSession` 全链路透传 `requestId`；`wait` 超时限时补读 `continued` 待答问题并区分 `questionsUnknown`；透出 `turn/end` 的 `reason.error` 与 `turnError`；为 DSH 原生 `Workspace*Error` / `UserQuestionError` 与非法 `%` 编码补充显式 HTTP 400/404/409 映射；为插件 `close()` 补齐挂起等待中止与短宽限强制收尾，以及启动发布失败时的完整清理。

- **`v0.5.0`**　仅使用调用方当前已登记的工作区。移除工作区创建能力，新增 `workspace` 命令。同一规则覆盖 CLI 和本机接口。旧版客户端需要更新。

- **`v0.4.0`**　Antigravity 和 Codex 共用现有插件与 CLI，支持独立安装技能和按会话接力。修复权限校验、工作区消歧、续聊选模、异常归档、问答状态、附件预检、流中断及体检误报。`npm test` 包含双客户端模拟与断线回归，`npm run check:syntax` 逐个检查源文件。升级后用两个客户端各自的 doctor 检查正在运行的版本。

- **`v0.3.0`**：全面适配 DeepSeek Harness `0.4.x`（同时向下兼容 `0.2.x`–`0.3.x`）：扩展 `engines.dsh` 至 `>=0.2.0 <0.5.0-0`；适配新版 `Workspace` / `Environment` 主目录模型（`workspaceRegistry.environments.mainDirectory()`）与缺失目录查询容错；适配 `SessionSummary.projections.values.title` 会话标题与 `LlmModelReasoningInfo.defaultEffort` 默认思考强度；全面优先调用 `SessionController` 与 `PermissionPresetService` 公开 API。
- **`v0.2.0`**：新增图片附件（`--image`）、NDJSON 实时流式进度（`--stream` / `stream`）、会话归档/置顶与 `--auto-archive`、待审批详情审计（`pendingApprovals`）、`doctor` 一键体检、`install-skill` 一键安装 Antigravity Skill、Windows Named Pipe 跨平台支持及三端 GitHub Actions CI。
- **`v0.1.0`**：首个可用版本，提供 `0600` Unix Socket 桥接服务、工作区会话创建/续聊/等待/历史/取消、官方渠道动态模型发现与零依赖 CLI。

---

## 开发与测试

要求 Node.js `>= 22.19` 与 DeepSeek Harness `>= 0.2.0 < 0.5.0-0`（DSH 插件管理器校验 `engines.dsh` 时启用 `includePrerelease: true`，已在 `0.4.0-rc.2` 实测通过），零第三方运行时依赖：

```bash
npm run check:syntax
npm test
```

### v0.5.0 接手记录

`bin/dsh-antigravity.mjs` 发送当前目录，`src/socket-server.js` 统一检查会话接口，`src/bridge-service.js` 解析工作区、验证会话归属。两端的规则来自 `src/skill-template.js`。

`test/bridge.test.mjs` 覆盖同区接力、跨区拒绝、禁止登记、嵌套目录、符号链接和未匹配目录。`test/transport.test.mjs` 覆盖旧版插件拒绝执行。复查时运行上面的两条测试命令，再从任务目录用 `workspace --json` 确认实际匹配，无需发送测试消息。

本机已在 Node 24 和 26 分别通过 17 项测试。桌面端热重载后，两端对 7 个已登记目录的只读检查均匹配，跨区查询和未登记目录均被拒绝。真实账号未收到测试任务。下次正常委派时可在侧栏核对会话所属工作区。

### v0.4.0 接手记录

两端从 `bin/dsh-antigravity.mjs` 进入同一个插件。`src/bridge-service.js` 负责派发，`src/outcome.js` 核对请求与回合，`src/skill-template.js` 生成两端的使用说明。

在 macOS 上用 Node 24 和 26 跑过测试，`test/bridge.test.mjs` 用模拟宿主覆盖双端派发与接力，`test/transport.test.mjs` 覆盖断线。桌面端热重载后，两端体检均通过。没有向真实账号发测试任务。下次实际委派时再核对侧栏标题、请求编号和接力后的回复归属。

## License

MIT

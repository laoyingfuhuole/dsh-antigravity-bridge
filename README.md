# dsh-antigravity-bridge

面向 **DeepSeek Harness (DSH) 桌面端**的本机私有工作区桥接插件。

它运行在正在运行的 DSH 桌面端 Host 内部，通过仅当前用户可访问的本地私有通道（macOS / Linux 使用 `0600` Unix Domain Socket，Windows 使用 Named Pipe，均强制校验随机 Bearer Token），让 **Antigravity** 或其他本机主 Agent / 自动化脚本直接在你的 DSH 工作区中发起或续聊原生对话——就像多了一位随时待命、自带全套插件与工作区记忆的本机协作员工。

---

## 为什么需要它？

如果你平时用 Antigravity 做总控、架构或综合开发，同时在 **DeepSeek Harness 桌面端**里配置了工作区隔离记忆、浏览器自动化、长上下文压缩、安全拦截锁与各类 Skills：

- **只调裸 API**：只能文本问答，没有文件/终端工具，也用不上你在 DSH 中精心选配或开发的插件。
- **另起独立 headless 进程**：需要重装依赖，无法复用桌面端登录态与插件运行态，新开对话也不会实时出现在桌面端侧栏。
- **使用 `dsh-antigravity-bridge`**：直接桥接正在运行的 DSH 桌面端——**原生会话实时出现在侧栏、100% 复用已装插件与工作区记忆、随时可以点开围观或人工接管**。

---

## 核心特性

- **完整复用桌面端插件生态**：原生继承你在 DSH 桌面端安装的所有后端能力插件（如 `dsh-browser-use-automation`、`dsh-mnemon` 工作区隔离记忆、`billion-context`、`cc-safety-net`、`agentero-dsh`、`@michengai/dsh-skills-manager` 以及 `~/.dsh/skills/`）。
- **桌面端侧栏实时可见、随时接管**：通过 DSH 官方 `workspaceRegistry` 与 `sessionController` 创建并挂载会话，桌面端侧栏立即出现对应对话，支持随时打开查看过程、直接插话或接管。
- **图片附件输入（`--image`）**：直接接入 DSH 原生 `ctx.attachments`，支持传入单张或多张本地图片（PNG / JPEG / WebP / GIF），自动识别魔数 MIME 类型并校验视觉模态。
- **实时流式进度（`--stream` / NDJSON）**：执行长任务时实时输出每一步工具调用（名称与参数预览）、工具结果、审批事件与阶段回复，不再黑盒干等，发现跑偏可随时 `send --steer` 纠偏。
- **会话归档、置顶与防刷屏**：支持 `archive` / `unarchive` / `pin` / `unpin` 及 `--auto-archive`——一次性跑腿任务成功交卷后自动归档，保持桌面端侧栏清爽；若遇到超时或 `input-required` 则自动保留在侧栏方便排查。
- **不污染桌面端默认模型 + 新模型自动发现**：委派会话默认走 DeepSeek 官方账号渠道（`deepseek-account/deepseek-flash`，思考强度默认 `high`，支持 `max`），仅作用于该对话本身，**不会修改**你桌面端的全局默认模型设置；通过 `ctx.llm` 动态读取实时模型目录，未来上线新模型无需改代码即可用 `--model` 调用。
- **完全权限 + 安全锁与人机确认闭环**：委派会话默认使用 `danger-full-access`（免频繁弹窗），由工具层 `cc-safety-net` 拦截高危操作；支持完整透出挂起的 `ask_user_question` 与 `approval/asked` 审批详情。
- **一键体检与一键安装 Skill**：内置 `doctor`（检查 Node、插件状态、Socket 权限、官方模型、`cc-safety-net` 安全锁、Antigravity Skill）与 `install-skill`（一行自动安装全局 `SKILL.md`）。
- **跨平台本地通信，零网络端口暴露**：不监听任何 TCP 端口，macOS / Linux 使用 `0600` Unix Socket（自动兼容 macOS 104 字节 `sun_path` 上限），Windows 自动切换 Named Pipe，支持热重载（HMR）无损切换。

---

## 架构概览

```text
Antigravity / 本机脚本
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

### 2. 一键安装 Antigravity 全局 Skill

```bash
node bin/dsh-antigravity.mjs install-skill
```

命令会自动将配置好本机路径的 `SKILL.md` 写入 `~/.gemini/config/skills/dsh-antigravity-bridge/SKILL.md`（加 `--print` 可先预览，加 `--force` 覆盖更新）。

### 3. 运行一键体检

```bash
node bin/dsh-antigravity.mjs doctor
```

会自动检查 Node 版本、桌面端 profile、Socket/Token `0600` 权限、桥接连通性、官方模型目录、`cc-safety-net` 安全锁以及 Antigravity Skill 是否全部就绪。

### 4. 卸载

```bash
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop remove dsh-antigravity-bridge
```

---

## CLI 使用指南（`dsh-antigravity`）

仓库内置零外部依赖命令行工具 `bin/dsh-antigravity.mjs`，所有命令均支持 `--json` 输出结构化 JSON（搭配 `--stream` 时逐行输出 NDJSON 事件）。

### 环境检查、工作区与模型

```bash
# 体检 / 健康检查
node bin/dsh-antigravity.mjs doctor
node bin/dsh-antigravity.mjs health

# 列出 DSH 桌面端已注册工作区
node bin/dsh-antigravity.mjs workspaces

# 查看官方渠道可用模型、视觉支持与思考强度（加 --all 查看全部渠道）
node bin/dsh-antigravity.mjs models
node bin/dsh-antigravity.mjs models --all

# 列出某工作区最近会话（加 --archived 包含已归档会话）
node bin/dsh-antigravity.mjs sessions --workspace my-workspace --limit 20
```

### 派发任务（支持图片、流式进度、自动归档）

`--workspace` 支持 **工作区名称**（不区分大小写）、**工作区 UUID** 或 **目录绝对路径**。

```bash
# 基础同步执行（默认 deepseek-account/deepseek-flash + effort=high + danger-full-access）
node bin/dsh-antigravity.mjs run \
  --workspace my-workspace \
  --title "[Antigravity] 文档核对" \
  "请读取当前目录的业务规范，汇总待确认问题清单。"

# 开启实时流式进度 + max 思考强度
node bin/dsh-antigravity.mjs run \
  --workspace my-project \
  --title "[Antigravity] 架构审查" \
  --effort max \
  --stream \
  "请深入分析模块边界并提出重构建议。"

# 附带单张或多张本地图片（截图、设计稿、长图）
node bin/dsh-antigravity.mjs run \
  --workspace my-project \
  --title "[Antigravity] 界面核对" \
  --image ./screenshots/page-1.png \
  --image ./screenshots/page-2.png \
  "请对比两张截图的布局差异并指出异常点。"

# 一次性跑腿单：成功完成后自动归档，不刷屏桌面端侧栏
node bin/dsh-antigravity.mjs run \
  --workspace my-workspace \
  --title "[Antigravity] 快速查询" \
  --auto-archive \
  "统计当前目录下各 Markdown 文件的字数与最后修改时间。"

# 切换模型（如 Pro 或未来新发布的官方模型）
node bin/dsh-antigravity.mjs run \
  --workspace my-project \
  --model deepseek-v4-pro \
  --effort high \
  "请审阅本次设计方案。"

# 通过标准输入传入长提示词
node bin/dsh-antigravity.mjs run --workspace my-workspace --title "[Antigravity] 长任务" --stdin <<'EOF'
请逐项检查目录中的最新文档，并输出带文件路径的核对表。
EOF
```

### 异步派活、流式挂载、续聊、归档与中止

```bash
# 异步发起，立即返回 sessionId 与 beforeSeq
node bin/dsh-antigravity.mjs run --workspace my-workspace --title "[Antigravity] 后台整理" --async --json "整理目录文件清单"

# 查看运行状态、待答提问与待审批命令
node bin/dsh-antigravity.mjs status <sessionId> --json

# 实时挂载观看某个正在执行的会话进度
node bin/dsh-antigravity.mjs stream <sessionId> --timeout 300

# 等待结束（非流式）
node bin/dsh-antigravity.mjs wait <sessionId> --after-seq <beforeSeq> --timeout 300

# 在同一会话继续追问（支持 --image、--stream、--steer 纠偏）
node bin/dsh-antigravity.mjs send <sessionId> --stream "请补充第 3 部分的细节"

# 分页查看历史
node bin/dsh-antigravity.mjs history <sessionId> --limit 30

# 侧栏归档、恢复、置顶、取消置顶、重命名与中止
node bin/dsh-antigravity.mjs archive <sessionId>
node bin/dsh-antigravity.mjs unarchive <sessionId>
node bin/dsh-antigravity.mjs pin <sessionId>
node bin/dsh-antigravity.mjs unpin <sessionId>
node bin/dsh-antigravity.mjs rename <sessionId> "[Antigravity] 已完成核对"
node bin/dsh-antigravity.mjs cancel <sessionId>

# 回复挂起的 ask_user_question（当状态为 input-required 时）
node bin/dsh-antigravity.mjs answer <sessionId> \
  --call-id <callId> \
  --answers-json '[{"id":"q1","selected":["允许"]}]'
```

### 常用参数速查

| 参数 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `--workspace <ref>` | 目标工作区（标题 / UUID / 绝对路径） | — |
| `--title <text>` | 设置会话标题（便于在桌面端侧栏识别） | 自动生成 |
| `--provider <id>` | 模型渠道 ID | `deepseek-account` |
| `--model <id>` | 模型 ID（通过 `models` 查看实时列表） | `deepseek-flash` |
| `--effort <level>` | 思考强度（如 `off` / `low` / `high` / `max`，不支持时自动降级并提示） | `high` |
| `--permission <preset>` | 本会话权限预设（`read-only` / `workspace-write` / `danger-full-access`） | `danger-full-access` |
| `--image <path>` | 附加本地图片文件（可重复传入多张） | 无 |
| `--stream` | 实时流式输出工具调用与事件进展（NDJSON） | 关闭 |
| `--auto-archive` | 仅在正常 `idle` 完成后自动归档会话 | 关闭 |
| `--async` | 仅入队不阻塞等待结果 | 关闭（默认等待） |
| `--timeout <sec>` | 等待超时时间（秒） | `300` |
| `--steer` | 以 `steer` 模式向正在运行的对话插入纠偏指令 | `queue` |
| `--json` | 输出原始 JSON（搭配 `--stream` 输出逐行 NDJSON） | 关闭 |

---

## HTTP-over-Socket 接口文档

插件启动后会在 `~/.dsh/antigravity-bridge/state.json`（POSIX 权限 `0600`）写入当前活跃的 `socketPath`、`transport` 与 `token`。所有请求均须携带请求头：

```http
Authorization: Bearer <token>
```

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /health` | 插件版本、PID、平台/传输类型、默认配置、`cc-safety-net` 状态与官方模型概览 |
| `GET /workspaces` | 列出桌面端已注册工作区及归档/置顶会话列表 |
| `GET /models?provider=&all=1` | 查询实时模型目录、视觉模态、上下文窗口与思考强度 |
| `GET /sessions?workspace=&limit=&includeArchived=` | 查询工作区会话列表与运行状态 |
| `POST /sessions` | 在指定工作区创建并挂载原生会话 |
| `POST /run` | 一步完成创建（或续聊）+ 模型/权限配置 + 文本/图片发送 + 可选流式等待与自动归档 |
| `POST /sessions/:id/prompt` | 向指定会话发送新消息（支持 `images` 与 `stream: true`） |
| `GET /sessions/:id/state` | 读取会话运行状态、当前模型、权限预设、挂起提问与待审批详情 |
| `GET /sessions/:id/stream?afterSeq=&timeoutMs=` | 实时流式推送 NDJSON 会话事件直至停止 |
| `POST /sessions/:id/wait` | 等待会话进入 `idle`、`input-required` 或 `timeout` |
| `GET /sessions/:id/history?limit=&beforeSeq=&throughSeq=` | 分页读取会话历史记录 |
| `POST /sessions/:id/archive` | 归档会话（可选 `{ "stopActivity": true }`） |
| `POST /sessions/:id/unarchive` | 取消归档 |
| `POST /sessions/:id/pin` / `POST /sessions/:id/unpin` | 置顶 / 取消置顶会话 |
| `POST /sessions/:id/rename` | 修改会话标题 |
| `POST /sessions/:id/cancel` | 取消当前执行中的轮次 |
| `POST /sessions/:id/answer` | 回复挂起的 `ask_user_question` |

---

## 安全说明

1. **仅本机当前用户可访问**：运行时目录权限 `0700`，Socket 与 `state.json` 权限均为 `0600`（Windows 使用当前用户命名空间下的 Named Pipe），每次启动生成随机 256-bit Bearer Token 并采用常量时间比较校验，不监听任何网络端口。
2. **建议配合 `cc-safety-net` 使用**：委派会话默认使用 `danger-full-access` 以免频繁弹窗，强烈建议在 DSH 桌面端启用 `cc-safety-net` 拦截破坏性命令与敏感文件访问（可用 `doctor` 一键确认）；如需严格只读调研，可在单次调用传入 `--permission read-only`。
3. **人机交互不越权**：若目标会话触发网页弹框确认、`ask_user_question` 或受限命令审批，`run` / `wait` / `stream` 会以 `reason: "input-required"` 返回完整的 `pendingQuestions` 与 `pendingApprovals` 详情（并且跳过 `--auto-archive`），交还用户确认，不会自动放行。

---

## 版本记录

- **`v0.3.0`**：全面适配 DeepSeek Harness `0.4.x`（同时向下兼容 `0.2.x`–`0.3.x`）：扩展 `engines.dsh` 至 `>=0.2.0 <0.5.0-0`；适配新版 `Workspace` / `Environment` 主目录模型（`workspaceRegistry.environments.mainDirectory()`）与缺失目录查询容错；适配 `SessionSummary.projections.values.title` 会话标题与 `LlmModelReasoningInfo.defaultEffort` 默认思考强度；全面优先调用 `SessionController` 与 `PermissionPresetService` 公开 API。
- **`v0.2.0`**：新增图片附件（`--image`）、NDJSON 实时流式进度（`--stream` / `stream`）、会话归档/置顶与 `--auto-archive`、待审批详情审计（`pendingApprovals`）、`doctor` 一键体检、`install-skill` 一键安装 Antigravity Skill、Windows Named Pipe 跨平台支持及三端 GitHub Actions CI。
- **`v0.1.0`**：首个可用版本，提供 `0600` Unix Socket 桥接服务、工作区会话创建/续聊/等待/历史/取消、官方渠道动态模型发现与零依赖 CLI。

---

## 开发与测试

要求 Node.js `>= 22.19` 与 DeepSeek Harness `>= 0.2.0 < 0.5.0-0`，零第三方运行时依赖：

```bash
npm run check:syntax
npm test
```

## License

MIT

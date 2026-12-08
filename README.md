# dsh-antigravity-bridge

面向 **DeepSeek Harness (DSH) 桌面端**的本机私有工作区桥接插件。

它运行在正在运行的 DSH 桌面端 Host 内部，通过仅当前用户可读写的私有 Unix Domain Socket（权限 `0600` + 随机 Bearer Token），让 **Antigravity** 或其他本机主 Agent / 自动化脚本能够直接在你的 DSH 工作区中发起或续聊原生对话——就像多了一位随时待命、自带全套工具与记忆的本机协作员工。

---

## 为什么需要它？

如果你平时用 Antigravity 做总控、架构或综合开发，同时在 **DeepSeek Harness 桌面端**里精心配置了工作区记忆、浏览器自动化、长上下文压缩、安全拦截锁与各类 Skills：

- **只调裸 API**：只能问答，没有文件/终端手脚，也用不上你在 DSH 里辛辛苦苦选配和开发的插件。
- **另起独立 headless 进程**：需要重装依赖，无法复用桌面端登录态与插件状态，新开对话也不会实时出现在桌面端侧栏。
- **使用 `dsh-antigravity-bridge`**：直接桥接正在运行的 DSH 桌面端——**原生会话实时出现在侧栏、100% 复用已装插件与工作区记忆、随时可以点开围观或人工接管**。

---

## 核心特性

- **完整复用桌面端插件生态**：原生继承你在 DSH 桌面端安装的所有后端能力插件（如 `dsh-browser-use-automation`、`dsh-mnemon` 工作区隔离记忆、`billion-context`、`cc-safety-net`、`agentero-dsh`、`@michengai/dsh-skills-manager` 以及 `~/.dsh/skills/`）。
- **桌面端侧栏实时可见、随时接管**：通过 DSH 官方 `workspaceRegistry` 与 `sessionController` 创建并挂载会话，桌面端侧栏立即出现对应对话，支持随时打开查看过程、直接插话或接管。
- **不污染桌面端默认模型**：委派会话默认走 DeepSeek 官方账号渠道（`deepseek-account/deepseek-flash`，思考强度默认 `high`，支持切换 `max`），仅作用于该对话本身，**不会修改**你桌面端的全局默认模型设置。
- **新模型自动发现**：通过 `ctx.llm` 动态查询实时模型目录与支持的思考强度列表；未来 DeepSeek 上线新模型时，无需修改插件代码，直接通过 `--model` 即可调用。
- **完全权限 + 安全插件护航**：新建委派会话默认切至 `danger-full-access`（免除频繁弹窗阻塞自动化），高危命令与敏感文件访问仍由 `cc-safety-net` 等工具层安全插件拦截；遇到 `ask_user_question` 或网页交互确认时自动进入 `input-required` 状态等待确认。
- **纯本机私有通信，零网络端口暴露**：不监听任何 TCP/HTTP 网络端口，仅在 `~/.dsh/antigravity-bridge/` 下创建权限为 `0600` 的实例级 Unix Socket，每次启动生成 256-bit 随机 Bearer Token（存放在 `0600` 的 `state.json`），支持热重载（HMR）无损切换，并自动兼容 macOS 104 字节 `sun_path` 长度限制。

---

## 架构概览

```text
Antigravity / 本机脚本
        │
        │  dsh-antigravity CLI（HTTP over 0600 Unix Socket + Bearer Token）
        ▼
~/.dsh/antigravity-bridge/b-<pid>-<tag>.sock
        │
        ▼
dsh-antigravity-bridge（运行于 DeepSeek Harness 桌面端 Host 内）
  ├── ctx.workspaceRegistry   ── 查找工作区并挂载会话（侧栏实时刷新）
  ├── ctx.sessionController   ── 创建/续聊/等待/历史/取消原生会话
  ├── ctx.llm & agent.model   ── 按会话指定官方渠道模型与思考强度
  └── permissionPresets       ── 按会话应用权限预设（工具层保留 cc-safety-net）
```

---

## 安装与卸载

### 1. 安装到 DSH 桌面端

使用 DSH 桌面端自带的官方 CLI 安装（以 macOS 为例）：

```bash
# 从本地目录安装（适合开发与本地链接，支持热重载）
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add /path/to/dsh-antigravity-bridge

# 或从 GitHub 仓库安装
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add github:laoyingfuhuole/dsh-antigravity-bridge
```

安装后，运行中的 DSH 桌面端通常会在数秒内通过热重载自动加载插件；若未自动生效，在桌面端重载插件或重启 DSH 即可。

### 2. 验证安装成功

```bash
node bin/dsh-antigravity.mjs health
```

若输出当前插件版本、PID、工作区数量及官方渠道可用模型列表，即表示桥接已就绪。

### 3. 卸载

```bash
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop remove dsh-antigravity-bridge
```

（卸载或关闭 DSH 桌面端时，插件会自动关闭 Socket 并清理自身运行时文件。）

---

## CLI 使用指南（`dsh-antigravity`）

仓库内置零外部依赖的命令行客户端 `bin/dsh-antigravity.mjs`，所有命令均支持 `--json` 输出结构化 JSON，适合 Agent 或脚本直接调用。

### 查看环境、工作区与模型

```bash
# 健康检查与默认配置
node bin/dsh-antigravity.mjs health

# 列出 DSH 桌面端所有已注册工作区
node bin/dsh-antigravity.mjs workspaces

# 查看官方渠道当前可用模型与支持的思考强度（加 --all 可查看全部渠道）
node bin/dsh-antigravity.mjs models
node bin/dsh-antigravity.mjs models --all

# 列出某工作区最近的会话（默认过滤已归档会话，加 --archived 显示全部）
node bin/dsh-antigravity.mjs sessions --workspace my-workspace --limit 20
```

### 在指定工作区发起对话（同步 / 异步）

`--workspace` 支持传入 **工作区名称**（不区分大小写）、**工作区 UUID** 或 **目录绝对路径**。

```bash
# 同步执行：默认使用 deepseek-account/deepseek-flash + effort=high + danger-full-access
node bin/dsh-antigravity.mjs run \
  --workspace my-workspace \
  --title "[Antigravity] 文档核对" \
  "请读取当前目录的业务规范，汇总待确认问题清单。"

# 复杂任务开启 max 思考强度
node bin/dsh-antigravity.mjs run \
  --workspace my-project \
  --title "[Antigravity] 架构审查" \
  --effort max \
  "请深入分析插件模块边界并提出重构建议。"

# 切换模型（例如使用 Pro 或未来上线的新官方模型）
node bin/dsh-antigravity.mjs run \
  --workspace my-project \
  --model deepseek-v4-pro \
  --effort high \
  "请审阅本次设计方案。"

# 通过标准输入传入长提示词
node bin/dsh-antigravity.mjs run \
  --workspace my-workspace \
  --title "[Antigravity] 长任务" \
  --stdin <<'EOF'
请逐项检查目录中的最新文档，并输出带文件路径的核对表。
EOF
```

### 异步派活、跟进、多轮续聊与中止

```bash
# 异步发起任务，立即返回 sessionId 与 beforeSeq
node bin/dsh-antigravity.mjs run --workspace my-workspace --title "[Antigravity] 后台整理" --async --json "整理目录文件清单"

# 查看实时运行状态与挂起的提问
node bin/dsh-antigravity.mjs status <sessionId> --json

# 等待任务进入 idle / input-required / timeout
node bin/dsh-antigravity.mjs wait <sessionId> --after-seq <beforeSeq> --timeout 300

# 在同一会话继续追问（支持 --steer 插入当前步骤，或默认排队）
node bin/dsh-antigravity.mjs send <sessionId> "请补充第 3 部分的细节"

# 分页读取会话历史
node bin/dsh-antigravity.mjs history <sessionId> --limit 30

# 重命名或取消正在执行的轮次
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
| `--effort <level>` | 思考强度（如 `off` / `low` / `high` / `max`，不兼容时自动平滑降级并提示） | `high` |
| `--permission <preset>` | 本会话权限预设（如 `read-only` / `workspace-write` / `danger-full-access`） | `danger-full-access` |
| `--async` | 仅入队不阻塞等待结果 | 关闭（默认等待） |
| `--timeout <sec>` | 等待超时时间（秒） | `300` |
| `--steer` | 以 `steer` 模式插入正在运行的对话 | `queue` |
| `--json` | 输出原始结构化 JSON | 关闭 |

---

## 配合 Antigravity 使用

在 `~/.gemini/config/skills/dsh-antigravity-bridge/SKILL.md` 添加一条全局 Skill，即可让 Antigravity 在任意会话中自动掌握本插件的调用方式：

```markdown
---
name: dsh-antigravity-bridge
description: >-
  通过本机 dsh-antigravity-bridge 插件将任务委派给正在运行的 DeepSeek Harness 桌面端，
  在对应工作区创建或续聊原生对话，复用已安装的 DSH 插件与工作区记忆。
---

使用 `/path/to/dsh-antigravity-bridge/bin/dsh-antigravity.mjs` 与本机 DSH 桌面端通信：
- 查询状态与可用模型：`health` / `workspaces` / `models`
- 派发任务：`run --workspace <工作区> --title "[Antigravity] <简题>" --effort high|max "<任务>"`
- 续聊与跟进：`send` / `status` / `wait` / `history` / `cancel`
- 遇到 `reason: "input-required"` 时先向用户确认，再决定是否通过 `answer` 回复。
```

---

## HTTP-over-Unix-Socket 接口文档

插件启动后会在 `~/.dsh/antigravity-bridge/state.json`（权限 `0600`）写入当前活跃的 `socketPath` 与 `token`。所有请求均须携带请求头：

```http
Authorization: Bearer <token>
```

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /health` | 插件版本、PID、默认配置、工作区数量与官方可用模型概览 |
| `GET /workspaces` | 列出桌面端已注册工作区及归档/置顶会话列表 |
| `GET /models?provider=&all=1` | 查询实时模型目录、上下文窗口与支持的思考强度 |
| `GET /sessions?workspace=&limit=&includeArchived=` | 查询工作区会话列表与运行状态 |
| `POST /sessions` | 在指定工作区创建并挂载原生会话 |
| `POST /run` | 一步完成创建（或续聊）+ 模型/权限配置 + 发送任务 + 可选等待 |
| `POST /sessions/:id/prompt` | 向指定会话发送新消息 |
| `GET /sessions/:id/state` | 读取会话运行状态、当前模型、权限预设与挂起提问 |
| `POST /sessions/:id/wait` | 等待会话进入 `idle`、`input-required` 或 `timeout` |
| `GET /sessions/:id/history?limit=&beforeSeq=&throughSeq=` | 分页读取会话历史记录 |
| `POST /sessions/:id/rename` | 修改会话标题 |
| `POST /sessions/:id/cancel` | 取消当前执行中的轮次 |
| `POST /sessions/:id/answer` | 回复挂起的 `ask_user_question` |

---

## 安全说明

1. **仅本机当前用户可访问**：运行时目录权限 `0700`，Socket 与 `state.json` 权限均为 `0600`，且每次启动重新生成随机 256-bit Bearer Token 并采用常量时间比较校验，不对外开放任何端口。
2. **建议配合 `cc-safety-net` 使用**：委派会话默认使用 `danger-full-access` 以免频繁弹窗，建议在 DSH 桌面端保持启用 `cc-safety-net` 等工具层安全锁来拦截破坏性命令与敏感文件访问；如需严格只读调研，可在单次调用中传入 `--permission read-only`。
3. **人机交互不越权**：若目标会话触发网页弹框确认或 `ask_user_question`，`wait` 会立即以 `reason: "input-required"` 返回挂起问题详情，由调用方交还用户确认，不会自动放行。

---

## 常见问题

- **提示找不到 `state.json` 或连不上 Socket**
  请确认 DeepSeek Harness 桌面端正在运行，且 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 中包含 `dsh-antigravity-bridge`；如刚完成安装，请等待数秒热重载或重启桌面端。
- **会修改我桌面端原本选中的模型吗？**
  不会。插件直接调用单个会话的 `agent.model.select(...)`，不写入全局 `agentDefaultModel`，你在桌面端里常用的默认模型保持不变。
- **以后 DeepSeek 发布了新模型怎么办？**
  先执行 `node bin/dsh-antigravity.mjs models` 查看新模型 ID，随后在 `run` / `send` 时传 `--model <新模型ID>` 即可使用。

---

## 开发与测试

要求 Node.js `>= 22.19` 与 DeepSeek Harness `>= 0.2.0 < 0.3.0`，零第三方运行时依赖：

```bash
npm run check:syntax
npm test
```

## License

MIT

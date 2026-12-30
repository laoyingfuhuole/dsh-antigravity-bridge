import { clientLabel } from "./clients.js";

// Both clients call the same executable and authenticate through the same state file.
export function renderBridgeSkill({ cliPath, client = "antigravity" }) {
  const label = clientLabel(client);
  const command = "dsh_bridge";
  const quoted = "'" + cliPath.replaceAll("'", "'\\''") + "'";
  return `---
name: dsh-${client}-bridge
description: 用户要求把任务交给肥鱼、DeepSeek Harness 或 DSH 桌面端，或让 ${label} 与另一位助手接力处理 DSH 会话时使用。普通本地开发和讨论 DeepSeek 模型时跳过。
---

# 通过 ${label} 委派给 DeepSeek Harness

仅在用户要求委派或接力时使用。肥鱼指 DeepSeek Harness 桌面端，猫猫指 Antigravity。使用本机已注册的工作区，不复制账号、密钥或聊天库。不要向真实账号发测试消息。

**用户的工作区规则**　你在哪个工作区干活，肥鱼就在哪个工作区干活。禁止新建、登记或切换 DSH 工作区。以当前任务的实际工作目录运行下面的绝对路径命令，不要切到桥接工程目录，不要为匹配其他工作区而改变目录。找不到唯一匹配、路径和任务不符、会话归属冲突或插件过旧时立即停止并说明原因。不能改用其他工作区。

在同一次 shell 调用中定义函数并执行需要的命令。重开 shell 时重新定义。不要打印 state.json。

\`\`\`sh
${command}() { node ${quoted} --client ${client} "$@"; }
${command} doctor --json
${command} workspace --json
\`\`\`

核对返回的 \`workspace.path\`，把 \`workspace.workspaceId\` 记作 \`workspace_id\`。后续命令中的 \`--workspace\` 只用来核对同一个 ID。工作区下有多个工程时，在任务中写明相对路径和文件范围。每个独立任务新开会话，标题自动带 [${label}]。和另一位助手同时工作时分清负责的文件，不要同时改同一份内容。

\`\`\`sh
${command} run --workspace "$workspace_id" --title "$title" --permission read-only --stream --json --stdin <<'TASK'
在这里写清分工、可读取范围、交付物与验证要求。
TASK
\`\`\`

调研和审核用 \`read-only\`。用户要求修改项目时，限定可改的文件并使用 \`workspace-write\`。不自动提升权限。可重复传入 \`--image\` 附上任务所需的图片。需要改模型前查询 \`models --json\`。长任务可用 \`--async --json\` 替换流式参数，记录 sessionId、beforeSeq 和 requestId。

接力先读状态和必要历史，核对工作区、会话和权限。沿用已确认的 sessionId，保留原题和模型。运行中的任务只有用户要求纠偏时才用 \`--steer\`，沿用已核实的权限和模型，省略 \`--permission\` 和选模参数。按需执行下列命令。

\`\`\`sh
${command} sessions --workspace "$workspace_id" --json
${command} status "$session_id" --json
${command} history "$session_id" --limit 10 --json
${command} send "$session_id" --workspace "$workspace_id" --permission read-only --stream --json -- "$follow_up"
${command} wait "$session_id" --after-seq "$before_seq" --request-id "$request_id" --json
\`\`\`

- 检查 reason、turnReason、verified、pendingQuestions 和 pendingApprovals，核实产物。idle 只表示空闲。若 superseded 为真或 verified 为假，先查历史，不把其他任务的回复当成本次结果。超时或断线后先查询原会话，不重复派发。
- 遇到待审批或问题，向用户说明详情。open 由用户在桌面端处理。continued 仅按用户明确给出的回复使用 answer。不要代替用户批准操作。
- 仅在用户希望归档的一次性任务上使用 \`--auto-archive\`。回报会话 ID 和实际完成情况。
`;
}

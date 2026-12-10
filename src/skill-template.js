/**
 * Generates the global Antigravity SKILL.md for dsh-antigravity-bridge.
 */

export function renderAntigravitySkill({ cliPath, repoDir }) {
  return `---
name: dsh-antigravity-bridge
description: >-
  Delegate tasks to the user's local DeepSeek Harness (dsh) Desktop instance
  inside its registered workspaces via the dsh-antigravity-bridge plugin.
  Use when the user asks to have dsh handle a task, work inside a DSH workspace,
  continue a DSH Desktop session, or leverage DSH plugins (such as browser
  automation, workspace-isolated memory, literature tools, or ~/.dsh/skills/).
---

# Delegate Tasks to Local DeepSeek Harness (\`dsh-antigravity-bridge\`)

This machine has \`dsh-antigravity-bridge\` installed in **DeepSeek Harness Desktop** (\`${repoDir}\`). It exposes a user-only local socket/pipe (\`~/.dsh/antigravity-bridge/state.json\`) so you can create or resume native Desktop sessions in any DSH workspace—reusing the official DeepSeek channel, installed DSH plugins, and workspace-isolated memory—while appearing live in the DSH Desktop sidebar.

## CLI Entry Point

\`\`\`bash
CLI="${cliPath}"
\`\`\`

## Quick Procedure

1. **Check health, workspaces, and live models** (especially when looking for newly released models or diagnosing connectivity):
   \`\`\`bash
   "$CLI" doctor
   "$CLI" workspaces
   "$CLI" models
   \`\`\`
2. **Dispatch a task in a workspace** (defaults to official \`deepseek-account/deepseek-flash\`, \`effort=high\`, \`danger-full-access\` guarded by \`cc-safety-net\`; never overwrites the user's Desktop default model):
   - Routine work: \`--effort high\` (default)
   - Complex reasoning / audits / architecture: \`--effort max\`
   - Specific or newly launched official model: \`--model <model-id>\` (check \`"$CLI" models\` first)
   - Image inputs (screenshots, diagrams, UI mocks): repeatable \`--image /abs/path/to/file.png\`
   - Real-time tool & progress output on long tasks: \`--stream\`
   - One-off errand that should not clutter the sidebar: \`--auto-archive\`
   - Always pass a concise \`--title "[Antigravity] ..."\` for clarity in the DSH Desktop sidebar.
   \`\`\`bash
   "$CLI" run \\
     --workspace <workspace-name-or-path> \\
     --title "[Antigravity] Task summary" \\
     --effort high \\
     --stream \\
     --timeout 300 \\
     "Clear task instructions, deliverables, and constraints"
   \`\`\`
   For multi-line prompts, pipe via \`--stdin\`:
   \`\`\`bash
   "$CLI" run --workspace <workspace> --title "[Antigravity] Long task" --effort max --stdin <<'EOF'
   ...
   EOF
   \`\`\`
3. **Async execution, follow-ups, streaming, and sidebar hygiene**:
   \`\`\`bash
   "$CLI" run --workspace <workspace> --title "[Antigravity] Async task" --async --json "..."
   "$CLI" status <sessionId> --json
   "$CLI" stream <sessionId> --timeout 300
   "$CLI" wait <sessionId> --after-seq <beforeSeq> --timeout 300
   "$CLI" send <sessionId> --image /path/to/img.png "Follow-up instructions"
   "$CLI" history <sessionId> --limit 20
   "$CLI" archive <sessionId>
   "$CLI" unarchive <sessionId>
   "$CLI" pin <sessionId>
   "$CLI" cancel <sessionId>
   \`\`\`
4. **Handle \`input-required\` safely**:
   - If \`run\`, \`wait\`, or \`stream\` returns \`reason: "input-required"\`, inspect both \`pendingQuestions\` (e.g. \`ask_user_question\` / browser prompts) and \`pendingApprovals\` (e.g. \`approval/asked\` when using \`workspace-write\`).
   - Do **not** blindly approve sensitive web prompts, logins, file uploads, or restricted commands; report details to the user first, then reply via \`"$CLI" answer <sessionId> --call-id <callId> --answers-json '[...]'\` or let the user confirm in DSH Desktop.
5. **Verify before reporting back**:
   - Inspect \`replyText\` and any modified files in the target workspace before summarizing results to the user.
`;
}

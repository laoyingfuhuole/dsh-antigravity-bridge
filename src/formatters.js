/**
 * Helpers for formatting DSH workspace, session, message, approval, and
 * projection data into compact, predictable JSON structures for callers and CLI.
 */

export function resolveWorkspacePath(workspace, workspaceRegistry = undefined) {
  if (!workspace || typeof workspace !== "object") return null;
  if (typeof workspace.path === "string" && workspace.path.length > 0) {
    return workspace.path;
  }

  const envId = workspace.defaultEnvironmentId;
  const environments = workspaceRegistry?.environments;
  if (envId && environments) {
    if (typeof environments.mainDirectory === "function") {
      try {
        const mainDir = environments.mainDirectory(envId);
        if (typeof mainDir === "string" && mainDir.length > 0) return mainDir;
      } catch {
        // Fall through to environment snapshot inspection.
      }
    }
    if (typeof environments.get === "function") {
      try {
        const env = environments.get(envId);
        const dirResource = Array.isArray(env?.resources)
          ? env.resources.find((r) => r?.kind === "dir" && typeof r.path === "string")
          : null;
        if (dirResource?.path) return dirResource.path;
      } catch {
        // Ignore unavailable environment store.
      }
    }
  }

  return null;
}

export function serializeWorkspace(workspace, workspaceRegistry = undefined) {
  const sessionIds = Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : [];
  const path = resolveWorkspacePath(workspace, workspaceRegistry);
  return {
    workspaceId: String(workspace.id),
    title: workspace.title,
    path,
    ...(workspace.defaultEnvironmentId
      ? { defaultEnvironmentId: String(workspace.defaultEnvironmentId) }
      : {}),
    sessionCount: sessionIds.length,
    sessionIds,
    createdAt: workspace.createdAt ?? null,
    updatedAt: workspace.updatedAt ?? null,
  };
}

export function extractSessionTitle(item, projections = null) {
  if (typeof item?.title === "string" && item.title.length > 0) {
    return item.title;
  }
  const itemValues = item?.projections?.values;
  if (typeof itemValues?.title === "string" && itemValues.title.length > 0) {
    return itemValues.title;
  }
  if (typeof itemValues?.sessionTitle?.title === "string" && itemValues.sessionTitle.title.length > 0) {
    return itemValues.sessionTitle.title;
  }
  const projValues = projections?.values;
  if (typeof projValues?.title === "string" && projValues.title.length > 0) {
    return projValues.title;
  }
  if (typeof projValues?.sessionTitle?.title === "string" && projValues.sessionTitle.title.length > 0) {
    return projValues.sessionTitle.title;
  }
  return null;
}

export function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "output_text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

export function countImagesInContent(content) {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const item of content) {
    if (item && typeof item === "object" && item.type === "image") count++;
  }
  return count;
}

export function extractReasoningFromContent(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if ((item.type === "thinking" || item.type === "reasoning") && typeof item.thinking === "string") {
      parts.push(item.thinking);
    } else if ((item.type === "thinking" || item.type === "reasoning") && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

export function extractToolCallsFromContent(content) {
  if (!Array.isArray(content)) return [];
  const tools = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "tool_use" || item.type === "tool-call" || item.type === "tool_call") {
      tools.push({
        id: item.id ?? item.callId ?? null,
        name: item.name ?? "unknown",
      });
    }
  }
  return tools;
}

function previewArguments(args) {
  if (args === undefined || args === null) return null;
  let text;
  if (typeof args === "string") {
    text = args;
  } else {
    try {
      text = JSON.stringify(args);
    } catch {
      text = String(args);
    }
  }
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length === 0) return null;
  return compact.length > 300 ? `${compact.slice(0, 300)}...` : compact;
}

export function formatEventRecord(record) {
  const event = record?.event ?? record;
  if (!event || typeof event !== "object") return null;

  const base = {
    seq: event.seq ?? null,
    type: event.type ?? "unknown",
    time: event.time ?? null,
  };

  if (event.type === "assistant/message") {
    const content = event.data?.content ?? event.data?.message?.content ?? [];
    const text = extractTextFromContent(content);
    const reasoning = extractReasoningFromContent(content);
    const toolCalls = extractToolCallsFromContent(content);
    return {
      ...base,
      role: "assistant",
      text,
      hasReasoning: reasoning.length > 0,
      reasoningLength: reasoning.length,
      toolCalls,
      stopReason: event.data?.stopReason ?? event.data?.finishReason ?? null,
    };
  }

  if (event.type === "user/message") {
    const content = event.data?.content ?? event.data?.message?.content ?? [];
    const imageCount = countImagesInContent(content);
    return {
      ...base,
      role: "user",
      sourceKind: event.data?.source?.kind ?? null,
      text: extractTextFromContent(content),
      ...(imageCount > 0 ? { imageCount } : {}),
    };
  }

  if (event.type === "tool/call") {
    const argumentsPreview = previewArguments(
      event.data?.arguments ?? event.data?.args ?? event.data?.input
    );
    return {
      ...base,
      role: "tool_call",
      callId: event.data?.callId ?? event.data?.id ?? null,
      name: event.data?.name ?? event.data?.toolName ?? null,
      ...(argumentsPreview ? { argumentsPreview } : {}),
    };
  }

  if (event.type === "tool/result") {
    const msg = event.data?.message;
    const rawContent = msg?.content ?? event.data?.content ?? event.data?.result;
    const rawResult =
      typeof rawContent === "string" ? rawContent : extractTextFromContent(rawContent);
    const callId =
      msg?.toolCallId ?? msg?.source?.callId ?? event.data?.toolCallId ?? event.data?.callId ?? event.data?.id ?? null;
    return {
      ...base,
      role: "tool_result",
      callId,
      name: msg?.toolName ?? msg?.name ?? event.data?.name ?? event.data?.toolName ?? null,
      isError: Boolean(msg?.isError ?? event.data?.isError ?? event.data?.error),
      preview: rawResult.slice(0, 400),
    };
  }

  if (event.type === "approval/asked") {
    return {
      ...base,
      role: "approval_asked",
      approvalId: event.data?.id ?? null,
      toolName: event.data?.toolName ?? null,
      callId: event.data?.callId ?? null,
      reason: event.data?.reason ?? null,
    };
  }

  if (event.type === "approval/decided") {
    return {
      ...base,
      role: "approval_decided",
      approvalId: event.data?.id ?? null,
      outcome: event.data?.outcome ?? null,
    };
  }

  if (event.type === "model/selection") {
    return {
      ...base,
      selection: event.data ?? null,
    };
  }

  if (event.type === "turn/start") {
    return {
      ...base,
      turn: event.data?.turn ?? null,
    };
  }

  if (event.type === "turn/end") {
    const reason = event.data?.reason ?? null;
    const error =
      event.data?.error ?? (reason && typeof reason === "object" ? reason.error ?? null : null);
    return {
      ...base,
      turn: event.data?.turn ?? null,
      reason,
      error,
    };
  }

  return base;
}

export function extractAssistantReplies(output) {
  const records = Array.isArray(output?.records) ? output.records : [];
  // StateController.wait / assistantOutput returns newest-first records.
  const formatted = records
    .map(formatEventRecord)
    .filter((entry) => entry !== null)
    .reverse();

  const nonEmptyTexts = formatted
    .map((m) => m.text)
    .filter((t) => typeof t === "string" && t.trim().length > 0);

  return {
    messages: formatted,
    replyText: nonEmptyTexts.length > 0 ? nonEmptyTexts[nonEmptyTexts.length - 1] : "",
    allAssistantText: nonEmptyTexts.join("\n\n"),
    truncated: Boolean(output?.truncated),
  };
}

export function extractPendingQuestions(projections) {
  const values = projections?.values;
  if (!values || typeof values !== "object") return [];
  const uq = values.userQuestions ?? values.user_questions ?? null;
  if (!uq || !Array.isArray(uq.active)) return [];
  return uq.active;
}

/**
 * Reconstructs currently unsettled approval requests from durable session events
 * (`approval/asked` without a matching `approval/decided`), enriched with tool
 * argument previews from matching `tool/call` events when available.
 */
export function extractPendingApprovals(records = []) {
  const toolCallsById = new Map();
  const pendingById = new Map();

  for (const record of records) {
    const event = record?.event ?? record;
    if (!event || typeof event !== "object") continue;

    if (event.type === "tool/call") {
      const callId = event.data?.callId ?? event.data?.id;
      if (callId) {
        toolCallsById.set(String(callId), {
          name: event.data?.name ?? event.data?.toolName ?? null,
          argumentsPreview: previewArguments(
            event.data?.arguments ?? event.data?.args ?? event.data?.input
          ),
        });
      }
    } else if (event.type === "approval/asked") {
      const id = event.data?.id ? String(event.data.id) : null;
      if (!id) continue;
      const callId = event.data?.callId ? String(event.data.callId) : null;
      const toolInfo = callId ? toolCallsById.get(callId) : null;
      pendingById.set(id, {
        id,
        seq: event.seq ?? null,
        time: event.time ?? null,
        toolName: event.data?.toolName ?? toolInfo?.name ?? null,
        callId,
        reason: event.data?.reason ?? null,
        argumentsPreview: toolInfo?.argumentsPreview ?? null,
      });
    } else if (event.type === "approval/decided") {
      const id = event.data?.id ? String(event.data.id) : null;
      if (id) pendingById.delete(id);
    }
  }

  return [...pendingById.values()];
}

/**
 * Helpers for formatting DSH workspace, session, message, and projection data
 * into compact, predictable JSON structures for callers and CLI output.
 */

export function serializeWorkspace(workspace) {
  const sessionIds = Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : [];
  return {
    workspaceId: String(workspace.id),
    title: workspace.title,
    path: workspace.path,
    sessionCount: sessionIds.length,
    sessionIds,
    createdAt: workspace.createdAt ?? null,
    updatedAt: workspace.updatedAt ?? null,
  };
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
    return {
      ...base,
      role: "user",
      sourceKind: event.data?.source?.kind ?? null,
      text: extractTextFromContent(content),
    };
  }

  if (event.type === "tool/call") {
    return {
      ...base,
      role: "tool_call",
      callId: event.data?.callId ?? event.data?.id ?? null,
      name: event.data?.name ?? event.data?.toolName ?? null,
    };
  }

  if (event.type === "tool/result") {
    const rawResult =
      typeof event.data?.content === "string"
        ? event.data.content
        : extractTextFromContent(event.data?.content ?? event.data?.result);
    return {
      ...base,
      role: "tool_result",
      callId: event.data?.callId ?? event.data?.id ?? null,
      name: event.data?.name ?? event.data?.toolName ?? null,
      isError: Boolean(event.data?.isError ?? event.data?.error),
      preview: rawResult.slice(0, 400),
    };
  }

  if (event.type === "model/selection") {
    return {
      ...base,
      selection: event.data ?? null,
    };
  }

  if (event.type === "turn/end") {
    return {
      ...base,
      reason: event.data?.reason ?? null,
      error: event.data?.error ?? null,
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

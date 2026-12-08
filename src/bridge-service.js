import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  extractAssistantReplies,
  extractPendingQuestions,
  formatEventRecord,
  serializeWorkspace,
} from "./formatters.js";
import {
  DEFAULT_MODEL_ID,
  DEFAULT_OFFICIAL_PROVIDER_CANDIDATES,
  DEFAULT_REASONING_EFFORT,
  listAvailableModels,
  resolveOfficialModelSelection,
} from "./model-resolver.js";
import {
  DEFAULT_PERMISSION_PRESET,
  applySessionPermissionPreset,
  locatePermissionServices,
} from "./permissions.js";

export class BridgeHttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = "BridgeHttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function softGet(ctxLike, key) {
  if (!ctxLike) return undefined;
  if (typeof ctxLike.get === "function") {
    try {
      return ctxLike.get(key);
    } catch {
      return undefined;
    }
  }
  return ctxLike[key];
}

async function canonicalizePath(inputPath) {
  const abs = resolve(inputPath);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

function sleep(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(signal.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class AntigravityBridgeService {
  constructor(ctx, config = {}) {
    this.ctx = ctx;
    this.startedAt = new Date().toISOString();
    this.pluginVersion = config.pluginVersion ?? "0.1.0";
    this.defaults = {
      provider: config.defaultProvider ?? DEFAULT_OFFICIAL_PROVIDER_CANDIDATES[0],
      model: config.defaultModel ?? DEFAULT_MODEL_ID,
      reasoningEffort: config.defaultReasoningEffort ?? DEFAULT_REASONING_EFFORT,
      permissionPreset: config.defaultPermissionPreset ?? DEFAULT_PERMISSION_PRESET,
    };
  }

  get logger() {
    return softGet(this.ctx, "logger") ?? console;
  }

  async health() {
    const workspaces = this.ctx.workspaceRegistry.list();
    const liveAgents = typeof this.ctx.agents.list === "function" ? this.ctx.agents.list() : [];
    const { providers, models, errors } = await listAvailableModels(this.ctx.llm, {});

    return {
      ok: true,
      plugin: "dsh-antigravity-bridge",
      pluginVersion: this.pluginVersion,
      pid: process.pid,
      startedAt: this.startedAt,
      defaults: { ...this.defaults },
      workspaceCount: workspaces.length,
      liveAgentCount: liveAgents.length,
      officialProviders: providers,
      officialModels: models.map((m) => ({
        provider: m.provider,
        id: m.id,
        name: m.name,
        reasoningEfforts: m.reasoningEfforts?.map((e) => e.id) ?? null,
      })),
      modelErrors: errors.length > 0 ? errors : undefined,
    };
  }

  listWorkspaces() {
    const items = this.ctx.workspaceRegistry.list().map(serializeWorkspace);
    return {
      items,
      archivedSessionIds: [...(this.ctx.workspaceRegistry.archivedSessionIds ?? [])],
      pinnedSessionIds: [...(this.ctx.workspaceRegistry.pinnedSessionIds ?? [])],
    };
  }

  async resolveWorkspace(workspaceRef, options = {}) {
    if (typeof workspaceRef !== "string" || workspaceRef.trim().length === 0) {
      throw new BridgeHttpError(
        400,
        "bridge/bad-request",
        "workspace is required (pass workspaceId, workspace title, or absolute path)"
      );
    }

    const query = workspaceRef.trim();
    const workspaces = this.ctx.workspaceRegistry.list();

    // 1. Exact workspaceId match
    const byId = workspaces.find((ws) => String(ws.id) === query);
    if (byId) return byId;

    // 2. Exact title match (case-sensitive then case-insensitive)
    const byExactTitle = workspaces.find((ws) => ws.title === query);
    if (byExactTitle) return byExactTitle;

    const lower = query.toLowerCase();
    const byLowerTitle = workspaces.find((ws) => String(ws.title ?? "").toLowerCase() === lower);
    if (byLowerTitle) return byLowerTitle;

    // 3. Canonical path match
    if (query.startsWith("/") || query.startsWith("~") || query.includes("/")) {
      const normalized = await canonicalizePath(query);
      if (typeof this.ctx.workspaceRegistry.resolveByPath === "function") {
        const resolved = await this.ctx.workspaceRegistry.resolveByPath(normalized);
        if (resolved) return resolved;
      }
      const byPath = workspaces.find((ws) => ws.path === normalized || ws.path === query);
      if (byPath) return byPath;

      if (options.createIfMissing === true && typeof this.ctx.workspaceRegistry.create === "function") {
        return await this.ctx.workspaceRegistry.create(normalized, options.workspaceTitle);
      }
    }

    const known = workspaces.map((ws) => `${ws.title} (${ws.path})`).join(", ");
    throw new BridgeHttpError(
      404,
      "bridge/workspace-not-found",
      `Workspace "${query}" not found. Registered workspaces: ${known || "(none)"}`,
      { query, workspaces: workspaces.map((ws) => ({ id: String(ws.id), title: ws.title, path: ws.path })) }
    );
  }

  async listModels(options = {}) {
    return await listAvailableModels(this.ctx.llm, options);
  }

  async listSessions(options = {}, signal = new AbortController().signal) {
    const includeArchived = Boolean(options.includeArchived);
    const limit =
      Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 30;

    let workspace = null;
    if (typeof options.workspace === "string" && options.workspace.trim().length > 0) {
      workspace = await this.resolveWorkspace(options.workspace);
    }

    const archivedSet = new Set(
      (this.ctx.workspaceRegistry.archivedSessionIds ?? []).map(String)
    );
    const pinnedSet = new Set(
      (this.ctx.workspaceRegistry.pinnedSessionIds ?? []).map(String)
    );

    const workspaceBySessionId = new Map();
    for (const ws of this.ctx.workspaceRegistry.list()) {
      for (const sid of ws.sessionIds ?? []) {
        workspaceBySessionId.set(String(sid), ws);
      }
    }

    let rawItems = [];
    const controller = this.ctx.sessionController;
    if (controller?.listState && typeof controller.listState.list === "function") {
      rawItems = await controller.listState.list(signal);
    } else if (typeof controller?.list === "function") {
      const res = await controller.list({}, signal);
      rawItems = res?.items ?? [];
    }

    const items = [];
    for (const item of rawItems) {
      const sid = String(item.sessionId ?? item.id ?? "");
      if (!sid) continue;
      const archived = archivedSet.has(sid);
      if (!includeArchived && archived) continue;

      const ws = workspaceBySessionId.get(sid) ?? null;
      if (workspace && (!ws || String(ws.id) !== String(workspace.id))) {
        continue;
      }

      const liveAgent = this.ctx.agents.get(sid);
      items.push({
        sessionId: sid,
        title: item.title ?? null,
        workspaceId: ws ? String(ws.id) : null,
        workspaceTitle: ws?.title ?? null,
        cwd: item.cwd ?? ws?.path ?? null,
        active: liveAgent !== undefined,
        running: liveAgent?.status === "running",
        pinned: pinnedSet.has(sid),
        archived,
        updatedAt: item.updatedAt ?? item.lastActivityAt ?? null,
        createdAt: item.createdAt ?? null,
      });

      if (items.length >= limit) break;
    }

    return {
      workspace: workspace ? serializeWorkspace(workspace) : null,
      count: items.length,
      items,
    };
  }

  async resolveLiveAgent(sessionId) {
    const controller = this.ctx.sessionController;
    const found = await controller.resolveAgent(sessionId);
    if (found && "error" in found && found.error) {
      const err = found.error;
      const code = err.code ?? "session/resolve-failed";
      const status = code === "session/not-found" ? 404 : 409;
      throw new BridgeHttpError(status, code, err.message ?? String(err));
    }
    const agent = found?.agent ?? found;
    if (!agent) {
      throw new BridgeHttpError(404, "session/not-found", `Session "${sessionId}" not found`);
    }
    return agent;
  }

  async configureAgentSession(agent, options = {}, isNewSession = false) {
    const warnings = [];
    let appliedModel = null;
    let appliedPermission = null;

    const shouldApplyModel =
      isNewSession ||
      options.provider !== undefined ||
      options.model !== undefined ||
      options.reasoningEffort !== undefined;

    if (shouldApplyModel) {
      const resolved = await resolveOfficialModelSelection(
        this.ctx.llm,
        {
          provider: options.provider,
          model: options.model,
          reasoningEffort: options.reasoningEffort,
        },
        this.defaults
      );
      if (resolved.warning) warnings.push(resolved.warning);

      // Select model directly on this session's AgentModel so we NEVER mutate
      // the user's Desktop default model selection (ctx.agentDefaultModel).
      agent.model.select(resolved.selection);
      appliedModel = resolved.selection;
    } else if (typeof agent.model?.current === "function") {
      appliedModel = agent.model.current() ?? null;
    }

    const shouldApplyPermission = isNewSession || options.permissionPreset !== undefined;
    if (shouldApplyPermission) {
      const preset = options.permissionPreset ?? this.defaults.permissionPreset;
      const permResult = applySessionPermissionPreset(this.ctx, agent, preset);
      if (!permResult.applied && permResult.reason) {
        warnings.push(`permissionPreset: ${permResult.reason}`);
      }
      appliedPermission = permResult;
    } else {
      const { permissionPresets } = locatePermissionServices(this.ctx, agent);
      if (permissionPresets && typeof permissionPresets.current === "function") {
        appliedPermission = {
          applied: false,
          preset: permissionPresets.current(agent.session),
        };
      }
    }

    return { appliedModel, appliedPermission, warnings };
  }

  async createSession(options = {}) {
    const workspace = await this.resolveWorkspace(options.workspace, {
      createIfMissing: options.createWorkspaceIfMissing === true,
      workspaceTitle: options.workspaceTitle,
    });

    const controller = this.ctx.sessionController;
    const created = await controller.commands.create({
      workspaceId: workspace.id,
      ...(options.agentPreset ? { agentPreset: options.agentPreset } : {}),
    });

    const sessionId = String(created.sessionId);
    const agent = await this.resolveLiveAgent(sessionId);

    const { appliedModel, appliedPermission, warnings } = await this.configureAgentSession(
      agent,
      options,
      true
    );

    let title = null;
    if (typeof options.title === "string" && options.title.trim().length > 0) {
      try {
        const renamed = await controller.commands.rename({
          sessionId,
          title: options.title.trim(),
        });
        title = renamed?.title ?? options.title.trim();
      } catch (error) {
        warnings.push(
          `rename failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    return {
      sessionId,
      agentPreset: created.agentPreset ?? null,
      title,
      workspace: serializeWorkspace(workspace),
      model: appliedModel,
      permission: appliedPermission,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  async getSessionState(sessionId, signal = new AbortController().signal) {
    const controller = this.ctx.sessionController;
    const state = await controller.stateController.state({ sessionId }, signal);
    let projections = null;
    try {
      projections = await controller.historyController.projections({ sessionId }, signal);
    } catch {
      projections = null;
    }

    const liveAgent = this.ctx.agents.get(sessionId);
    const currentModel =
      typeof liveAgent?.model?.current === "function" ? liveAgent.model.current() : null;

    let permissionPreset = null;
    if (liveAgent) {
      const { permissionPresets } = locatePermissionServices(this.ctx, liveAgent);
      if (permissionPresets && typeof permissionPresets.current === "function") {
        try {
          permissionPreset = permissionPresets.current(liveAgent.session);
        } catch {
          permissionPreset = null;
        }
      }
    }

    const workspace =
      this.ctx.workspaceRegistry
        .list()
        .find((ws) => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) ?? null;

    const pendingQuestions = extractPendingQuestions(projections);

    return {
      sessionId,
      workspace: workspace ? { workspaceId: String(workspace.id), title: workspace.title, path: workspace.path } : null,
      title: projections?.values?.sessionTitle?.title ?? projections?.values?.title ?? null,
      model: currentModel,
      permissionPreset,
      state,
      pendingQuestions,
    };
  }

  async waitSession(sessionId, options = {}, signal = new AbortController().signal) {
    const controller = this.ctx.sessionController;
    const timeoutMs =
      Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(options.timeoutMs, 3_600_000)
        : 300_000;
    const maxMessages =
      Number.isInteger(options.maxMessages) && options.maxMessages > 0
        ? Math.min(options.maxMessages, 200)
        : 50;
    const afterSeq =
      Number.isInteger(options.afterSeq) && options.afterSeq >= -1 ? options.afterSeq : -1;

    const startedAt = Date.now();
    const waitResult = await controller.stateController.wait(
      {
        sessionId,
        timeoutMs,
        afterSeq,
        maxMessages,
      },
      signal
    );

    const extracted = extractAssistantReplies(waitResult.output);

    let pendingQuestions = [];
    if (waitResult.reason === "input-required") {
      try {
        const projections = await controller.historyController.projections({ sessionId }, signal);
        pendingQuestions = extractPendingQuestions(projections);
      } catch {
        pendingQuestions = [];
      }
    }

    return {
      sessionId,
      reason: waitResult.reason,
      durationMs: Date.now() - startedAt,
      state: waitResult.state,
      replyText: extracted.replyText,
      allAssistantText: extracted.allAssistantText,
      messages: extracted.messages,
      truncated: extracted.truncated,
      pendingQuestions,
    };
  }

  async promptSession(sessionId, options = {}, signal = new AbortController().signal) {
    const text = typeof options.text === "string" ? options.text : "";
    if (text.trim().length === 0) {
      throw new BridgeHttpError(400, "bridge/bad-request", "text must be a non-empty string");
    }

    const controller = this.ctx.sessionController;
    const agent = await this.resolveLiveAgent(sessionId);

    const { appliedModel, appliedPermission, warnings } = await this.configureAgentSession(
      agent,
      options,
      false
    );

    const preState = await controller.stateController.state({ sessionId }, signal);
    const beforeSeq = preState.cursor;

    const requestId =
      typeof options.requestId === "string" && options.requestId.trim().length > 0
        ? options.requestId.trim()
        : `ag-${randomUUID()}`;
    const mode = options.mode === "steer" ? "steer" : "queue";

    const ack = await controller.commands.prompt(
      {
        sessionId,
        requestId,
        content: [{ type: "text", text }],
        mode,
      },
      {
        kind: "user",
        rpcId: requestId,
      }
    );

    const shouldWait = options.wait !== false;
    if (!shouldWait) {
      return {
        sessionId,
        accepted: Boolean(ack?.accepted ?? true),
        requestId,
        beforeSeq,
        mode,
        model: appliedModel,
        permission: appliedPermission,
        warnings: warnings.length > 0 ? warnings : undefined,
      };
    }

    const totalTimeoutMs =
      Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(options.timeoutMs, 3_600_000)
        : 300_000;
    const deadlineMs = Date.now() + totalTimeoutMs;

    // Guard against the tiny microtask gap between prompt admission and turn start.
    let result;
    for (let attempt = 0; attempt < 15; attempt++) {
      const remainingMs = Math.max(1000, deadlineMs - Date.now());
      result = await this.waitSession(
        sessionId,
        {
          afterSeq: beforeSeq,
          timeoutMs: remainingMs,
          maxMessages: options.maxMessages,
        },
        signal
      );

      const hasWorkQueuedOrUnstarted =
        result.reason === "idle" &&
        result.messages.length === 0 &&
        result.state.cursor <= beforeSeq &&
        Date.now() < deadlineMs;

      if (!hasWorkQueuedOrUnstarted) break;
      await sleep(50, signal);
    }

    return {
      ...result,
      accepted: Boolean(ack?.accepted ?? true),
      requestId,
      beforeSeq,
      model: appliedModel,
      permission: appliedPermission,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  async runTask(options = {}, signal = new AbortController().signal) {
    let sessionId =
      typeof options.sessionId === "string" && options.sessionId.trim().length > 0
        ? options.sessionId.trim()
        : null;
    let createdInfo = null;

    if (!sessionId) {
      createdInfo = await this.createSession({
        workspace: options.workspace,
        title: options.title,
        provider: options.provider,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        permissionPreset: options.permissionPreset,
        agentPreset: options.agentPreset,
        createWorkspaceIfMissing: options.createWorkspaceIfMissing,
        workspaceTitle: options.workspaceTitle,
      });
      sessionId = createdInfo.sessionId;
    }

    const promptResult = await this.promptSession(
      sessionId,
      {
        text: options.text,
        mode: options.mode,
        wait: options.wait,
        timeoutMs: options.timeoutMs,
        maxMessages: options.maxMessages,
        requestId: options.requestId,
        // Avoid re-applying model/permission twice when we just created the session.
        ...(createdInfo
          ? {}
          : {
              provider: options.provider,
              model: options.model,
              reasoningEffort: options.reasoningEffort,
              permissionPreset: options.permissionPreset,
            }),
      },
      signal
    );

    return {
      ...promptResult,
      created: createdInfo !== null,
      workspace: createdInfo?.workspace ?? undefined,
      title: createdInfo?.title ?? undefined,
      warnings:
        [...(createdInfo?.warnings ?? []), ...(promptResult.warnings ?? [])].length > 0
          ? [...(createdInfo?.warnings ?? []), ...(promptResult.warnings ?? [])]
          : undefined,
    };
  }

  async getSessionHistory(sessionId, options = {}, signal = new AbortController().signal) {
    const controller = this.ctx.sessionController;
    const maxMessages =
      Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 30;
    const request = {
      address: { kind: "session", sessionId },
      maxMessages,
      ...(Number.isInteger(options.beforeSeq) && options.beforeSeq >= 0
        ? { beforeSeq: options.beforeSeq }
        : {}),
      ...(Number.isInteger(options.throughSeq) && options.throughSeq >= -1
        ? { throughSeq: options.throughSeq }
        : {}),
    };

    const page = await controller.historyController.events(request, signal);
    const records = (page.records ?? []).map(formatEventRecord).filter(Boolean);
    return {
      sessionId,
      cursor: page.cursor,
      hasMore: Boolean(page.hasMore),
      count: records.length,
      records,
    };
  }

  cancelSession(sessionId) {
    const result = this.ctx.sessionController.commands.cancel({ sessionId });
    return {
      sessionId,
      accepted: Boolean(result?.accepted ?? true),
    };
  }

  async renameSession(sessionId, title) {
    if (typeof title !== "string" || title.trim().length === 0) {
      throw new BridgeHttpError(400, "bridge/bad-request", "title must be a non-empty string");
    }
    const result = await this.ctx.sessionController.commands.rename({
      sessionId,
      title: title.trim(),
    });
    return {
      sessionId,
      title: result?.title ?? title.trim(),
      seq: result?.seq ?? null,
    };
  }

  async answerQuestion(sessionId, options = {}) {
    const callId = typeof options.callId === "string" ? options.callId.trim() : "";
    if (!callId) {
      throw new BridgeHttpError(400, "bridge/bad-request", "callId is required");
    }
    if (!Array.isArray(options.answers) || options.answers.length === 0) {
      throw new BridgeHttpError(400, "bridge/bad-request", "answers must be a non-empty array");
    }

    const agent = await this.resolveLiveAgent(sessionId);
    const userQuestions =
      softGet(agent.ctx, "userQuestions") ?? softGet(this.ctx, "userQuestions");
    if (!userQuestions) {
      throw new BridgeHttpError(
        501,
        "bridge/user-questions-unavailable",
        "userQuestions service is not mounted"
      );
    }

    if (typeof userQuestions.answer === "function") {
      const accepted = await userQuestions.answer(agent, callId, { answers: options.answers });
      return { sessionId, callId, accepted: Boolean(accepted) };
    }
    if (typeof userQuestions.submit === "function") {
      const accepted = await userQuestions.submit(agent, callId, { answers: options.answers });
      return { sessionId, callId, accepted: Boolean(accepted) };
    }

    throw new BridgeHttpError(
      501,
      "bridge/user-questions-unsupported",
      "userQuestions service does not expose answer() or submit()"
    );
  }
}

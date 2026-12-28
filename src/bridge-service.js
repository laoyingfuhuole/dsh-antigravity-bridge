import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveImageParts } from "./attachments.js";
import {
  extractAssistantReplies,
  extractPendingApprovals,
  extractPendingQuestions,
  extractSessionTitle,
  formatEventRecord,
  resolveWorkspacePath,
  serializeWorkspace,
} from "./formatters.js";
import {
  DEFAULT_MODEL_ID,
  DEFAULT_OFFICIAL_PROVIDER_CANDIDATES,
  DEFAULT_REASONING_EFFORT,
  listAvailableModels,
  resolveOfficialModelSelection,
} from "./model-resolver.js";
import { resolveDesktopProfilePackagePath } from "./paths.js";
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

async function detectSafetyNetEnabled(ctx) {
  // 1. Check live Cordis loader entries if available.
  const loader = softGet(ctx, "loader");
  if (loader && typeof loader.entries === "function") {
    try {
      for (const entry of loader.entries()) {
        const id = String(entry?.options?.id ?? entry?.id ?? "");
        const name = String(entry?.options?.name ?? entry?.name ?? "");
        if (id.includes("cc-safety-net") || name.includes("cc-safety-net")) {
          if (entry?.options?.disabled === true || entry?.disabled === true) return false;
          return true;
        }
      }
    } catch {
      // Fallback to inspecting desktop profile manifest below.
    }
  }

  // 2. Fallback: inspect desktop profile package.json bundles.
  try {
    const pkgPath = resolveDesktopProfilePackagePath();
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    const bundles = pkg?.dsh?.profile?.bundles;
    if (Array.isArray(bundles)) {
      return bundles.includes("cc-safety-net");
    }
  } catch {
    // Unknown in isolated or test environments.
  }

  return null;
}

export class AntigravityBridgeService {
  constructor(ctx, config = {}) {
    this.ctx = ctx;
    this.startedAt = new Date().toISOString();
    this.pluginVersion = config.pluginVersion ?? "0.3.0";
    this.transport = config.transport ?? (process.platform === "win32" ? "named-pipe" : "unix-socket");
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
    const safetyNetEnabled = await detectSafetyNetEnabled(this.ctx);

    return {
      ok: true,
      plugin: "dsh-antigravity-bridge",
      pluginVersion: this.pluginVersion,
      pid: process.pid,
      platform: process.platform,
      transport: this.transport,
      startedAt: this.startedAt,
      defaults: { ...this.defaults },
      workspaceCount: workspaces.length,
      liveAgentCount: liveAgents.length,
      safetyNetEnabled,
      officialProviders: providers,
      officialModels: models.map((m) => ({
        provider: m.provider,
        id: m.id,
        name: m.name,
        inputModalities: m.inputModalities ?? null,
        reasoningEfforts: m.reasoningEfforts?.map((e) => e.id) ?? null,
      })),
      modelErrors: errors.length > 0 ? errors : undefined,
    };
  }

  listWorkspaces() {
    const items = this.ctx.workspaceRegistry
      .list()
      .map((ws) => serializeWorkspace(ws, this.ctx.workspaceRegistry));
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
    const registry = this.ctx.workspaceRegistry;
    const workspaces = registry.list();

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
    if (
      query.startsWith("/") ||
      query.startsWith("~") ||
      query.includes("/") ||
      query.includes("\\") ||
      /^[a-zA-Z]:/.test(query)
    ) {
      const normalized = await canonicalizePath(query);
      if (typeof registry.resolveByPath === "function") {
        try {
          const resolved = await registry.resolveByPath(normalized);
          if (resolved) return resolved;
        } catch {
          // DSH 0.4+ rejects during realpath when the directory does not exist yet.
        }
      }
      if (typeof registry.findByMainDirectory === "function") {
        try {
          const matches = await registry.findByMainDirectory(normalized);
          if (Array.isArray(matches) && matches.length > 0) return matches[0];
        } catch {
          // Ignore missing directory lookup errors and fall back to registered list scan.
        }
      }
      const byPath = workspaces.find((ws) => {
        const wsPath = resolveWorkspacePath(ws, registry);
        return wsPath === normalized || wsPath === query;
      });
      if (byPath) return byPath;

      if (options.createIfMissing === true && typeof registry.create === "function") {
        return await registry.create(normalized, options.workspaceTitle);
      }
    }

    const known = workspaces
      .map((ws) => `${ws.title} (${resolveWorkspacePath(ws, registry) ?? "unknown"})`)
      .join(", ");
    throw new BridgeHttpError(
      404,
      "bridge/workspace-not-found",
      `Workspace "${query}" not found. Registered workspaces: ${known || "(none)"}`,
      {
        query,
        workspaces: workspaces.map((ws) => ({
          id: String(ws.id),
          title: ws.title,
          path: resolveWorkspacePath(ws, registry),
        })),
      }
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
    if (typeof controller?.list === "function") {
      const res = await controller.list({}, signal);
      rawItems = res?.items ?? [];
    } else if (controller?.listState && typeof controller.listState.list === "function") {
      rawItems = await controller.listState.list(signal);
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
        title: extractSessionTitle(item),
        workspaceId: ws ? String(ws.id) : null,
        workspaceTitle: ws?.title ?? null,
        cwd: item.cwd ?? resolveWorkspacePath(ws, this.ctx.workspaceRegistry),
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
      workspace: workspace ? serializeWorkspace(workspace, this.ctx.workspaceRegistry) : null,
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
    const createRequest = {
      workspaceId: workspace.id,
      ...(options.agentPreset ? { agentPreset: options.agentPreset } : {}),
    };
    const created =
      typeof controller.create === "function"
        ? await controller.create(createRequest)
        : await controller.commands.create(createRequest);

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
        const renameRequest = {
          sessionId,
          title: options.title.trim(),
        };
        const renamed =
          typeof controller.rename === "function"
            ? await controller.rename(renameRequest)
            : await controller.commands.rename(renameRequest);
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
      workspace: serializeWorkspace(workspace, this.ctx.workspaceRegistry),
      model: appliedModel,
      permission: appliedPermission,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  async readPendingApprovals(sessionId, signal) {
    try {
      const controller = this.ctx.sessionController;
      const req = { address: { kind: "session", sessionId }, maxMessages: 80 };
      const page =
        typeof controller.events === "function"
          ? await controller.events(req, signal)
          : await controller.historyController.events(req, signal);
      return extractPendingApprovals(page?.records ?? []);
    } catch {
      return [];
    }
  }

  subscribeSessionEvents(sessionId, afterSeq, emit) {
    if (typeof this.ctx.on !== "function" || typeof emit !== "function") {
      return () => {};
    }

    const disposes = [];
    const seenSeqs = new Set();
    const toolNameByCallId = new Map();

    try {
      const offEvent = this.ctx.on(
        "session/event",
        (session, event) => {
          if (!session || String(session.id) !== sessionId) return;
          if (typeof event?.seq === "number") {
            if (event.seq <= afterSeq || seenSeqs.has(event.seq)) return;
            seenSeqs.add(event.seq);
          }
          const formatted = formatEventRecord(event);
          if (formatted) {
            if (formatted.role === "tool_call" && formatted.callId && formatted.name) {
              toolNameByCallId.set(String(formatted.callId), formatted.name);
            } else if (formatted.role === "tool_result" && !formatted.name && formatted.callId) {
              formatted.name = toolNameByCallId.get(String(formatted.callId)) ?? null;
            }
            emit({ type: "event", sessionId, event: formatted });
          }
        },
        { global: true }
      );
      if (typeof offEvent === "function") disposes.push(offEvent);

      const offStatus = this.ctx.on(
        "agent/status",
        ({ agent, status }) => {
          if (!agent || String(agent.id) !== sessionId) return;
          emit({ type: "status", sessionId, status, running: status === "running" });
        },
        { global: true }
      );
      if (typeof offStatus === "function") disposes.push(offStatus);
    } catch {
      // Ignore if host context does not support global event subscriptions.
    }

    return () => {
      for (const dispose of disposes.splice(0).reverse()) {
        try {
          dispose();
        } catch {
          // Ignore cleanup errors.
        }
      }
    };
  }

  async getSessionState(sessionId, signal = new AbortController().signal) {
    const controller = this.ctx.sessionController;
    const state =
      typeof controller.state === "function"
        ? await controller.state({ sessionId }, signal)
        : await controller.stateController.state({ sessionId }, signal);
    let projections = null;
    try {
      projections =
        typeof controller.projections === "function"
          ? await controller.projections({ sessionId }, signal)
          : await controller.historyController.projections({ sessionId }, signal);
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

    const registry = this.ctx.workspaceRegistry;
    const workspace =
      (typeof registry.resolveBySession === "function"
        ? registry.resolveBySession(sessionId)
        : undefined) ??
      registry
        .list()
        .find((ws) => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) ??
      null;

    const archived = (registry.archivedSessionIds ?? []).includes(sessionId);
    const pinned = (registry.pinnedSessionIds ?? []).includes(sessionId);
    const pendingQuestions = extractPendingQuestions(projections);
    const pendingApprovals = await this.readPendingApprovals(sessionId, signal);

    return {
      sessionId,
      workspace: workspace
        ? {
            workspaceId: String(workspace.id),
            title: workspace.title,
            path: resolveWorkspacePath(workspace, registry),
          }
        : null,
      title: extractSessionTitle(null, projections),
      archived,
      pinned,
      model: currentModel,
      permissionPreset,
      state,
      pendingQuestions,
      pendingApprovals,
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
    const waitRequest = {
      sessionId,
      timeoutMs,
      afterSeq,
      maxMessages,
    };
    const waitResult =
      typeof controller.wait === "function"
        ? await controller.wait(waitRequest, signal)
        : await controller.stateController.wait(waitRequest, signal);

    const extracted = extractAssistantReplies(waitResult.output);

    let pendingQuestions = [];
    let pendingApprovals = [];
    if (
      waitResult.reason === "input-required" ||
      (Array.isArray(waitResult.state?.pendingInput) && waitResult.state.pendingInput.length > 0)
    ) {
      try {
        const projections =
          typeof controller.projections === "function"
            ? await controller.projections({ sessionId }, signal)
            : await controller.historyController.projections({ sessionId }, signal);
        pendingQuestions = extractPendingQuestions(projections);
      } catch {
        pendingQuestions = [];
      }
      pendingApprovals = await this.readPendingApprovals(sessionId, signal);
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
      pendingApprovals,
    };
  }

  async streamSession(sessionId, options = {}, emit, signal = new AbortController().signal) {
    const initial = await this.getSessionState(sessionId, signal);
    const afterSeq =
      Number.isInteger(options.afterSeq) && options.afterSeq >= -1
        ? options.afterSeq
        : initial.state.cursor;

    emit({
      type: "state",
      sessionId,
      workspace: initial.workspace,
      title: initial.title,
      model: initial.model,
      permissionPreset: initial.permissionPreset,
      state: initial.state,
      pendingQuestions: initial.pendingQuestions,
      pendingApprovals: initial.pendingApprovals,
    });

    const unsubscribe = this.subscribeSessionEvents(sessionId, afterSeq, emit);
    try {
      const done = await this.waitSession(
        sessionId,
        {
          afterSeq,
          timeoutMs: options.timeoutMs,
          maxMessages: options.maxMessages,
        },
        signal
      );
      emit({ type: "done", ...done });
      return done;
    } finally {
      unsubscribe();
    }
  }

  async promptSession(sessionId, options = {}, signal = new AbortController().signal) {
    const text = typeof options.text === "string" ? options.text : "";
    let imageParts = [];
    if (Array.isArray(options.images) && options.images.length > 0) {
      try {
        imageParts = await resolveImageParts(options.images);
      } catch (error) {
        throw new BridgeHttpError(
          400,
          "bridge/invalid-image",
          error instanceof Error ? error.message : String(error)
        );
      }
    }

    if (text.trim().length === 0 && imageParts.length === 0) {
      throw new BridgeHttpError(
        400,
        "bridge/bad-request",
        "prompt requires non-empty text or at least one image"
      );
    }

    const content = [
      ...(text.trim().length > 0 ? [{ type: "text", text }] : []),
      ...imageParts,
    ];

    const controller = this.ctx.sessionController;
    const agent = await this.resolveLiveAgent(sessionId);

    const { appliedModel, appliedPermission, warnings } = await this.configureAgentSession(
      agent,
      options,
      false
    );

    const preState =
      typeof controller.state === "function"
        ? await controller.state({ sessionId }, signal)
        : await controller.stateController.state({ sessionId }, signal);
    const beforeSeq = preState.cursor;

    const requestId =
      typeof options.requestId === "string" && options.requestId.trim().length > 0
        ? options.requestId.trim()
        : `ag-${randomUUID()}`;
    const mode = options.mode === "steer" ? "steer" : "queue";

    const shouldWait = options.wait !== false;
    const unsubscribe =
      shouldWait && typeof options.onEvent === "function"
        ? this.subscribeSessionEvents(sessionId, beforeSeq, options.onEvent)
        : () => {};

    try {
      const promptRequest = {
        sessionId,
        requestId,
        content,
        mode,
      };
      const ack =
        typeof controller.prompt === "function"
          ? await controller.prompt(promptRequest, signal)
          : await controller.commands.prompt(promptRequest, {
              kind: "user",
              rpcId: requestId,
            });

      if (typeof options.onEvent === "function") {
        options.onEvent({
          type: "started",
          sessionId,
          requestId,
          beforeSeq,
          mode,
          imageCount: imageParts.length,
          model: appliedModel,
          permission: appliedPermission,
          warnings: warnings.length > 0 ? warnings : undefined,
        });
      }

      if (!shouldWait) {
        return {
          sessionId,
          accepted: Boolean(ack?.accepted ?? true),
          requestId,
          beforeSeq,
          mode,
          imageCount: imageParts.length,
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
        imageCount: imageParts.length,
        model: appliedModel,
        permission: appliedPermission,
        warnings: warnings.length > 0 ? warnings : undefined,
      };
    } finally {
      unsubscribe();
    }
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
        images: options.images,
        mode: options.mode,
        wait: options.wait,
        timeoutMs: options.timeoutMs,
        maxMessages: options.maxMessages,
        requestId: options.requestId,
        onEvent: options.onEvent,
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

    const warnings = [...(createdInfo?.warnings ?? []), ...(promptResult.warnings ?? [])];

    let archived = false;
    let archiveSkippedReason = undefined;
    if (options.autoArchive === true && options.wait !== false) {
      const cleanCompletion =
        promptResult.reason === "idle" &&
        (promptResult.pendingQuestions?.length ?? 0) === 0 &&
        (promptResult.pendingApprovals?.length ?? 0) === 0;
      if (cleanCompletion) {
        try {
          await this.archiveSession(sessionId, { stopActivity: false });
          archived = true;
        } catch (error) {
          archiveSkippedReason = error instanceof Error ? error.message : String(error);
          warnings.push(`autoArchive failed: ${archiveSkippedReason}`);
        }
      } else {
        archiveSkippedReason = `kept visible in sidebar because stopping reason was "${promptResult.reason}"`;
      }
    }

    return {
      ...promptResult,
      ...(createdInfo?.model ? { model: createdInfo.model } : {}),
      ...(createdInfo?.permission ? { permission: createdInfo.permission } : {}),
      created: createdInfo !== null,
      workspace: createdInfo?.workspace ?? undefined,
      title: createdInfo?.title ?? undefined,
      ...(options.autoArchive === true
        ? {
            archived,
            ...(archiveSkippedReason ? { archiveSkippedReason } : {}),
          }
        : {}),
      warnings: warnings.length > 0 ? warnings : undefined,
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

    const page =
      typeof controller.events === "function"
        ? await controller.events(request, signal)
        : await controller.historyController.events(request, signal);
    const toolNameByCallId = new Map();
    const records = (page.records ?? []).map(formatEventRecord).filter(Boolean);
    for (const rec of records) {
      if (rec.role === "tool_call" && rec.callId && rec.name) {
        toolNameByCallId.set(String(rec.callId), rec.name);
      } else if (rec.role === "tool_result" && !rec.name && rec.callId) {
        rec.name = toolNameByCallId.get(String(rec.callId)) ?? null;
      }
    }
    return {
      sessionId,
      cursor: page.cursor,
      hasMore: Boolean(page.hasMore),
      count: records.length,
      records,
    };
  }

  cancelSession(sessionId) {
    const controller = this.ctx.sessionController;
    const result =
      typeof controller.cancel === "function"
        ? controller.cancel({ sessionId })
        : controller.commands.cancel({ sessionId });
    return {
      sessionId,
      accepted: Boolean(result?.accepted ?? true),
    };
  }

  async renameSession(sessionId, title) {
    if (typeof title !== "string" || title.trim().length === 0) {
      throw new BridgeHttpError(400, "bridge/bad-request", "title must be a non-empty string");
    }
    const controller = this.ctx.sessionController;
    const req = {
      sessionId,
      title: title.trim(),
    };
    const result =
      typeof controller.rename === "function"
        ? await controller.rename(req)
        : await controller.commands.rename(req);
    return {
      sessionId,
      title: result?.title ?? title.trim(),
      seq: result?.seq ?? null,
    };
  }

  async archiveSession(sessionId, options = {}) {
    if (typeof this.ctx.workspaceRegistry.archiveSession !== "function") {
      throw new BridgeHttpError(
        501,
        "bridge/archive-unsupported",
        "workspaceRegistry does not expose archiveSession()"
      );
    }
    await this.ctx.workspaceRegistry.archiveSession(
      sessionId,
      options.stopActivity === true ? { stopActivity: true } : {}
    );
    return {
      sessionId,
      archived: true,
      archivedSessionIds: [...(this.ctx.workspaceRegistry.archivedSessionIds ?? [])],
    };
  }

  async unarchiveSession(sessionId) {
    if (typeof this.ctx.workspaceRegistry.unarchiveSession !== "function") {
      throw new BridgeHttpError(
        501,
        "bridge/archive-unsupported",
        "workspaceRegistry does not expose unarchiveSession()"
      );
    }
    await this.ctx.workspaceRegistry.unarchiveSession(sessionId);
    return {
      sessionId,
      archived: false,
      archivedSessionIds: [...(this.ctx.workspaceRegistry.archivedSessionIds ?? [])],
    };
  }

  async pinSession(sessionId) {
    if (typeof this.ctx.workspaceRegistry.pinSession !== "function") {
      throw new BridgeHttpError(
        501,
        "bridge/pin-unsupported",
        "workspaceRegistry does not expose pinSession()"
      );
    }
    await this.ctx.workspaceRegistry.pinSession(sessionId);
    return {
      sessionId,
      pinned: true,
      pinnedSessionIds: [...(this.ctx.workspaceRegistry.pinnedSessionIds ?? [])],
    };
  }

  async unpinSession(sessionId) {
    if (typeof this.ctx.workspaceRegistry.unpinSession !== "function") {
      throw new BridgeHttpError(
        501,
        "bridge/pin-unsupported",
        "workspaceRegistry does not expose unpinSession()"
      );
    }
    await this.ctx.workspaceRegistry.unpinSession(sessionId);
    return {
      sessionId,
      pinned: false,
      pinnedSessionIds: [...(this.ctx.workspaceRegistry.pinnedSessionIds ?? [])],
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

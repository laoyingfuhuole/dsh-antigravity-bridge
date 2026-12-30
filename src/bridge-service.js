import { CLIENTS, WORKSPACE_POLICY, clientLabel, sessionTitle } from "./clients.js";
import { inspectTurn } from "./outcome.js";
import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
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
      const value = ctxLike.get(key);
      if (value !== undefined) return value;
    } catch {
      // Fall through to direct property access.
    }
  }
  return ctxLike[key];
}

function expandHome(inputPath) {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return resolve(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

async function canonicalizePath(inputPath) {
  const abs = resolve(expandHome(inputPath));
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

function hasPendingWorkQueue(queue) {
  return Array.isArray(queue) && queue.some((item) => item?.placement !== "context");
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
    this.admitting = new Set();
    this.startedAt = new Date().toISOString();
    this.pluginVersion = config.pluginVersion ?? "0.5.1";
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
      clients: Object.keys(CLIENTS),
      workspacePolicy: WORKSPACE_POLICY,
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

  workspaceSummary(workspace) {
    return {
      workspaceId: String(workspace.id),
      title: workspace.title,
      path: resolveWorkspacePath(workspace, this.ctx.workspaceRegistry),
    };
  }

  // Match real directory ancestors, never a title, a string prefix or the desktop host's cwd.
  async workspaceForDirectory(cwd) {
    if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0")) {
      throw new BridgeHttpError(400, "bridge/cwd-required", "An absolute caller working directory is required.");
    }
    let directory;
    try {
      directory = await realpath(cwd);
      if (!(await stat(directory)).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new BridgeHttpError(400, "bridge/invalid-cwd", "Caller directory is missing or unavailable.");
    }
    const registry = this.ctx.workspaceRegistry;
    const roots = await Promise.all(registry.list().map(async (ws) => {
      const path = resolveWorkspacePath(ws, registry);
      if (!path || !isAbsolute(path)) return null;
      // An unrelated stale registration must not prevent matching a live directory.
      const root = await realpath(path).catch(() => null);
      return root ? { root, ws } : null;
    }));
    for (let path = directory; ; path = dirname(path)) {
      const matches = roots.filter((entry) => entry?.root === path);
      if (matches.length > 1) {
        throw new BridgeHttpError(409, "bridge/ambiguous-workspace",
          `Multiple DSH workspaces share "${path}". Resolve the duplicate registration in DSH Desktop.`);
      }
      if (matches.length === 1) return matches[0].ws;
      if (dirname(path) === path) break;
    }
    throw new BridgeHttpError(404, "bridge/workspace-not-registered",
      `No registered DSH workspace contains "${directory}". No workspace was created.`);
  }

  async assertWorkspaceRef(workspace, ref) {
    if (ref === undefined) return;
    const requested = await this.resolveWorkspace(ref);
    if (String(requested.id) !== String(workspace.id)) {
      throw new BridgeHttpError(409, "bridge/workspace-mismatch",
        "The requested workspace does not match the caller's current DSH workspace.");
    }
  }

  async resolveWorkspace(workspaceRef) {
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

    const unique = (candidates) => {
      const distinct = [...new Map(candidates.map((ws) => [String(ws.id), ws])).values()];
      if (distinct.length > 1) {
        throw new BridgeHttpError(409, "bridge/ambiguous-workspace",
          `Multiple workspaces match "${query}". Pass a workspace ID: ${distinct.map(w => w.id).join(", ")}`,
          { workspaces: distinct.map((ws) => ({ id: String(ws.id), title: ws.title, path: resolveWorkspacePath(ws, registry) })) });
      }
      return distinct[0];
    };
    const lower = query.toLowerCase();
    const titles = workspaces.filter((ws) => String(ws.title ?? "").toLowerCase() === lower);

    if (query.startsWith("~") || query.includes("/") || query.includes("\\") || /^[a-zA-Z]:/.test(query)) {
      const normalized = await canonicalizePath(query);
      const candidates = workspaces.filter((ws) => {
        const path = resolveWorkspacePath(ws, registry);
        return path === normalized || path === query;
      });
      try {
        if (typeof registry.findByMainDirectory === "function") {
          const matches = await registry.findByMainDirectory(normalized);
          if (Array.isArray(matches)) candidates.push(...matches);
        } else if (typeof registry.resolveByPath === "function") {
          const resolved = await registry.resolveByPath(normalized);
          if (resolved) candidates.push(resolved);
        }
      } catch (error) {
        // DSH can reject a registered directory that currently does not exist.
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR" && !candidates.length) throw error;
      }
      const byPath = unique([...candidates, ...titles]);
      if (byPath) return byPath;
    }

    if (titles.length) return unique(titles);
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

  async assertSessionWorkingDirectory(sessionId, workspace, liveAgent, signal) {
    const agent = liveAgent ?? this.ctx.agents?.get?.(sessionId);
    const wdService =
      softGet(agent?.ctx, "workingDirectory") ?? softGet(this.ctx, "workingDirectory");
    const hasWdService = Boolean(wdService && typeof wdService.get === "function");

    let resolvedCwd;
    if (agent?.session && hasWdService) {
      try {
        if (typeof wdService.host === "function" && wdService.host(agent.session)) {
          throw new BridgeHttpError(
            409,
            "bridge/workspace-mismatch",
            `Session "${sessionId}" is targeting a non-local execution host outside workspace "${workspace.id}".`
          );
        }
        resolvedCwd = await wdService.get(agent.session);
      } catch (error) {
        if (error instanceof BridgeHttpError) throw error;
        throw new BridgeHttpError(
          409,
          "bridge/workspace-mismatch",
          `Could not verify the current working directory of session "${sessionId}".`
        );
      }
    } else {
      const controller = this.ctx.sessionController;
      const canReadProjections =
        typeof controller?.projections === "function" ||
        typeof controller?.historyController?.projections === "function";
      let projections = null;
      if (canReadProjections) {
        try {
          projections = await this.readProjections(sessionId, signal);
        } catch (error) {
          signal?.throwIfAborted?.();
          throw new BridgeHttpError(
            409,
            "bridge/workspace-mismatch",
            `Could not verify the current working directory of session "${sessionId}".`
          );
        }
      }

      const values = projections?.values;
      if (values && values.workingDirectoryHost) {
        throw new BridgeHttpError(
          409,
          "bridge/workspace-mismatch",
          `Session "${sessionId}" is targeting a non-local execution host outside workspace "${workspace.id}".`
        );
      }
      if (values && Object.hasOwn(values, "workingDirectory")) {
        resolvedCwd = values.workingDirectory;
      } else if (!hasWdService && typeof agent?.session?.header?.cwd === "string") {
        // Legacy hosts without a workingDirectory service or projection fall back to
        // the session header cwd, still verified strictly against registered roots below.
        resolvedCwd = agent.session.header.cwd;
      } else {
        resolvedCwd = null;
      }
    }

    if (typeof resolvedCwd !== "string" || !isAbsolute(resolvedCwd) || resolvedCwd.includes("\0")) {
      throw new BridgeHttpError(
        409,
        "bridge/workspace-mismatch",
        `Could not verify the current working directory of session "${sessionId}".`
      );
    }

    let cwdWorkspace;
    try {
      cwdWorkspace = await this.workspaceForDirectory(resolvedCwd);
    } catch (error) {
      throw new BridgeHttpError(
        409,
        "bridge/workspace-mismatch",
        `Session "${sessionId}" is currently working in "${resolvedCwd}", which does not belong to workspace "${workspace.id}".`,
        { sessionId, workingDirectory: resolvedCwd, causeCode: error?.code }
      );
    }

    if (String(cwdWorkspace.id) !== String(workspace.id)) {
      throw new BridgeHttpError(
        409,
        "bridge/workspace-mismatch",
        `Session "${sessionId}" is currently working in "${resolvedCwd}" (workspace "${cwdWorkspace.id}"), not workspace "${workspace.id}".`,
        { sessionId, workingDirectory: resolvedCwd, actualWorkspaceId: String(cwdWorkspace.id) }
      );
    }
  }

  async checkSessionWorkspace(sessionId, ref, signal = new AbortController().signal, liveAgent = undefined) {
    if (ref === undefined) return;
    const workspace = await this.resolveWorkspace(ref);
    const registry = this.ctx.workspaceRegistry;
    const owner = await registry.resolveBySession?.(sessionId);
    const belongs = owner ? String(owner.id) === String(workspace.id)
      : workspace.sessionIds?.some((id) => String(id) === sessionId);
    if (!belongs) {
      throw new BridgeHttpError(409, "bridge/workspace-mismatch",
        `Session "${sessionId}" does not belong to workspace "${workspace.id}"`);
    }
    await this.assertSessionWorkingDirectory(sessionId, workspace, liveAgent, signal);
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

  async configureAgentSession(agent, options = {}, isNewSession = false, preResolvedModel = null) {
    const warnings = [];
    let appliedModel = null;
    let appliedPermission = null;

    const shouldApplyModel =
      isNewSession ||
      options.provider !== undefined ||
      options.model !== undefined ||
      options.reasoningEffort !== undefined;

    if (shouldApplyModel) {
      let resolved = preResolvedModel;
      if (!resolved) {
        const current = isNewSession ? null : agent.model?.current?.();
        const provider = options.provider ?? current?.provider;
        const model = options.model ?? current?.model;
        const sameModel = current && current.provider === provider && current.model === model;
        resolved = await resolveOfficialModelSelection(
          this.ctx.llm,
          {
            provider,
            model,
            reasoningEffort: options.reasoningEffort === undefined && sameModel
              ? current.reasoningEffort : options.reasoningEffort,
          },
          this.defaults
        );
      }
      if (resolved.warning) warnings.push(resolved.warning);

      appliedModel = resolved.selection;
    } else if (typeof agent.model?.current === "function") {
      appliedModel = agent.model.current() ?? null;
    }

    const shouldApplyPermission = isNewSession || options.permissionPreset !== undefined;
    if (shouldApplyPermission) {
      const preset = options.permissionPreset === undefined ? this.defaults.permissionPreset : options.permissionPreset;
      const permResult = await applySessionPermissionPreset(this.ctx, agent, preset);
      if (!permResult.applied) {
        throw new BridgeHttpError(409, "bridge/permission-not-applied",
          `Permission preset was not confirmed: ${permResult.reason}`, { sessionId: agent.id, ...permResult });
      }
      appliedPermission = permResult;
    } else {
      const { permissionPresets } = locatePermissionServices(this.ctx, agent);
      if (permissionPresets && typeof permissionPresets.current === "function") {
        appliedPermission = {
          applied: false,
          preset: await permissionPresets.current(agent.session),
        };
      }
    }

    if (shouldApplyModel) await agent.model.select(appliedModel);
    return { appliedModel, appliedPermission, warnings };
  }

  async createSession(options = {}) {
    const requestedTitle = sessionTitle(options.title, options.client);
    const workspace = await this.resolveWorkspace(options.workspace);

    // Validate permission preset and model BEFORE creating a session so invalid
    // options do not leave blank orphan sessions in the DSH Desktop sidebar.
    const requestedPreset =
      options.permissionPreset === undefined ? this.defaults.permissionPreset : options.permissionPreset;
    if (!requestedPreset) {
      throw new BridgeHttpError(
        409,
        "bridge/permission-not-applied",
        "Permission preset was not confirmed: no-preset-requested",
        { requested: requestedPreset }
      );
    }
    const { permissionPresets: rootPermissionPresets } = locatePermissionServices(this.ctx, null);
    if (
      rootPermissionPresets &&
      Array.isArray(rootPermissionPresets.names) &&
      rootPermissionPresets.names.length > 0 &&
      !rootPermissionPresets.names.includes(requestedPreset)
    ) {
      const available = [...rootPermissionPresets.names];
      throw new BridgeHttpError(
        409,
        "bridge/permission-not-applied",
        `Permission preset was not confirmed: preset "${requestedPreset}" is not configured (available: ${available.join(", ")})`,
        { requested: requestedPreset, available }
      );
    }

    const preResolvedModel = await resolveOfficialModelSelection(
      this.ctx.llm,
      {
        provider: options.provider,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
      },
      this.defaults
    );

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
      true,
      preResolvedModel
    );

    let title = null;
    if (requestedTitle) {
      try {
        const renameRequest = {
          sessionId,
          title: requestedTitle,
        };
        const renamed =
          typeof controller.rename === "function"
            ? await controller.rename(renameRequest)
            : await controller.commands.rename(renameRequest);
        title = renamed?.title ?? requestedTitle;
      } catch (error) {
        warnings.push(
          `rename failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    return {
      sessionId,
      client: options.client,
      agentPreset: created.agentPreset ?? null,
      title,
      workspace: serializeWorkspace(workspace, this.ctx.workspaceRegistry),
      model: appliedModel,
      permission: appliedPermission,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  async readEvents(sessionId, options, signal) {
    const controller = this.ctx.sessionController;
    const req = { address: { kind: "session", sessionId }, ...options };
    return typeof controller.events === "function"
      ? controller.events(req, signal)
      : controller.historyController.events(req, signal);
  }

  async readProjections(sessionId, signal) {
    const controller = this.ctx.sessionController;
    return typeof controller.projections === "function"
      ? controller.projections({ sessionId }, signal)
      : controller.historyController.projections({ sessionId }, signal);
  }

  inspectGoalActivity(sessionId, projections = null) {
    const liveAgent = this.ctx.agents?.get?.(sessionId);
    const goalsService = softGet(liveAgent?.ctx, "goals") ?? softGet(this.ctx, "goals");

    if (liveAgent && goalsService && typeof goalsService.get === "function") {
      try {
        const view = goalsService.get(liveAgent);
        if (!view) {
          return { active: false, unknown: false, phase: null, activation: null };
        }
        const phase = view.phase ?? view.goal?.phase ?? null;
        const activation = view.activation ?? null;
        const active = phase === "active" && activation !== "disarmed";
        return { active, unknown: false, phase, activation };
      } catch (error) {
        return {
          active: false,
          unknown: true,
          phase: null,
          activation: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const projected = projections?.values?.goal;
    if (projected && typeof projected === "object") {
      const phase = projected.goal?.phase ?? projected.phase ?? null;
      if (phase === "active") {
        // Persisted goal projections carry phase without process-local activation;
        // fail closed when live goal state cannot confirm it is disarmed.
        return { active: true, unknown: true, phase, activation: null };
      }
      return { active: false, unknown: false, phase, activation: null };
    }

    if (goalsService && (!projections || !projections.values)) {
      return { active: false, unknown: true, phase: null, activation: null };
    }

    return { active: false, unknown: false, phase: null, activation: null };
  }

  async inspectStop(sessionId, state, afterSeq, requestId, signal, maxMessages = 50) {
    // Fail closed for archival when the host cannot supply a complete snapshot.
    const result = {
      pendingQuestions: [],
      pendingApprovals: [],
      turnReason: null,
      turnError: null,
      verified: false,
      superseded: false,
      goalContinued: false,
      goalActive: false,
    };
    try {
      const projections = await this.readProjections(sessionId, signal).catch((error) => {
        signal.throwIfAborted();
        result.inspectionError = error.message;
        return null;
      });
      result.pendingQuestions = extractPendingQuestions(projections);
      const goalStatus = this.inspectGoalActivity(sessionId, projections);
      result.goalActive = goalStatus.active;
      if (goalStatus.error && !result.inspectionError) {
        result.inspectionError = goalStatus.error;
      }

      const records = [];
      let beforeSeq;
      const throughSeq = state.cursor;
      let turn = {
        bound: requestId !== undefined,
        turnReason: null,
        turnError: null,
        superseded: false,
        goalContinued: false,
        matched: requestId === undefined,
        requestSeq: undefined,
        replyThroughSeq: undefined,
      };
      for (let page = 0; page < 5; page++) {
        const history = await this.readEvents(sessionId, {
          maxMessages: 200, throughSeq, ...(beforeSeq === undefined ? {} : { beforeSeq }),
        }, signal);
        const batch = history.records;
        if (!Array.isArray(batch)) break;
        records.unshift(...batch);
        const oldest = batch[0]?.event?.seq ?? batch[0]?.seq;
        turn = inspectTurn(records, afterSeq, requestId);
        result.turnReason = turn.turnReason;
        result.turnError = turn.turnError;
        result.superseded = turn.superseded;
        result.goalContinued = turn.goalContinued;
        result.requestSeq = turn.requestSeq;
        result.replyThroughSeq = turn.replyThroughSeq;
        if (turn.matched || !history.hasMore || !Number.isInteger(oldest) ||
            oldest <= afterSeq + 1 || oldest >= beforeSeq) break;
        beforeSeq = oldest;
      }
      if (
        turn.bound &&
        turn.matched &&
        !turn.superseded &&
        Number.isInteger(turn.requestSeq) &&
        Number.isInteger(turn.replyThroughSeq)
      ) {
        const boundedAssistant = records.filter((record) => {
          const event = record?.event ?? record;
          return (
            event?.type === "assistant/message" &&
            event.seq > turn.requestSeq &&
            event.seq <= turn.replyThroughSeq
          );
        });
        result.boundedOutput = {
          records: boundedAssistant.slice(-maxMessages).reverse(),
          truncated: boundedAssistant.length > maxMessages,
        };
      }
      result.pendingApprovals = extractPendingApprovals(records);
      result.verified = turn.bound && turn.matched && !!projections?.values &&
        result.turnReason !== null && !result.superseded && !result.goalContinued &&
        !goalStatus.active && !goalStatus.unknown && !state.running &&
        !hasPendingWorkQueue(state.queue) && !state.pendingInput?.length &&
        !result.pendingQuestions.length && !result.pendingApprovals.length;
    } catch (error) {
      signal.throwIfAborted();
      result.inspectionError = error instanceof Error ? error.message : String(error);
    }
    return result;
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
    const projections = await this.readProjections(sessionId, signal).catch(() => null);

    const liveAgent = this.ctx.agents.get(sessionId);
    const currentModel =
      typeof liveAgent?.model?.current === "function" ? liveAgent.model.current() : null;

    let permissionPreset = null;
    if (liveAgent) {
      const { permissionPresets } = locatePermissionServices(this.ctx, liveAgent);
      if (permissionPresets && typeof permissionPresets.current === "function") {
        try {
          permissionPreset = await permissionPresets.current(liveAgent.session);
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
    const page = await this.readEvents(sessionId, { maxMessages: 80 }, signal).catch(() => null);
    signal.throwIfAborted();
    const pendingApprovals = extractPendingApprovals(page?.records ?? []);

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

    if (options.requestId !== undefined && (typeof options.requestId !== "string" || !options.requestId.trim())) {
      throw new BridgeHttpError(400, "bridge/invalid-request-id", "requestId must be a nonempty string");
    }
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

    let inspection;
    if (waitResult.reason === "timeout" && !waitResult.state?.pendingInput?.length) {
      inspection = {
        pendingQuestions: [],
        pendingApprovals: [],
        turnReason: null,
        turnError: null,
        verified: false,
        superseded: false,
        goalContinued: false,
        goalActive: false,
      };
      const projAbort = new AbortController();
      const onOuterAbort = () => projAbort.abort(signal.reason);
      if (signal?.aborted) projAbort.abort(signal.reason);
      else signal?.addEventListener("abort", onOuterAbort, { once: true });
      const projTimer = setTimeout(() => projAbort.abort(new Error("Projection read timed out")), 2000);
      projTimer.unref?.();
      try {
        const projections = await this.readProjections(sessionId, projAbort.signal);
        if (projections?.values) {
          inspection.pendingQuestions = extractPendingQuestions(projections);
          inspection.goalActive = this.inspectGoalActivity(sessionId, projections).active;
        } else {
          inspection.questionsUnknown = true;
        }
      } catch (error) {
        signal?.throwIfAborted?.();
        inspection.questionsUnknown = true;
        inspection.inspectionError = error instanceof Error ? error.message : String(error);
      } finally {
        clearTimeout(projTimer);
        signal?.removeEventListener("abort", onOuterAbort);
      }
    } else {
      inspection = await this.inspectStop(
        sessionId,
        waitResult.state,
        afterSeq,
        options.requestId,
        signal,
        maxMessages
      );
    }

    // A queued prompt or goal continuation may follow. Keep only replies bounded to this request.
    let output = waitResult.output;
    if (options.requestId !== undefined) {
      if (inspection.superseded || !Number.isInteger(inspection.requestSeq)) {
        output = { ...output, records: [] };
      } else if (inspection.boundedOutput && inspection.boundedOutput.records.length > 0) {
        // When long goal continuations push the original reply out of waitResult.output's
        // tail window, recover the bounded request-turn replies from durable history.
        output = inspection.boundedOutput;
      } else {
        const records = (output?.records ?? []).filter((record) => {
          const seq = (record.event ?? record).seq;
          if (!(seq > inspection.requestSeq)) return false;
          if (Number.isInteger(inspection.replyThroughSeq) && seq > inspection.replyThroughSeq) {
            return false;
          }
          return true;
        });
        output = { ...output, records };
      }
    }
    const {
      replyThroughSeq: _replyThroughSeq,
      boundedOutput: _boundedOutput,
      ...publicInspection
    } = inspection;
    const extracted = extractAssistantReplies(output);
    return {
      sessionId,
      reason: waitResult.reason,
      durationMs: Date.now() - startedAt,
      state: waitResult.state,
      replyText: extracted.replyText,
      allAssistantText: extracted.allAssistantText,
      messages: extracted.messages,
      truncated: extracted.truncated,
      ...publicInspection,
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
          requestId: options.requestId,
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

  async prepareContent(options) {
    if (options.images !== undefined && !Array.isArray(options.images)) {
      throw new BridgeHttpError(400, "bridge/invalid-image", "images must be an array");
    }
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

    return [
      ...(text.trim().length > 0 ? [{ type: "text", text }] : []),
      ...imageParts,
    ];
  }

  async promptSession(sessionId, options = {}, signal = new AbortController().signal, preparedContent, createdInfo) {
    clientLabel(options.client);
    await this.checkSessionWorkspace(sessionId, options.workspace, signal);
    const content = preparedContent ?? await this.prepareContent(options);
    const imageCount = content.filter((part) => part.type === "image").length;
    const controller = this.ctx.sessionController;
    const requestId =
      typeof options.requestId === "string" && options.requestId.trim().length > 0
        ? options.requestId.trim()
        : `${options.client === "codex" ? "codex" : "ag"}-${randomUUID()}`;
    const mode = options.mode === "steer" ? "steer" : "queue";

    const shouldWait = options.wait !== false;
    if (this.admitting.has(sessionId)) {
      throw new BridgeHttpError(409, "bridge/session-busy", "Another request is being admitted to this session");
    }
    this.admitting.add(sessionId);
    let unsubscribe = () => {};
    let beforeSeq, appliedModel, appliedPermission, warnings, ack;
    try {
      try {
        const agent = await this.resolveLiveAgent(sessionId);
        // Re-verify live working directory after resuming an offline session,
        // before mutating permissions or model selection.
        await this.checkSessionWorkspace(sessionId, options.workspace, signal, agent);
        const preState = typeof controller.state === "function"
          ? await controller.state({ sessionId }, signal)
          : await controller.stateController.state({ sessionId }, signal);
        const reconfigure = ["permissionPreset", "model", "provider", "reasoningEffort"]
          .some((key) => options[key] !== undefined);
        if (reconfigure && (preState.running || hasPendingWorkQueue(preState.queue) || preState.pendingInput?.length)) {
          throw new BridgeHttpError(409, "bridge/session-busy",
            "Cannot change the model or permission preset while this session has unfinished work");
        }
        ({ appliedModel, appliedPermission, warnings } = await this.configureAgentSession(agent, options));
        if (createdInfo?.permission?.applied && appliedPermission?.preset !== undefined &&
            appliedPermission.preset !== createdInfo.permission.preset) {
          throw new BridgeHttpError(409, "bridge/permission-not-applied",
            "Permission changed after session creation", { sessionId });
        }
        beforeSeq = reconfigure ? agent.session?.seq - 1 : preState.cursor;
        if (!Number.isInteger(beforeSeq)) beforeSeq = preState.cursor;
        if (shouldWait && typeof options.onEvent === "function") {
          unsubscribe = this.subscribeSessionEvents(sessionId, beforeSeq, options.onEvent);
        }
        signal.throwIfAborted();
        const promptRequest = { sessionId, requestId, content, mode };
        ack = typeof controller.prompt === "function"
          ? await controller.prompt(promptRequest, signal)
          : await controller.commands.prompt(promptRequest, { kind: "user", rpcId: requestId });
        if (ack?.accepted === false) {
          throw new BridgeHttpError(409, "bridge/prompt-rejected", "DSH did not accept the prompt");
        }
      } finally {
        this.admitting.delete(sessionId);
      }

      if (typeof options.onEvent === "function") {
        options.onEvent({
          type: "started",
          sessionId,
          requestId,
          beforeSeq,
          mode,
          imageCount,
          client: options.client,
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
          imageCount,
          client: options.client,
          model: appliedModel,
          permission: appliedPermission,
          warnings: warnings.length > 0 ? warnings : undefined,
        };
      }

      const totalTimeoutMs =
        Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
          ? Math.min(options.timeoutMs, 3_600_000)
          : 300_000;
      const started = Date.now();
      const deadlineMs = started + totalTimeoutMs;
      let result;
      for (;;) {
        result = await this.waitSession(sessionId, {
          afterSeq: beforeSeq,
          requestId,
          timeoutMs: Math.max(1, deadlineMs - Date.now()),
          maxMessages: options.maxMessages,
        }, signal);
        if (result.reason !== "idle" || result.messages.length || result.state.cursor > beforeSeq ||
            result.pendingQuestions.length || result.pendingApprovals.length) break;
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) {
          result.reason = "timeout";
          break;
        }
        await sleep(Math.min(100, remaining), signal);
      }
      result.durationMs = Date.now() - started;
      if (result.superseded) warnings.push("Another prompt followed this request. Check history before attributing replies.");
      if (result.inspectionError) warnings.push("Could not verify the turn: " + result.inspectionError);

      return {
        ...result,
        accepted: Boolean(ack?.accepted ?? true),
        requestId,
        beforeSeq,
        imageCount,
        client: options.client,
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
    clientLabel(options.client);
    const content = await this.prepareContent(options);
    signal.throwIfAborted();
    let createdInfo = null;

    if (!sessionId) {
      createdInfo = await this.createSession({
        client: options.client,
        workspace: options.workspace,
        title: options.title,
        provider: options.provider,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        permissionPreset: options.permissionPreset,
        agentPreset: options.agentPreset,
      });
      sessionId = createdInfo.sessionId;
    }

    const promptResult = await this.promptSession(
      sessionId,
      {
        client: options.client,
        workspace: createdInfo?.workspace?.workspaceId ?? options.workspace,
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
      signal,
      content,
      createdInfo
    );

    const warnings = [...(createdInfo?.warnings ?? []), ...(promptResult.warnings ?? [])];

    let archived = false;
    let archiveSkippedReason = undefined;
    if (options.autoArchive === true && options.wait !== false) {
      const cleanCompletion =
        promptResult.reason === "idle" &&
        promptResult.verified && promptResult.turnReason === "completed" &&
        !promptResult.goalActive && !promptResult.goalContinued &&
        (promptResult.pendingQuestions?.length ?? 0) === 0 &&
        (promptResult.pendingApprovals?.length ?? 0) === 0;
      if (cleanCompletion) {
        try {
          const freshProjections = await this.readProjections(sessionId, signal);
          if (!freshProjections?.values) {
            throw new Error("Could not verify session projections before auto-archive");
          }
          if (
            Number.isInteger(freshProjections.asOfSeq) &&
            freshProjections.asOfSeq !== promptResult.state.cursor
          ) {
            throw new Error("Session projection advanced before auto-archive");
          }
          if (extractPendingQuestions(freshProjections).length > 0) {
            throw new Error("Session has pending questions before auto-archive");
          }
          const goalStatus = this.inspectGoalActivity(sessionId, freshProjections);
          if (goalStatus.active || goalStatus.unknown) {
            throw new Error("Session has an active or unverified goal before auto-archive");
          }

          // Re-check live state immediately before archiveSession so any turn that completed
          // during the projection await cannot be archived by the earlier request.
          const controller = this.ctx.sessionController;
          const current = typeof controller.state === "function"
            ? await controller.state({ sessionId }, signal)
            : await controller.stateController.state({ sessionId }, signal);
          if (current.cursor !== promptResult.state.cursor || current.running || current.pendingInput?.length ||
              hasPendingWorkQueue(current.queue) || this.admitting.has(sessionId)) {
            throw new Error("Session changed before auto-archive");
          }
          const liveGoalStatus = this.inspectGoalActivity(sessionId, freshProjections);
          if (liveGoalStatus.active || liveGoalStatus.unknown) {
            throw new Error("Session has an active or unverified goal before auto-archive");
          }
          await this.archiveSession(sessionId, { stopActivity: false });
          archived = true;
        } catch (error) {
          archiveSkippedReason = error instanceof Error ? error.message : String(error);
          warnings.push(`autoArchive failed: ${archiveSkippedReason}`);
        }
      } else {
        archiveSkippedReason = `Kept visible (wait=${promptResult.reason}, turn=${promptResult.turnReason ?? "unverified"}, goalActive=${Boolean(promptResult.goalActive)}, pendingQuestions=${promptResult.pendingQuestions.length}, pendingApprovals=${promptResult.pendingApprovals.length})`;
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

  async answerQuestion(sessionId, options = {}, signal = new AbortController().signal) {
    const callId = typeof options.callId === "string" ? options.callId.trim() : "";
    if (!callId) {
      throw new BridgeHttpError(400, "bridge/bad-request", "callId is required");
    }
    if (!Array.isArray(options.answers) || options.answers.length === 0) {
      throw new BridgeHttpError(400, "bridge/bad-request", "answers must be a non-empty array");
    }

    await this.checkSessionWorkspace(sessionId, options.workspace, signal);
    const agent = await this.resolveLiveAgent(sessionId);
    // Re-verify live working directory after resuming an offline session before submitting an answer.
    await this.checkSessionWorkspace(sessionId, options.workspace, signal, agent);
    const userQuestions =
      softGet(agent.ctx, "userQuestions") ?? softGet(this.ctx, "userQuestions");
    if (!userQuestions) {
      throw new BridgeHttpError(
        501,
        "bridge/user-questions-unavailable",
        "userQuestions service is not mounted"
      );
    }

    const projections = await this.readProjections(sessionId, signal).catch(() => null);
    signal?.throwIfAborted?.();
    const question = extractPendingQuestions(projections).find((item) => item.callId === callId);
    if (question?.state === "open") {
      throw new BridgeHttpError(409, "bridge/question-open",
        "This foreground question must be answered in DSH Desktop. Only continued questions accept CLI answers.");
    }
    const submit = userQuestions.answer ?? userQuestions.submit;
    if (typeof submit === "function") {
      const accepted = await submit.call(userQuestions, agent, callId, { answers: options.answers });
      if (!accepted) {
        throw new BridgeHttpError(409, "bridge/answer-rejected",
          "Question answer not accepted. Refresh status or answer in DSH Desktop.");
      }
      return { sessionId, callId, accepted: true };
    }

    throw new BridgeHttpError(
      501,
      "bridge/user-questions-unsupported",
      "userQuestions service does not expose answer() or submit()"
    );
  }
}

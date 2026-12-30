import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AntigravityBridgeService } from "../src/bridge-service.js";
import { apply } from "../index.js";
import { detectImageMediaType, resolveImageParts } from "../src/attachments.js";
import { isNamedPipePath, resolveBridgePaths } from "../src/paths.js";

const execFileAsync = promisify(execFile);
const CLI_BIN = fileURLToPath(new URL("../bin/dsh-antigravity.mjs", import.meta.url));
const MOCK_WS_ROOT = mkdtempSync(join(tmpdir(), "dsh-ag-mock-ws-"));
const MOCK_ALPHA_PATH = join(MOCK_WS_ROOT, "alpha");
const MOCK_BETA_PATH = join(MOCK_WS_ROOT, "beta");
mkdirSync(MOCK_ALPHA_PATH, { recursive: true });
mkdirSync(MOCK_BETA_PATH, { recursive: true });
after(async () => {
  await rm(MOCK_WS_ROOT, { recursive: true, force: true });
});

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function createMockContext() {
  const workspaces = [
    {
      id: "ws-alpha",
      title: "alpha",
      path: MOCK_ALPHA_PATH,
      sessionIds: ["session-existing-1"],
      createdAt: "2026-10-27T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z",
      async attachSession(sid) {
        if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid);
      },
    },
    {
      id: "ws-beta",
      title: "beta",
      path: MOCK_BETA_PATH,
      sessionIds: [],
      createdAt: "2026-10-26T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      async attachSession(sid) {
        if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid);
      },
    },
  ];

  let nextId = 1;
  const liveAgents = new Map();
  const sessionEvents = new Map();
  const sessionTitles = new Map();
  const sessionPresets = new Map();
  const approvalPolicies = new Map();
  const pendingQuestionsBySession = new Map();
  const pendingApprovalsFlagBySession = new Set();
  const answeredCalls = [];
  const receivedPrompts = [];
  const listeners = new Map();
  const archivedSessionIds = [];
  const pinnedSessionIds = [];
  let desktopDefaultModelMutated = false;

  function emitEvent(name, ...args) {
    for (const fn of listeners.get(name) ?? []) {
      fn(...args);
    }
  }

  const permissionPresetsService = {
    names: ["read-only", "workspace-write", "danger-full-access"],
    current(session) {
      return sessionPresets.get(session.id) ?? "workspace-write";
    },
    apply(session, name, setApproval) {
      sessionPresets.set(session.id, name);
      setApproval(name === "danger-full-access" ? "never" : "ask");
    },
  };

  const approvalService = {
    setPolicy(agent, policy) {
      approvalPolicies.set(agent.id, policy);
    },
  };

  const userQuestionsService = {
    async answer(agent, callId, batch) {
      answeredCalls.push({ sessionId: agent.id, callId, batch });
      pendingQuestionsBySession.delete(agent.id);
      return true;
    },
  };

  function makeAgent(sessionId, cwd) {
    const events = sessionEvents.get(sessionId) ?? [];
    sessionEvents.set(sessionId, events);
    let selectedModel = {
      provider: "desktop-custom-provider",
      model: "desktop-default-model",
      reasoningEffort: "high",
    };

    const session = {
      id: sessionId,
      header: { id: sessionId, cwd },
      get seq() {
        return events.length;
      },
      append(type, data) {
        const ev = { seq: events.length, type, time: Date.now(), data };
        events.push(ev);
        emitEvent("session/event", session, ev);
        return ev;
      },
    };

    const services = new Map([
      ["permissionPresets", permissionPresetsService],
      ["approval", approvalService],
      ["userQuestions", userQuestionsService],
    ]);

    const agent = {
      id: sessionId,
      status: "idle",
      session,
      ctx: {
        get(key) {
          return services.get(key);
        },
      },
      model: {
        current() {
          return { ...selectedModel };
        },
        select(sel) {
          selectedModel = { ...sel };
          session.append("model/selection", sel);
        },
      },
      cancelled: false,
      cancel() {
        this.cancelled = true;
        this.status = "idle";
      },
    };
    liveAgents.set(sessionId, agent);
    return agent;
  }

  // Seed existing session
  makeAgent("session-existing-1", MOCK_ALPHA_PATH);
  sessionTitles.set("session-existing-1", "Existing Session");

  const ctx = {
    effect(fn) {
      return fn();
    },
    on(eventName, handler) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName).add(handler);
      return () => listeners.get(eventName)?.delete(handler);
    },
    get(key) {
      if (key === "logger") return { info() {}, warn() {}, error() {} };
      if (key === "loader") {
        return {
          entries() {
            return [{ options: { id: "cc-safety-net", name: "cc-safety-net", disabled: false } }];
          },
        };
      }
      return undefined;
    },
    agentDefaultModel: {
      saveSelection() {
        desktopDefaultModelMutated = true;
        return Promise.resolve();
      },
    },
    workspaceRegistry: {
      archivedSessionIds,
      pinnedSessionIds,
      list() {
        return workspaces;
      },
      get(id) {
        return workspaces.find((w) => w.id === id);
      },
      async resolveByPath(p) {
        return workspaces.find((w) => w.path === p);
      },
      async archiveSession(sessionId) {
        if (!archivedSessionIds.includes(sessionId)) archivedSessionIds.push(sessionId);
        const pinIdx = pinnedSessionIds.indexOf(sessionId);
        if (pinIdx !== -1) pinnedSessionIds.splice(pinIdx, 1);
      },
      async unarchiveSession(sessionId) {
        const idx = archivedSessionIds.indexOf(sessionId);
        if (idx !== -1) archivedSessionIds.splice(idx, 1);
      },
      async pinSession(sessionId) {
        if (!pinnedSessionIds.includes(sessionId)) pinnedSessionIds.unshift(sessionId);
      },
      async unpinSession(sessionId) {
        const idx = pinnedSessionIds.indexOf(sessionId);
        if (idx !== -1) pinnedSessionIds.splice(idx, 1);
      },
    },
    agents: {
      get(id) {
        return liveAgents.get(id);
      },
      list() {
        return [...liveAgents.values()];
      },
    },
    sessions: {
      get(id) {
        return liveAgents.get(id)?.session;
      },
    },
    llm: {
      adapters: new Map([["deepseek-account", {}]]),
      async listModels(provider) {
        if (provider !== "deepseek-account") throw new Error("unknown provider");
        return [
          {
            provider: "deepseek-account",
            id: "deepseek-flash",
            name: "DeepSeek Flash",
            inputModalities: ["text", "image"],
          },
          {
            provider: "deepseek-account",
            id: "deepseek-v4-preview",
            name: "DeepSeek V4 Preview",
            inputModalities: ["text", "image"],
          },
        ];
      },
      async resolveModelInfo(provider, model) {
        if (provider !== "deepseek-account") throw new Error("unknown provider");
        if (model === "deepseek-flash") {
          return {
            provider,
            id: model,
            name: "DeepSeek Flash",
            inputModalities: ["text", "image"],
            context: { contextWindow: 128000 },
            reasoning: {
              default: "high",
              efforts: [
                { id: "low", name: "Low" },
                { id: "medium", name: "Medium" },
                { id: "high", name: "High" },
                { id: "max", name: "Max" },
              ],
            },
          };
        }
        if (model === "deepseek-v4-preview") {
          return {
            provider,
            id: model,
            name: "DeepSeek V4 Preview",
            inputModalities: ["text", "image"],
            context: { contextWindow: 256000 },
            reasoning: {
              default: "high",
              efforts: [
                { id: "medium", name: "Medium" },
                { id: "high", name: "High" },
              ],
            },
          };
        }
        throw new Error(`unknown model ${model}`);
      },
      async resolveCallConfig() {
        return {};
      },
    },
    sessionController: {
      listState: {
        async list() {
          return [...liveAgents.values()].map((a) => ({
            sessionId: a.id,
            title: sessionTitles.get(a.id) ?? null,
            cwd: a.session.header.cwd,
            updatedAt: "2026-12-08T07:00:00.000Z",
          }));
        },
      },
      async resolveAgent(sessionId) {
        const agent = liveAgents.get(sessionId);
        if (!agent) return { error: { code: "session/not-found", message: `not found: ${sessionId}` } };
        return { agent };
      },
      commands: {
        async create({ workspaceId }) {
          const ws = workspaces.find((w) => w.id === workspaceId);
          const sid = `session-new-${nextId++}`;
          makeAgent(sid, ws.path);
          await ws.attachSession(sid);
          return { sessionId: sid, agentPreset: "standard" };
        },
        async rename({ sessionId, title }) {
          sessionTitles.set(sessionId, title);
          return { title, seq: 1 };
        },
        async prompt(req, source) {
          const agent = liveAgents.get(req.sessionId);
          receivedPrompts.push({ sessionId: req.sessionId, content: req.content });
          const textPart = req.content.find((p) => p.type === "text");
          const text = textPart?.text ?? "";
          const imgParts = req.content.filter((p) => p.type === "image");

          agent.session.append("turn/start", { turn: 1 });
          agent.session.append("user/message", { source, content: req.content });
          emitEvent("agent/status", { agent, status: "running" });

          if (text.includes("[ASK]")) {
            pendingQuestionsBySession.set(req.sessionId, [
              {
                callId: "call-q-1",
                state: text.includes("[OPEN]") ? "open" : "continued",
                questions: [{ id: "q1", question: "Allow upload?" }],
              },
            ]);
          } else if (text.includes("[APPROVAL]")) {
            agent.session.append("tool/call", {
              callId: "call-bash-1",
              name: "bash",
              arguments: { command: "rm -rf ./build-cache" },
            });
            agent.session.append("approval/asked", {
              id: "appr-1",
              toolName: "bash",
              callId: "call-bash-1",
              reason: "Command writes outside sandbox",
            });
            pendingApprovalsFlagBySession.add(req.sessionId);
          } else {
            if (text.includes("[TOOLS]")) {
              agent.session.append("tool/call", {
                callId: "call-read-1",
                name: "browser_use_open",
                arguments: { url: "https://example.com" },
              });
              agent.session.append("tool/result", {
                message: {
                  role: "tool",
                  toolCallId: "call-read-1",
                  content: [{ type: "text", text: "Opened example.com" }],
                },
              });
            }
            const cur = agent.model.current();
            agent.session.append("assistant/message", {
              content: [
                { type: "thinking", thinking: "pondering..." },
                {
                  type: "text",
                  text: `Reply from ${cur.provider}/${cur.model}(${cur.reasoningEffort}) imgs=${imgParts.length} in ${agent.session.header.cwd}: ${text}`,
                },
              ],
            });
          }

          agent.session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
          emitEvent("agent/status", { agent, status: "idle" });
          return { accepted: true };
        },
        cancel({ sessionId }) {
          const agent = liveAgents.get(sessionId);
          agent.cancel();
          return { accepted: true };
        },
      },
      stateController: {
        async state({ sessionId }) {
          const agent = liveAgents.get(sessionId);
          const events = sessionEvents.get(sessionId) ?? [];
          const pendingInput = [];
          if (pendingQuestionsBySession.has(sessionId)) pendingInput.push("question");
          if (pendingApprovalsFlagBySession.has(sessionId)) pendingInput.push("approval");
          return {
            cursor: events.length - 1,
            active: true,
            running: agent.status === "running",
            queue: [],
            pendingInput,
          };
        },
        async wait({ sessionId, afterSeq }) {
          const events = sessionEvents.get(sessionId) ?? [];
          const pendingInput = [];
          if (pendingQuestionsBySession.has(sessionId)) pendingInput.push("question");
          if (pendingApprovalsFlagBySession.has(sessionId)) pendingInput.push("approval");
          const records = [];
          for (let i = events.length - 1; i > afterSeq; i--) {
            if (events[i].type === "assistant/message") {
              records.push({ type: "event", event: events[i] });
            }
          }
          return {
            reason: pendingInput.length > 0 ? "input-required" : "idle",
            state: {
              cursor: events.length - 1,
              active: true,
              running: false,
              queue: [],
              pendingInput,
            },
            output: { records, truncated: false },
          };
        },
      },
      historyController: {
        async projections({ sessionId }) {
          return {
            kind: "sequenced",
            asOfSeq: (sessionEvents.get(sessionId)?.length ?? 1) - 1,
            values: {
              sessionTitle: { title: sessionTitles.get(sessionId) ?? null },
              userQuestions: {
                active: pendingQuestionsBySession.get(sessionId) ?? [],
                settled: [],
              },
            },
          };
        },
        async events({ address, maxMessages }) {
          const events = sessionEvents.get(address.sessionId) ?? [];
          const sliced = events.slice(-maxMessages);
          return {
            cursor: events.length - 1,
            hasMore: events.length > maxMessages,
            records: sliced.map((event) => ({ type: "event", event })),
          };
        },
      },
    },
  };

  return {
    ctx,
    get desktopDefaultModelMutated() {
      return desktopDefaultModelMutated;
    },
    sessionPresets,
    approvalPolicies,
    answeredCalls,
    receivedPrompts,
    archivedSessionIds,
    pinnedSessionIds,
    pendingApprovalsFlagBySession,
    workspaces,
    liveAgents,
  };
}

function sockRequest(socketPath, method, path, { token, body, headers, cwd } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: {
          ...(cwd ? { "x-dsh-cwd": encodeURIComponent(cwd) } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload !== null
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const isNdjson = String(res.headers["content-type"] ?? "").includes("application/x-ndjson");
          resolvePromise({
            status: res.statusCode,
            headers: res.headers,
            raw,
            json: isNdjson ? null : JSON.parse(raw),
            frames: isNdjson
              ? raw
                  .split("\n")
                  .map((l) => l.trim())
                  .filter(Boolean)
                  .map((l) => JSON.parse(l))
              : null,
          });
        });
      }
    );
    req.on("error", rejectPromise);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("Windows named pipe path resolution and image detection helpers", async () => {
  const winPaths = resolveBridgePaths({ platform: "win32", instanceTag: "ab12cd" });
  assert.equal(winPaths.transport, "named-pipe");
  assert.equal(isNamedPipePath(winPaths.socketPath), true);
  assert.match(winPaths.socketPath, /^\\\\\.\\pipe\\dsh-antigravity-bridge-.*-ab12cd$/);

  const pngBuf = Buffer.from(TINY_PNG_BASE64, "base64");
  assert.equal(detectImageMediaType(pngBuf), "image/png");

  const resolvedInline = await resolveImageParts([
    { data: `data:image/png;base64,${TINY_PNG_BASE64}`, name: "inline.png" },
  ]);
  assert.equal(resolvedInline.length, 1);
  assert.equal(resolvedInline[0].mediaType, "image/png");
  assert.equal(resolvedInline[0].data, TINY_PNG_BASE64);
  assert.equal(resolvedInline[0].name, "inline.png");
});

test("dsh-antigravity-bridge v0.2.0 end-to-end: auth, images, streaming, archive, approvals, and CLI", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "dsh-ag-bridge-v2-"));
  const runtimeDir = join(tmpDir, "runtime");
  const samplePngPath = join(tmpDir, "sample.png");
  const badFilePath = join(tmpDir, "not-an-image.txt");
  await writeFile(samplePngPath, Buffer.from(TINY_PNG_BASE64, "base64"));
  await writeFile(badFilePath, "plain text", "utf8");

  const mock = createMockContext();
  const alpha = mock.workspaces[0].path = join(tmpDir, "alpha");
  const beta = mock.workspaces[1].path = join(tmpDir, "beta");
  await mkdir(alpha);
  await mkdir(beta);
  const dispose = await apply(mock.ctx, { runtimeDir });

  try {
    const statePath = join(runtimeDir, "state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const socketPath = state.socketPath;

    // 1. Verify strict 0600 permissions on POSIX
    if (process.platform !== "win32") {
      const stateStat = await stat(statePath);
      const sockStat = await stat(socketPath);
      assert.equal(stateStat.mode & 0o777, 0o600);
      assert.equal(sockStat.mode & 0o777, 0o600);
      assert.ok(socketPath.endsWith(".sock"));
    } else {
      assert.equal(isNamedPipePath(socketPath), true);
    }

    assert.equal(state.defaults.provider, "deepseek-account");
    assert.equal(state.defaults.model, "deepseek-flash");
    assert.equal(state.defaults.reasoningEffort, "high");
    assert.equal(state.defaults.permissionPreset, "danger-full-access");

    // 2. Unauthorized requests are rejected
    const unauth = await sockRequest(socketPath, "GET", "/health");
    assert.equal(unauth.status, 401);
    const badToken = await sockRequest(socketPath, "GET", "/health", { token: "wrong" });
    assert.equal(badToken.status, 401);

    // 3. Health reports safetyNetEnabled & vision modalities
    const health = await sockRequest(socketPath, "GET", "/health", { token: state.token });
    assert.equal(health.status, 200);
    assert.equal(health.json.workspaceCount, 2);
    assert.equal(health.json.safetyNetEnabled, true);
    assert.deepEqual(health.json.officialModels[0].inputModalities, ["text", "image"]);

    // 4. Run with local image path + max effort; ensure desktop default model untouched
    const imgRun = await sockRequest(socketPath, "POST", "/run", {
      cwd: alpha, token: state.token,
      body: {
        workspace: "ALPHA",
        title: "[Antigravity] Image Audit",
        reasoningEffort: "max",
        images: [{ path: samplePngPath }],
        text: "Inspect this screenshot",
      },
    });
    assert.equal(imgRun.status, 200);
    assert.equal(imgRun.json.imageCount, 1);
    assert.equal(imgRun.json.model.reasoningEffort, "max");
    assert.equal(mock.desktopDefaultModelMutated, false);
    assert.match(imgRun.json.replyText, /imgs=1/);
    const sentPrompt = mock.receivedPrompts.find((p) => p.sessionId === imgRun.json.sessionId);
    assert.equal(sentPrompt.content.length, 2);
    assert.equal(sentPrompt.content[1].type, "image");
    assert.equal(sentPrompt.content[1].mediaType, "image/png");
    assert.equal(sentPrompt.content[1].data, TINY_PNG_BASE64);

    // 5. Reject unsupported non-image file cleanly
    const badImgRun = await sockRequest(socketPath, "POST", "/run", {
      cwd: alpha, token: state.token,
      body: {
        workspace: "alpha",
        images: [{ path: badFilePath }],
        text: "bad image",
      },
    });
    assert.equal(badImgRun.status, 400);
    assert.equal(badImgRun.json.error.code, "bridge/invalid-image");

    // 6. Real-time NDJSON streaming on POST /run (stream: true)
    const streamRun = await sockRequest(socketPath, "POST", "/run", {
      cwd: beta, token: state.token,
      body: {
        workspace: "beta",
        title: "[Antigravity] Stream Test",
        stream: true,
        text: "[TOOLS] open page and report",
      },
    });
    assert.equal(streamRun.status, 200);
    assert.ok(Array.isArray(streamRun.frames));
    const frameTypes = streamRun.frames.map((f) => f.type);
    assert.ok(frameTypes.includes("started"));
    assert.ok(frameTypes.includes("event"));
    assert.equal(frameTypes[frameTypes.length - 1], "done");
    const toolCallFrame = streamRun.frames.find(
      (f) => f.type === "event" && f.event?.role === "tool_call"
    );
    assert.equal(toolCallFrame.event.name, "browser_use_open");
    assert.match(toolCallFrame.event.argumentsPreview, /example\.com/);
    const toolResultFrame = streamRun.frames.find(
      (f) => f.type === "event" && f.event?.role === "tool_result"
    );
    assert.equal(toolResultFrame.event.name, "browser_use_open");
    assert.match(toolResultFrame.event.preview, /Opened example\.com/);

    // 7. Standalone GET /sessions/:id/stream
    const attachStream = await sockRequest(
      socketPath,
      "GET",
      `/sessions/${encodeURIComponent(imgRun.json.sessionId)}/stream?timeoutMs=5000`,
      { cwd: alpha, token: state.token }
    );
    assert.equal(attachStream.status, 200);
    assert.equal(attachStream.frames[0].type, "state");
    assert.equal(attachStream.frames[attachStream.frames.length - 1].type, "done");

    // 8. Auto-archive on clean idle completion + manual unarchive / pin / unpin / archive
    const ephemeralRun = await sockRequest(socketPath, "POST", "/run", {
      cwd: beta, token: state.token,
      body: {
        workspace: "beta",
        autoArchive: true,
        text: "Quick one-off lookup",
      },
    });
    assert.equal(ephemeralRun.status, 200);
    assert.equal(ephemeralRun.json.archived, true);
    assert.ok(mock.archivedSessionIds.includes(ephemeralRun.json.sessionId));

    const unarch = await sockRequest(
      socketPath,
      "POST",
      `/sessions/${encodeURIComponent(ephemeralRun.json.sessionId)}/unarchive`,
      { cwd: beta, token: state.token, body: {} }
    );
    assert.equal(unarch.status, 200);
    assert.equal(unarch.json.archived, false);

    const pinRes = await sockRequest(
      socketPath,
      "POST",
      `/sessions/${encodeURIComponent(ephemeralRun.json.sessionId)}/pin`,
      { cwd: beta, token: state.token, body: {} }
    );
    assert.equal(pinRes.status, 200);
    assert.equal(pinRes.json.pinned, true);
    assert.ok(mock.pinnedSessionIds.includes(ephemeralRun.json.sessionId));

    const unpinRes = await sockRequest(
      socketPath,
      "POST",
      `/sessions/${encodeURIComponent(ephemeralRun.json.sessionId)}/unpin`,
      { cwd: beta, token: state.token, body: {} }
    );
    assert.equal(unpinRes.status, 200);
    assert.equal(unpinRes.json.pinned, false);

    // 9. Pending approval details + autoArchive skipped when input-required
    const apprRun = await sockRequest(socketPath, "POST", "/run", {
      cwd: beta, token: state.token,
      body: {
        workspace: "beta",
        autoArchive: true,
        text: "[APPROVAL] run command",
      },
    });
    assert.equal(apprRun.status, 200);
    assert.equal(apprRun.json.reason, "input-required");
    assert.equal(apprRun.json.archived, false);
    assert.ok(apprRun.json.archiveSkippedReason);
    assert.equal(apprRun.json.pendingApprovals.length, 1);
    assert.equal(apprRun.json.pendingApprovals[0].id, "appr-1");
    assert.equal(apprRun.json.pendingApprovals[0].toolName, "bash");
    assert.match(apprRun.json.pendingApprovals[0].argumentsPreview, /build-cache/);

    // Once approval/decided is appended, pendingApprovals becomes empty
    mock.liveAgents.get(apprRun.json.sessionId).session.append("approval/decided", {
      id: "appr-1",
      outcome: "allowed-once",
    });
    mock.pendingApprovalsFlagBySession.delete(apprRun.json.sessionId);
    const afterDecisionState = await sockRequest(
      socketPath,
      "GET",
      `/sessions/${encodeURIComponent(apprRun.json.sessionId)}/state`,
      { cwd: beta, token: state.token }
    );
    assert.equal(afterDecisionState.json.pendingApprovals.length, 0);

    // 10. Pending question detection & answer submission
    const askRes = await sockRequest(socketPath, "POST", "/run", {
      cwd: beta, token: state.token,
      body: { workspace: "beta", text: "[ASK] trigger question" },
    });
    assert.equal(askRes.status, 200);
    assert.equal(askRes.json.reason, "input-required");
    assert.equal(askRes.json.pendingQuestions.length, 1);

    const ansRes = await sockRequest(
      socketPath,
      "POST",
      `/sessions/${encodeURIComponent(askRes.json.sessionId)}/answer`,
      {
        cwd: beta, token: state.token,
        body: { callId: "call-q-1", answers: [{ id: "q1", selected: ["yes"] }] },
      }
    );
    assert.equal(ansRes.status, 200);
    assert.equal(ansRes.json.accepted, true);

    // 11. Model reasoningEffort fallback (max -> high with warning)
    const fallbackRes = await sockRequest(socketPath, "POST", "/run", {
      cwd: beta, token: state.token,
      body: {
        workspace: "beta",
        model: "deepseek-v4-preview",
        reasoningEffort: "max",
        text: "test effort fallback",
      },
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.json.model.reasoningEffort, "high");
    assert.ok(fallbackRes.json.warnings.some((w) => w.includes('fell back to "high"')));

    // 12. CLI smoke tests: stream + image + doctor + install-skill
    const { stdout: streamCliOut } = await execFileAsync(process.execPath, [
      CLI_BIN,
      "run",
      "--workspace",
      "alpha",
      "--image",
      samplePngPath,
      "--stream",
      "--json",
      "--state-file",
      statePath,
      "[TOOLS] cli stream with image",
    ], { cwd: alpha });
    const cliFrames = streamCliOut
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.equal(cliFrames[cliFrames.length - 1].type, "done");
    assert.equal(cliFrames[cliFrames.length - 1].imageCount, 1);

    const { stdout: doctorOut } = await execFileAsync(process.execPath, [
      CLI_BIN,
      "doctor",
      "--json",
      "--state-file",
      statePath,
    ]);
    const doctorReport = JSON.parse(doctorOut);
    assert.equal(doctorReport.ok, true);
    assert.ok(doctorReport.checks.some((c) => c.name === "bridge-health" && c.status === "pass"));
    assert.ok(doctorReport.checks.some((c) => c.name === "cc-safety-net" && c.status === "pass"));

    const skillDir = join(tmpDir, "installed-skill");
    const { stdout: installOut } = await execFileAsync(process.execPath, [
      CLI_BIN,
      "install-skill",
      "--target",
      skillDir,
      "--json",
    ]);
    const installRes = JSON.parse(installOut);
    assert.equal(installRes.installed, true);
    const skillText = await readFile(join(skillDir, "SKILL.md"), "utf8");
    assert.match(skillText, /dsh-antigravity\.mjs/);
    assert.match(skillText, /--stream/);
    assert.match(skillText, /--image/);
    assert.match(skillText, /--auto-archive/);

    // Duplicate install without --force fails; with --force succeeds
    await assert.rejects(
      execFileAsync(process.execPath, [CLI_BIN, "install-skill", "--target", skillDir])
    );
    await execFileAsync(process.execPath, [CLI_BIN, "install-skill", "--target", skillDir, "--force"]);
  } finally {
    await dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("HMR overlap safety: disposing older instance does not remove newer instance state", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "dsh-ag-bridge-hmr-"));
  const runtimeDir = join(tmpDir, "runtime");
  const mock = createMockContext();

  const dispose1 = await apply(mock.ctx, { runtimeDir });
  const dispose2 = await apply(mock.ctx, { runtimeDir });

  try {
    await dispose1();
    const state = JSON.parse(await readFile(join(runtimeDir, "state.json"), "utf8"));
    const health = await sockRequest(state.socketPath, "GET", "/health", { token: state.token });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
  } finally {
    await dispose2();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("DSH 0.4.x contract: Workspace environments, public SessionController, title projection, defaultEffort, and setPreset", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "dsh-ag-bridge-v04-"));
  const runtimeDir = join(tmpDir, "runtime");

  const envMap = new Map([
    [
      "env-gamma",
      {
        id: "env-gamma",
        resources: [{ kind: "dir", path: tmpDir }],
      },
    ],
  ]);

  // Note: DSH 0.4+ WorkspaceEntity has NO .path property — only defaultEnvironmentId.
  const workspaces = [
    {
      id: "ws-gamma",
      defaultEnvironmentId: "env-gamma",
      title: "gamma",
      sessionIds: ["session-v04-1"],
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
      async attachSession(sid) {
        if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid);
      },
    },
  ];

  const liveAgents = new Map();
  const sessionEvents = new Map();
  const sessionTitles = new Map([["session-v04-1", "Existing v0.4 Title"]]);
  const sessionPresets = new Map();
  let nextId = 1;

  // DSH 0.4+ PermissionPresetService public API (setPreset only; no legacy set or private apply needed)
  const permissionPresetsService = {
    names: ["read-only", "workspace-write", "danger-full-access"],
    current(session) {
      return sessionPresets.get(session.id) ?? "workspace-write";
    },
    setPreset({ sessionId, preset }) {
      sessionPresets.set(sessionId, preset);
      return { currentValue: preset };
    },
  };

  function makeAgent(sessionId, cwd) {
    const events = sessionEvents.get(sessionId) ?? [];
    sessionEvents.set(sessionId, events);
    let selectedModel = { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "high" };
    const session = {
      id: sessionId,
      header: { id: sessionId, cwd },
      get seq() {
        return events.length;
      },
      append(type, data) {
        const ev = { seq: events.length, type, time: Date.now(), data };
        events.push(ev);
        return ev;
      },
    };
    const agent = {
      id: sessionId,
      status: "idle",
      session,
      ctx: {
        get(key) {
          if (key === "permissionPresets") return permissionPresetsService;
          return undefined;
        },
      },
      model: {
        current() {
          return { ...selectedModel };
        },
        select(sel) {
          selectedModel = { ...sel };
          session.append("model/selection", sel);
        },
      },
    };
    liveAgents.set(sessionId, agent);
    return agent;
  }

  makeAgent("session-v04-1", tmpDir);

  const ctx = {
    effect(fn) {
      return fn();
    },
    get(key) {
      if (key === "logger") return { info() {}, warn() {}, error() {} };
      return undefined;
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      environments: {
        get(id) {
          return envMap.get(id);
        },
        mainDirectory(id) {
          const env = envMap.get(id);
          if (!env) throw new Error(`unknown env ${id}`);
          return env.resources[0].path;
        },
      },
      list() {
        return workspaces;
      },
      get(id) {
        return workspaces.find((w) => w.id === id);
      },
      async resolveByPath(p) {
        if (p.includes("nonexistent")) {
          const err = new Error(`ENOENT: ${p}`);
          err.code = "ENOENT";
          throw err;
        }
        return workspaces.find((w) => envMap.get(w.defaultEnvironmentId)?.resources[0]?.path === p);
      },
      resolveBySession(sid) {
        return workspaces.find((w) => w.sessionIds.includes(sid));
      },
    },
    agents: {
      get(id) {
        return liveAgents.get(id);
      },
      list() {
        return [...liveAgents.values()];
      },
    },
    sessions: {
      get(id) {
        return liveAgents.get(id)?.session;
      },
    },
    llm: {
      listProviders() {
        return [{ id: "deepseek-account", name: "DeepSeek Account" }];
      },
      async listModels(provider) {
        if (provider !== "deepseek-account") throw new Error("unknown provider");
        return [
          {
            provider: "deepseek-account",
            id: "deepseek-flash",
            name: "DeepSeek-V4.1-Flash",
            inputModalities: ["text", "image"],
          },
        ];
      },
      async resolveModelInfo(provider, model) {
        return {
          provider,
          id: model,
          name: "DeepSeek-V4.1-Flash",
          inputModalities: ["text", "image"],
          context: { contextWindow: 1_048_576 },
          reasoning: {
            // DSH 0.4+ uses defaultEffort (NOT default)
            defaultEffort: "medium",
            efforts: [
              { id: "low", name: "Low" },
              { id: "medium", name: "Medium" },
            ],
          },
        };
      },
      async resolveCallConfig(cfg) {
        return cfg;
      },
    },
    // DSH 0.4+ public SessionController methods ONLY (no private commands/stateController/historyController/listState)
    sessionController: {
      async resolveAgent(sessionId) {
        const agent = liveAgents.get(sessionId);
        return agent ? { agent } : { error: { code: "session/not-found", message: "not found" } };
      },
      async list() {
        return {
          items: [...liveAgents.values()].map((a) => ({
            sessionId: a.id,
            agentAvailable: true,
            running: false,
            blank: false,
            updatedAt: Date.now(),
            cwd: a.session.header.cwd,
            projections: {
              kind: "sequenced",
              asOfSeq: a.session.seq - 1,
              values: {
                title: sessionTitles.get(a.id) ?? null,
              },
            },
          })),
        };
      },
      async create({ workspaceId }) {
        const ws = workspaces.find((w) => w.id === workspaceId);
        const sid = `session-v04-new-${nextId++}`;
        makeAgent(sid, envMap.get(ws.defaultEnvironmentId).resources[0].path);
        await ws.attachSession(sid);
        return { sessionId: sid, agentPreset: "standard" };
      },
      async rename({ sessionId, title }) {
        sessionTitles.set(sessionId, title);
        return { title, seq: 1 };
      },
      async prompt(req) {
        const agent = liveAgents.get(req.sessionId);
        const text = req.content.find((p) => p.type === "text")?.text ?? "";
        agent.session.append("turn/start", { turn: 1 });
        agent.session.append("user/message", { source: { kind: "user", rpcId: req.requestId }, content: req.content });
        const cur = agent.model.current();
        agent.session.append("assistant/message", {
          content: [{ type: "text", text: `v04-ok effort=${cur.reasoningEffort}: ${text}` }],
        });
        agent.session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
        return { accepted: true };
      },
      cancel() {
        return { accepted: true };
      },
      async state({ sessionId }) {
        const events = sessionEvents.get(sessionId) ?? [];
        return { cursor: events.length - 1, active: true, running: false, queue: [], pendingInput: [] };
      },
      async wait({ sessionId, afterSeq }) {
        const events = sessionEvents.get(sessionId) ?? [];
        const records = [];
        for (let i = events.length - 1; i > afterSeq; i--) {
          if (events[i].type === "assistant/message") records.push({ type: "event", event: events[i] });
        }
        return {
          reason: "idle",
          state: { cursor: events.length - 1, active: true, running: false, queue: [], pendingInput: [] },
          output: { records, truncated: false },
        };
      },
      async events({ address }) {
        const events = sessionEvents.get(address.sessionId) ?? [];
        return { cursor: events.length - 1, hasMore: false, records: events.map((event) => ({ type: "event", event })) };
      },
      async projections({ sessionId }) {
        return {
          kind: "sequenced",
          asOfSeq: (sessionEvents.get(sessionId)?.length ?? 1) - 1,
          values: {
            title: sessionTitles.get(sessionId) ?? null,
            userQuestions: { active: [], settled: [] },
          },
        };
      },
    },
  };

  const dispose = await apply(ctx, { runtimeDir });
  try {
    const state = JSON.parse(await readFile(join(runtimeDir, "state.json"), "utf8"));
    const tok = state.token;

    // 1. Workspaces resolve path via environments.mainDirectory()
    const wsRes = await sockRequest(state.socketPath, "GET", "/workspaces", { cwd: tmpDir, token: tok });
    assert.equal(wsRes.status, 200);
    assert.equal(wsRes.json.items[0].path, tmpDir);
    assert.equal(wsRes.json.items[0].defaultEnvironmentId, "env-gamma");

    // 2. Non-existent workspace path returns clean 404 with resolved paths (not ENOENT crash / undefined)
    const missingWs = await sockRequest(state.socketPath, "POST", "/sessions", {
      cwd: tmpDir, token: tok,
      body: { workspace: "/tmp/mock-ws/nonexistent-dir" },
    });
    assert.equal(missingWs.status, 404);
    assert.ok(missingWs.json.error.message.includes(tmpDir));
    assert.doesNotMatch(missingWs.json.error.message, /undefined/);

    // 3. Models expose defaultReasoningEffort from reasoning.defaultEffort
    const modelsRes = await sockRequest(state.socketPath, "GET", "/models", { cwd: tmpDir, token: tok });
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.json.models[0].defaultReasoningEffort, "medium");

    // 4. Sessions list extracts title from projections.values.title
    const sessRes = await sockRequest(state.socketPath, "GET", "/sessions?workspace=gamma", { cwd: tmpDir, token: tok });
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.json.items[0].title, "Existing v0.4 Title");
    assert.equal(sessRes.json.workspace.path, tmpDir);

    // 5. Run task using path lookup, public SessionController, setPreset, and defaultEffort fallback (high -> medium)
    const runRes = await sockRequest(state.socketPath, "POST", "/run", {
      cwd: tmpDir, token: tok,
      body: {
        workspace: tmpDir,
        title: "[Antigravity] v0.4 Smoke",
        reasoningEffort: "high",
        text: "ping v0.4",
      },
    });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.json.workspace.path, tmpDir);
    assert.equal(runRes.json.model.reasoningEffort, "medium");
    assert.equal(runRes.json.permission.applied, true);
    assert.equal(runRes.json.permission.preset, "danger-full-access");
    assert.equal(sessionPresets.get(runRes.json.sessionId), "danger-full-access");
    assert.match(runRes.json.replyText, /v04-ok effort=medium: ping v0\.4/);
    assert.ok(runRes.json.warnings.some((w) => w.includes('fell back to "medium"')));

    // 6. Session state reads title from projections.values.title & workspace path via resolveBySession
    const stRes = await sockRequest(
      state.socketPath,
      "GET",
      `/sessions/${encodeURIComponent(runRes.json.sessionId)}/state`,
      { cwd: tmpDir, token: tok }
    );
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.title, "[Antigravity] v0.4 Smoke");
    assert.equal(stRes.json.workspace.path, tmpDir);
  } finally {
    await dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

function fixture() {
  const mock = createMockContext();
  const service = new AntigravityBridgeService(mock.ctx);
  const sid = "session-existing-1";
  const agent = mock.liveAgents.get(sid);
  const controller = mock.ctx.sessionController;
  const send = (options = {}) => service.runTask({ sessionId: sid, text: "mock", ...options });
  return { mock, service, sid, agent, controller, send };
}

test("explicit permissions must be confirmed before the prompt or model selection", async () => {
  for (const failure of ["absent", "unsupported", "throws", "ignored", "unknown"]) {
    const { mock, agent, send, sid } = fixture();
    const previous = agent.model.current();
    mock.sessionPresets.set(sid, "danger-full-access");
    const presets = agent.ctx.get("permissionPresets");
    if (failure === "absent") agent.ctx.get = () => undefined;
    if (failure === "unsupported") presets.names = ["workspace-write"];
    if (failure === "throws") presets.apply = async () => { throw new Error("denied"); };
    if (failure === "ignored") presets.apply = () => {};
    if (failure === "unknown") delete presets.current;
    await assert.rejects(send({ permissionPreset: "read-only", model: "deepseek-flash", provider: "deepseek-account" }),
      { code: "bridge/permission-not-applied" });
    assert.equal(mock.receivedPrompts.length, 0);
    assert.deepEqual(agent.model.current(), previous);
  }
});

test("require a unique workspace and check session ownership before any writes", async () => {
  const { mock, service, send, sid } = fixture();
  await assert.rejects(send({ workspace: "beta", permissionPreset: "read-only" }), { code: "bridge/workspace-mismatch" });
  assert.equal(mock.sessionPresets.has(sid), false);
  mock.workspaces[1].title = "Alpha";
  mock.workspaces[1].path = mock.workspaces[0].path;
  for (const ref of ["alpha", "ALPHA", mock.workspaces[0].path]) {
    await assert.rejects(service.resolveWorkspace(ref), { code: "bridge/ambiguous-workspace" });
  }
  await assert.rejects(send({ workspace: "ws-alpha" }), { code: "bridge/workspace-mismatch" });
  assert.equal(mock.receivedPrompts.length, 0);
  // Restore distinct paths while keeping duplicate titles: explicit workspace ID resolves unambiguously.
  mock.workspaces[1].path = MOCK_BETA_PATH;
  assert.equal((await send({ workspace: "ws-alpha" })).accepted, true);
});

test("validate input before creating a session and keep a custom model on effort-only follow-up", async () => {
  const { mock, service } = fixture();
  for (const opts of [{ images: ["missing-file.png"] }, { images: "bad" }, { text: " " }]) {
    await assert.rejects(service.runTask({ workspace: "beta", ...opts }));
  }
  assert.equal(mock.workspaces[1].sessionIds.length, 0);
  const info = await service.createSession({ workspace: "beta", model: "deepseek-v4-preview", reasoningEffort: "medium" });
  const result = await service.promptSession(info.sessionId, { text: "mock", reasoningEffort: "high" });
  assert.deepEqual(result.model, { ...info.model, reasoningEffort: "high" });
});

test("session admission is exclusive, separate sessions and later steering stay available", async () => {
  const { mock, controller, send, service, agent } = fixture();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const prompt = controller.commands.prompt;
  controller.commands.prompt = async (req, source) => {
    if (req.sessionId === agent.id) { entered.resolve(); await release.promise; }
    return prompt(req, source);
  };
  const first = send({ client: "codex" });
  await entered.promise;
  try {
    await assert.rejects(send({ client: "antigravity", permissionPreset: "workspace-write" }),
      { code: "bridge/session-busy" });
    assert.equal((await service.runTask({ workspace: "beta", text: "other" })).accepted, true);
  } finally {
    release.resolve();
  }
  assert.equal((await first).turnReason, "completed");
  agent.status = "running";
  await assert.rejects(send({ permissionPreset: "read-only" }), { code: "bridge/session-busy" });
  assert.equal((await send({ mode: "steer", wait: false })).mode, "steer");
  assert.equal(mock.receivedPrompts.length, 3);
});

test("archive only a verified completion of this request, with no pending input", async () => {
  for (const kind of ["completed", "error", "aborted", "blocked", "max-tokens", "continued", "other",
    "superseded", "no-history", "no-projections", "no-turn", "cursor-changed"]) {
    const { controller, agent, send } = fixture();
    controller.commands.prompt = async (_req, source) => {
      agent.session.append("turn/start", { turn: 1 });
      agent.session.append("user/message", { source: kind === "other" ? { kind: "user", rpcId: "other" } : source });
      agent.session.append("assistant/message", { content: "partial" });
      if (kind !== "no-turn") agent.session.append("turn/end", {
        turn: 1, reason: { kind: ["error", "aborted", "blocked", "max-tokens"].includes(kind) ? kind : "completed" },
      });
      if (kind === "superseded") {
        agent.session.append("turn/start", { turn: 2 });
        agent.session.append("turn/end", { turn: 2, reason: { kind: "completed" } });
      }
      if (kind === "cursor-changed") {
        controller.state = async () => ({ cursor: 99, running: false });
      }
      return { accepted: true };
    };
    if (kind === "no-history") controller.events = async () => { throw new Error("no history"); };
    if (kind === "no-projections") controller.projections = async () => { throw new Error("no projections"); };
    if (kind === "continued") controller.projections = async () => ({
      values: { userQuestions: { active: [{ callId: "q", state: "continued" }] } },
    });
    const result = await send({ autoArchive: true });
    assert.equal(result.archived, kind === "completed", kind);
    if (kind === "continued") assert.equal(result.pendingQuestions.length, 1);
    if (kind === "superseded") {
      assert.equal(result.superseded, true);
      assert.equal(result.replyText, "");
    }
    if (kind === "error") assert.equal(result.turnReason, "error");
  }
});

test("never turn an unstarted or rejected request into idle success", async () => {
  const { controller, send } = fixture();
  controller.commands.prompt = async () => ({ accepted: false });
  await assert.rejects(send(), { code: "bridge/prompt-rejected" });
  controller.commands.prompt = async () => ({ accepted: true });
  const result = await send({ timeoutMs: 30, autoArchive: true });
  assert.equal(result.reason, "timeout");
  assert.equal(result.archived, false);
  assert.ok(result.durationMs >= 25);
});

test("foreground questions go to Desktop, and a host rejection cannot appear accepted", async () => {
  const { mock, service, sid, agent, send } = fixture();
  await send({ text: "[ASK] [OPEN]" });
  const answer = { callId: "call-q-1", answers: [{ id: "q1", selected: ["yes"] }] };
  await assert.rejects(service.answerQuestion(sid, answer), { code: "bridge/question-open" });
  assert.equal(mock.answeredCalls.length, 0);
  await send({ text: "[ASK]" });
  agent.ctx.get("userQuestions").answer = async () => false;
  await assert.rejects(service.answerQuestion(sid, answer), { code: "bridge/answer-rejected" });
});

test("doctor cannot pass unrelated model providers as official", async () => {
  const { service, mock } = fixture();
  mock.ctx.llm.adapters = new Map([["local-only", {}]]);
  mock.ctx.llm.listModels = async () => [{ id: "local" }];
  assert.deepEqual((await service.health()).officialModels, []);
  assert.equal((await service.listModels({ all: true })).models[0].provider, "local-only");
});

test("Codex and Antigravity share one socket, keep separate skills and explicitly hand off a session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-clients-"));
  const { mock } = fixture();
  mock.workspaces[0].path = dir;
  const dispose = await apply(mock.ctx, { runtimeDir: join(dir, "antigravity-bridge") });
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, DSH_HOME: dir };
  const cli = async (...args) => JSON.parse((await execFileAsync(process.execPath,
    [CLI_BIN, ...args, "--json"], { env, cwd: dir })).stdout);
  try {
    const original = await cli("install-skill");
    const before = await readFile(original.skillPath, "utf8");
    const codex = await cli("install-skill", "--client", "codex");
    assert.equal(codex.skillPath, join(dir, ".agents", "skills", "dsh-codex-bridge", "SKILL.md"));
    assert.equal(await readFile(original.skillPath, "utf8"), before);
    assert.equal(codex.cliPath, original.cliPath);
    assert.match(await readFile(codex.skillPath, "utf8"), /--client codex/);
    const doctor = await cli("doctor", "--client", "codex");
    assert.ok(doctor.checks.some((c) => c.name === "codex-skill" && c.status === "pass"));
    const [a, b] = await Promise.all(["codex", "antigravity"].map((client) =>
      cli("run", "--client", client, "--workspace", "alpha", "--title", "Review", "--permission", "read-only", "mock")
    ));
    assert.notEqual(a.sessionId, b.sessionId);
    assert.equal(a.title, "[Codex] Review");
    assert.equal(b.title, "[Antigravity] Review");
    assert.match(a.requestId, /^codex-/);
    assert.match(b.requestId, /^ag-/);
    assert.equal(a.turnReason, "completed");
    const follow = await cli("send", "--client", "codex", b.sessionId, "--workspace", "ws-alpha", "follow-up");
    assert.equal(follow.sessionId, b.sessionId);
    assert.equal(follow.client, "codex");
    const prior = await cli("wait", b.sessionId, "--after-seq", String(b.beforeSeq), "--request-id", b.requestId);
    assert.equal(prior.superseded, true);
    assert.equal(prior.replyText, "");
    const latest = await cli("wait", b.sessionId, "--after-seq", String(b.beforeSeq), "--request-id", follow.requestId);
    assert.equal(latest.verified, true);
    assert.equal(latest.replyText, follow.replyText);
    const unknown = await cli("wait", b.sessionId, "--request-id", "unknown");
    assert.equal(unknown.replyText, "");
    assert.equal(unknown.verified, false);
    assert.equal((await cli("status", b.sessionId)).title, b.title);
    await assert.rejects(cli("send", "--client", "codex", b.sessionId, "--workspace", "beta", "wrong"), /workspace-mismatch/);
    await assert.rejects(cli("install-skill", "--client", "typo"), /client must be/);
    assert.equal(mock.receivedPrompts.length, 3);
  } finally {
    await dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("context-only queue items do not block reconfigure, tilde paths expand, and invalid model/permission do not create orphan sessions", async () => {
  const { mock, service, controller, sid, send } = fixture();

  // 1. A placement="context" queue notice (e.g. from DSH /permission) does not block send --permission,
  //    while a real queued user item still rejects with bridge/session-busy.
  const baseState = controller.stateController.state.bind(controller.stateController);
  controller.stateController.state = async (req) => ({
    ...(await baseState(req)),
    queue: [{ id: "ctx-1", placement: "context", content: [{ type: "text", text: "policy notice" }] }],
  });
  const okWithContext = await send({ permissionPreset: "read-only" });
  assert.equal(okWithContext.accepted, true);
  assert.equal(okWithContext.permission.preset, "read-only");

  controller.stateController.state = async (req) => ({
    ...(await baseState(req)),
    queue: [{ id: "q-1", placement: "queued", content: [{ type: "text", text: "pending user work" }] }],
  });
  await assert.rejects(send({ permissionPreset: "workspace-write" }), { code: "bridge/session-busy" });

  // 2. Tilde workspace path expands against homedir().
  const homeWsPath = join(homedir(), "dsh-tilde-test-workspace");
  mock.workspaces[1].path = homeWsPath;
  const resolved = await service.resolveWorkspace("~/dsh-tilde-test-workspace");
  assert.equal(resolved.id, "ws-beta");

  // 3. Invalid model or invalid permission (when root permissionPresets is mounted) fails before creating a session.
  const beforeCount = mock.workspaces[1].sessionIds.length;
  await assert.rejects(
    service.runTask({ workspace: "beta", model: "nonexistent-model", text: "hello" }),
    /Unable to resolve model/
  );
  assert.equal(mock.workspaces[1].sessionIds.length, beforeCount);

  const origGet = mock.ctx.get.bind(mock.ctx);
  mock.ctx.get = (key) => {
    if (key === "permissionPresets") return mock.liveAgents.get(sid).ctx.get("permissionPresets");
    return origGet(key);
  };
  await assert.rejects(
    service.runTask({ workspace: "beta", permissionPreset: "typo-preset", text: "hello" }),
    { code: "bridge/permission-not-applied" }
  );
  assert.equal(mock.workspaces[1].sessionIds.length, beforeCount);
});

test("caller directory uses the nearest registered real ancestor, with no fallbacks", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-scope-"));
  try {
    const { service, mock } = fixture();
    const [outer, inner] = mock.workspaces;
    outer.path = join(root, "project");
    inner.path = join(outer.path, "nested");
    const child = join(inner.path, "sub");
    const sibling = join(root, "project-two");
    await mkdir(child, { recursive: true });
    await mkdir(sibling);
    const match = (cwd) => service.workspaceForDirectory(cwd);
    assert.equal((await match(outer.path)).id, outer.id);
    assert.equal((await match(child)).id, inner.id);
    await assert.rejects(match(sibling), { code: "bridge/workspace-not-registered" });
    await assert.rejects(match("relative"), { code: "bridge/cwd-required" });
    await assert.rejects(match(join(root, "missing")), { code: "bridge/invalid-cwd" });
    const alias = join(outer.path, "alias");
    await symlink(sibling, alias, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(match(alias), { code: "bridge/workspace-not-registered" });
    inner.path = outer.path;
    await assert.rejects(match(child), { code: "bridge/ambiguous-workspace" });
    mock.workspaces.pop();
    await assert.rejects(match(sibling), { code: "bridge/workspace-not-registered" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI and socket enforce one existing workspace on creation, handoff, reads and controls", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-registered-"));
  const { mock, sid, service } = fixture();
  const [alpha, beta] = mock.workspaces;
  alpha.path = join(root, "项目 A");
  beta.path = join(root, "项目 B");
  const child = join(beta.path, "component");
  await mkdir(alpha.path);
  await mkdir(child, { recursive: true });
  let registrations = 0;
  mock.ctx.workspaceRegistry.create = () => { registrations++; throw new Error("unexpected creation"); };
  const runtimeDir = join(root, "runtime");
  const dispose = await apply(mock.ctx, { runtimeDir });
  try {
    const statePath = join(runtimeDir, "state.json");
    const { socketPath, token } = JSON.parse(await readFile(statePath, "utf8"));
    const cli = async (cwd, ...args) => JSON.parse((await execFileAsync(process.execPath,
      [CLI_BIN, "--state-file", statePath, "--json", ...args], { cwd })).stdout);
    const request = (method, path, body, cwd = child) =>
      sockRequest(socketPath, method, path, { token, body, cwd });

    for (const client of ["antigravity", "codex"]) {
      const current = await cli(child, "--client", client, "workspace");
      assert.equal(current.workspace.workspaceId, beta.id);
      await assert.rejects(cli(root, "run", "--client", client, "--workspace", "beta", "test"), /workspace-not-registered/);
      await assert.rejects(cli(child, "run", "--client", client, "--workspace", alpha.id, "test"), /workspace-mismatch/);
      await assert.rejects(cli(child, "send", sid, "--client", client, "test"), /workspace-mismatch/);
    }
    await assert.rejects(cli(child, "run", "--create-workspace", "test"), /creation is disabled/);
    await assert.rejects(cli(child, "create", "--create-workspace=true"), /creation is disabled/);
    await assert.rejects(cli(child, "run", "--session", sid, "test"), /workspace-mismatch/);
    await assert.rejects(cli(child, "sessions", "--workspace", alpha.id), /workspace-mismatch/);
    await assert.rejects(cli(child, "create", "--workspace", alpha.path), /workspace-mismatch/);
    assert.equal((await cli(child, "sessions")).items.length, 0);

    const missingHeader = await sockRequest(socketPath, "POST", "/run",
      { token, body: { workspace: alpha.id, text: "legacy" } });
    assert.equal(missingHeader.json.error.code, "bridge/cwd-required");
    const crossStream = await request("POST", "/run", { sessionId: sid, stream: true, text: "test" });
    assert.equal(crossStream.status, 409);
    assert.equal(crossStream.json.error.code, "bridge/workspace-mismatch");
    for (const path of ["/sessions", "/run"]) {
      const create = await request("POST", path, { workspace: root, createWorkspaceIfMissing: true, text: "test" });
      assert.equal(create.json.error.code, "bridge/workspace-creation-disabled");
      const cross = await request("POST", path, { workspace: alpha.id, text: "test", stream: true });
      assert.equal(cross.json.error.code, "bridge/workspace-mismatch");
    }
    for (const [method, actions] of [
      ["GET", ["state", "history", "stream"]],
      ["POST", ["prompt", "wait", "cancel", "rename", "archive", "unarchive", "pin", "unpin", "answer"]],
    ]) {
      for (const action of actions) {
        const reply = await request(method, `/sessions/${sid}/${action}`, method === "POST" ? { text: "test" } : undefined);
        assert.equal(reply.json.error.code, "bridge/workspace-mismatch", action);
      }
    }
    await assert.rejects(service.runTask({ workspace: root, createWorkspaceIfMissing: true, text: "test" }));
    assert.equal(registrations, 0);
    assert.equal(mock.receivedPrompts.length, 0);
    assert.deepEqual(alpha.sessionIds, [sid]);
    assert.deepEqual(beta.sessionIds, []);

    const created = await cli(child, "create", "--client", "antigravity", "--permission", "read-only");
    assert.equal(created.workspace.workspaceId, beta.id);
    const same = await cli(beta.path, "send", created.sessionId, "--client", "codex", "mock");
    assert.equal(same.verified, true);
    const task = await cli(child, "run", "--client", "codex", "--permission", "read-only", "mock");
    assert.equal(task.workspace.workspaceId, beta.id);
    const local = await cli(child, "sessions");
    assert.equal(local.items.length, 2);
    assert.ok(local.items.every((s) => s.workspaceId === beta.id));
    assert.equal(registrations, 0);
  } finally {
    await dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("v0.5.1 live workingDirectory drift guard blocks mismatched online/offline/resumed/remote sessions before writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-wd-guard-"));
  const dirA = join(root, "ws-a");
  const dirB = join(root, "ws-b");
  const worktreeDir = join(root, "external-worktree");
  await mkdir(dirA);
  await mkdir(dirB);
  await mkdir(worktreeDir);

  const { mock, sid, service, agent } = fixture();
  mock.workspaces[0].path = dirA;
  mock.workspaces[1].path = dirB;
  agent.session.header.cwd = dirA;

  let liveCwd = dirA;
  let remoteHost = undefined;
  let projectedCwd = dirA;
  mock.ctx.workingDirectory = {
    get: () => liveCwd,
    host: () => remoteHost,
  };
  const origProjections = mock.ctx.sessionController.historyController.projections;
  mock.ctx.sessionController.historyController.projections = async (req) => {
    const base = await origProjections(req);
    return {
      ...base,
      values: { ...base.values, workingDirectory: projectedCwd },
    };
  };

  const runtimeDir = join(root, "runtime");
  const dispose = await apply(mock.ctx, { runtimeDir });
  try {
    const state = JSON.parse(await readFile(join(runtimeDir, "state.json"), "utf8"));
    const call = (method, path, body, cwd = dirA) =>
      sockRequest(state.socketPath, method, path, { token: state.token, body, cwd });

    // 1. Live session registered in A but working in B -> 409 before permission/model changes or prompt delivery
    liveCwd = dirB;
    const switched = await call("POST", `/sessions/${sid}/prompt`, {
      client: "codex",
      permissionPreset: "read-only",
      text: "should be blocked",
      wait: false,
    });
    assert.equal(switched.status, 409);
    assert.equal(switched.json.error.code, "bridge/workspace-mismatch");
    assert.equal(mock.receivedPrompts.length, 0);
    assert.equal(mock.sessionPresets.has(sid), false);

    // 2. Live session moved to an unregistered external worktree -> 409
    liveCwd = worktreeDir;
    const wtBlocked = await call("GET", `/sessions/${sid}/state`);
    assert.equal(wtBlocked.status, 409);
    assert.equal(wtBlocked.json.error.code, "bridge/workspace-mismatch");

    // 3. Live session targeting non-local execution host -> 409
    liveCwd = dirA;
    remoteHost = { id: "ssh-1", cwd: "/remote/repo" };
    const remoteBlocked = await call("GET", `/sessions/${sid}/state`);
    assert.equal(remoteBlocked.status, 409);
    assert.equal(remoteBlocked.json.error.code, "bridge/workspace-mismatch");
    remoteHost = undefined;

    // 4. Offline session whose persisted workingDirectory projection is B -> blocked before resuming
    mock.liveAgents.delete(sid);
    projectedCwd = dirB;
    let resumeCalls = 0;
    const origResolve = mock.ctx.sessionController.resolveAgent;
    mock.ctx.sessionController.resolveAgent = async (id) => {
      resumeCalls++;
      mock.liveAgents.set(sid, agent);
      return origResolve(id);
    };
    const offlineBlocked = await call("POST", `/sessions/${sid}/prompt`, {
      text: "offline drift",
      wait: false,
    });
    assert.equal(offlineBlocked.status, 409);
    assert.equal(offlineBlocked.json.error.code, "bridge/workspace-mismatch");
    assert.equal(resumeCalls, 0);

    // 5. Offline projection says A, but resuming reveals live cwd drifted to B -> re-check blocks before writes
    projectedCwd = dirA;
    liveCwd = dirB;
    const resumedBlocked = await call("POST", `/sessions/${sid}/prompt`, {
      permissionPreset: "read-only",
      text: "post-resume drift",
      wait: false,
    });
    assert.equal(resumedBlocked.status, 409);
    assert.equal(resumedBlocked.json.error.code, "bridge/workspace-mismatch");
    assert.equal(resumeCalls, 1);
    assert.equal(mock.receivedPrompts.length, 0);
    assert.equal(mock.sessionPresets.has(sid), false);

    // 6. Matching live cwd in A succeeds cleanly
    liveCwd = dirA;
    const ok = await call("POST", `/sessions/${sid}/prompt`, {
      client: "antigravity",
      text: "safe in A",
      wait: false,
    });
    assert.equal(ok.status, 200);
    assert.equal(mock.receivedPrompts.length, 1);

    // 7. Missing workingDirectory service + projection read failure fails closed (409),
    //    even if session header cwd drifted to B.
    const savedWd = mock.ctx.workingDirectory;
    const savedProj = mock.ctx.sessionController.historyController.projections;
    delete mock.ctx.workingDirectory;
    agent.session.header.cwd = dirB;
    mock.ctx.sessionController.historyController.projections = async () => {
      throw new Error("projection unavailable");
    };
    const failClosed = await call("POST", `/sessions/${sid}/prompt`, {
      permissionPreset: "read-only",
      text: "must fail closed",
      wait: false,
    });
    assert.equal(failClosed.status, 409);
    assert.equal(failClosed.json.error.code, "bridge/workspace-mismatch");
    assert.equal(mock.receivedPrompts.length, 1);
    assert.equal(mock.sessionPresets.has(sid), false);
    mock.ctx.workingDirectory = savedWd;
    mock.ctx.sessionController.historyController.projections = savedProj;
    agent.session.header.cwd = dirA;

    // 8. answerQuestion re-verifies live workingDirectory after resuming an offline session.
    const origProjWithQuestion = mock.ctx.sessionController.historyController.projections;
    mock.ctx.sessionController.historyController.projections = async (req) => {
      const base = await origProjWithQuestion(req);
      return {
        ...base,
        values: {
          ...base.values,
          userQuestions: {
            active: [{ callId: "call-q-drift", state: "continued", questions: [{ id: "q1", question: "Proceed?" }] }],
            settled: [],
          },
        },
      };
    };

    // Offline projection says B -> direct service.answerQuestion blocks before resuming.
    mock.liveAgents.delete(sid);
    projectedCwd = dirB;
    liveCwd = dirB;
    const resumeBeforeDirect = resumeCalls;
    await assert.rejects(
      service.answerQuestion(sid, {
        workspace: mock.workspaces[0].id,
        callId: "call-q-drift",
        answers: [{ id: "q1", selected: ["yes"] }],
      }),
      { code: "bridge/workspace-mismatch" }
    );
    assert.equal(resumeCalls, resumeBeforeDirect);
    assert.equal(mock.answeredCalls.length, 0);

    // Offline projection says A, but resuming reveals live cwd is B -> 409 and no answer submitted.
    mock.liveAgents.delete(sid);
    projectedCwd = dirA;
    liveCwd = dirB;
    const answerDrift = await call("POST", `/sessions/${sid}/answer`, {
      callId: "call-q-drift",
      answers: [{ id: "q1", selected: ["yes"] }],
    });
    assert.equal(answerDrift.status, 409);
    assert.equal(answerDrift.json.error.code, "bridge/workspace-mismatch");
    assert.equal(mock.answeredCalls.length, 0);

    // Control: offline projection says A and live cwd remains A -> 200 and answer submitted.
    mock.liveAgents.delete(sid);
    projectedCwd = dirA;
    liveCwd = dirA;
    const answerOk = await call("POST", `/sessions/${sid}/answer`, {
      callId: "call-q-drift",
      answers: [{ id: "q1", selected: ["yes"] }],
    });
    assert.equal(answerOk.status, 200);
    assert.equal(mock.answeredCalls.length, 1);
  } finally {
    await dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("v0.5.1 outcome attribution, goal protection, compact-checkpoint, timeout questions, turnError, stream requestId, and HTTP errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-v051-"));
  const dirA = join(root, "ws-a");
  await mkdir(dirA);

  const { mock, sid, service, agent } = fixture();
  mock.workspaces[0].path = dirA;
  agent.session.header.cwd = dirA;

  let records = [];
  let pending = [];
  let goalProj = null;
  let liveGoal = undefined;
  let waitReason = "idle";
  let failProjections = false;
  let archiveCalls = 0;

  const add = (type, data, extra = {}) =>
    records.push({ event: { type, seq: records.length, time: Date.now(), data, ...extra } });
  const appendTurn = (source, text, ending = { kind: "completed" }) => {
    add("turn/start", { turn: 1 });
    add("user/message", { source, content: [{ type: "text", text: "prompt" }] }, { surfaceOp: "append" });
    add("assistant/message", { content: [{ type: "text", text }] });
    add("turn/end", { turn: 1, reason: ending });
  };
  const reset = () => {
    records = [];
    pending = [];
    goalProj = null;
    liveGoal = undefined;
    waitReason = "idle";
    failProjections = false;
    appendTurn({ kind: "user", rpcId: "req-1" }, "first reply");
  };

  mock.ctx.goals = {
    get: () => liveGoal,
  };
  mock.ctx.workspaceRegistry.archiveSession = async () => {
    archiveCalls++;
  };
  mock.ctx.sessionController.stateController.state = async () => ({
    cursor: records.length - 1,
    active: true,
    running: waitReason === "timeout",
    queue: [],
    pendingInput: [],
  });
  mock.ctx.sessionController.stateController.wait = async () => ({
    reason: waitReason,
    state: {
      cursor: records.length - 1,
      active: true,
      running: waitReason === "timeout",
      queue: [],
      pendingInput: [],
    },
    output: {
      records: records.filter((r) => r.event.type === "assistant/message").reverse(),
      truncated: false,
    },
  });
  mock.ctx.sessionController.historyController.events = async () => ({
    cursor: records.length - 1,
    hasMore: false,
    records,
  });
  mock.ctx.sessionController.historyController.projections = async () => {
    if (failProjections) throw new Error("projection store offline");
    return {
      kind: "sequenced",
      asOfSeq: records.length - 1,
      values: {
        title: "v0.5.1 Test",
        userQuestions: { active: pending, settled: [] },
        goal: goalProj,
      },
    };
  };
  mock.ctx.sessionController.commands.prompt = async (req) => {
    appendTurn({ kind: "user", rpcId: req.requestId }, "run reply");
    return { accepted: true };
  };

  const runtimeDir = join(root, "runtime");
  const dispose = await apply(mock.ctx, { runtimeDir });
  try {
    const state = JSON.parse(await readFile(join(runtimeDir, "state.json"), "utf8"));
    const call = (method, path, body) =>
      sockRequest(state.socketPath, method, path, { token: state.token, body, cwd: dirA });

    // 1. Unbound wait (no requestId) reports session result but verified is strictly false
    reset();
    const unbound = await service.waitSession(sid, {});
    assert.equal(unbound.turnReason, "completed");
    assert.equal(unbound.replyText, "first reply");
    assert.equal(unbound.verified, false);

    // 2. Bound wait with matching requestId -> verified true
    const bound = await service.waitSession(sid, { requestId: "req-1" });
    assert.equal(bound.verified, true);
    assert.equal(bound.replyText, "first reply");
    assert.equal(bound.turnError, null);

    // 3. Stream endpoint forwards requestId & preserves afterSeq
    const badStream = await call("GET", `/sessions/${sid}/stream?afterSeq=-1&requestId=unrelated`);
    assert.equal(badStream.status, 200);
    const badDone = badStream.frames.at(-1);
    assert.equal(badDone.type, "done");
    assert.equal(badDone.verified, false);
    assert.equal(badDone.replyText, "");

    const goodStream = await call("GET", `/sessions/${sid}/stream?afterSeq=-1&requestId=req-1`);
    assert.equal(goodStream.status, 200);
    const goodDone = goodStream.frames.at(-1);
    assert.equal(goodDone.verified, true);
    assert.equal(goodDone.replyText, "first reply");

    // 4. Replace-surface compact-checkpoint after turn/end does not wipe turnReason/verified
    add("user/message", { source: { kind: "compact-checkpoint" }, content: [] }, { surfaceOp: "replace" });
    const afterCompact = await service.waitSession(sid, { requestId: "req-1" });
    assert.equal(afterCompact.turnReason, "completed");
    assert.equal(afterCompact.verified, true);
    assert.equal(afterCompact.replyText, "first reply");

    // 5. DSH goal continuation preserves original bounded reply & turnReason, sets goalContinued=true, verified=false
    reset();
    appendTurn({ kind: "goal", goalId: "g-1", round: 1, revision: 1 }, "goal round text");
    const afterGoal = await service.waitSession(sid, { requestId: "req-1" });
    assert.equal(afterGoal.turnReason, "completed");
    assert.equal(afterGoal.superseded, false);
    assert.equal(afterGoal.goalContinued, true);
    assert.equal(afterGoal.verified, false);
    assert.equal(afterGoal.replyText, "first reply");

    // 6. User prompt after goal (or goal after user prompt) stays permanently superseded
    appendTurn({ kind: "user", rpcId: "req-2" }, "another user");
    appendTurn({ kind: "goal", goalId: "g-1", round: 2, revision: 1 }, "later goal");
    const afterUserThenGoal = await service.waitSession(sid, { requestId: "req-1" });
    assert.equal(afterUserThenGoal.superseded, true);
    assert.equal(afterUserThenGoal.turnReason, null);
    assert.equal(afterUserThenGoal.replyText, "");
    assert.equal(afterUserThenGoal.verified, false);

    // 7. turn/end reason.error surfaces in history formatter AND waitSession().turnError (verified=true when bound)
    records = [];
    appendTurn({ kind: "user", rpcId: "req-1" }, "partial", {
      kind: "error",
      error: { message: "DeepSeek stream idle timeout", code: "TIMEOUT" },
    });
    const histRes = await service.getSessionHistory(sid, { limit: 10 });
    const endRec = histRes.records.at(-1);
    assert.equal(endRec.type, "turn/end");
    assert.equal(endRec.error.code, "TIMEOUT");
    assert.equal(endRec.error.message, "DeepSeek stream idle timeout");
    const errWait = await service.waitSession(sid, { requestId: "req-1" });
    assert.equal(errWait.turnReason, "error");
    assert.equal(errWait.verified, true);
    assert.equal(errWait.turnError.code, "TIMEOUT");

    // 8. Timeout populates continued pendingQuestions; failed projection read marks questionsUnknown=true
    reset();
    waitReason = "timeout";
    pending = [{ callId: "q-cont", state: "continued", questions: [{ id: "q1", question: "Proceed?" }] }];
    const timedOut = await service.waitSession(sid, { requestId: "req-1" });
    assert.equal(timedOut.reason, "timeout");
    assert.equal(timedOut.verified, false);
    assert.equal(timedOut.pendingQuestions.length, 1);
    assert.equal(timedOut.pendingQuestions[0].callId, "q-cont");
    assert.equal(timedOut.questionsUnknown, undefined);

    failProjections = true;
    const timedOutUnknown = await service.waitSession(sid, { requestId: "req-1" });
    assert.equal(timedOutUnknown.pendingQuestions.length, 0);
    assert.equal(timedOutUnknown.questionsUnknown, true);
    assert.match(timedOutUnknown.inspectionError, /projection store offline/);

    // 9. Active armed goal during idle gap blocks verified and auto-archive
    reset();
    goalProj = { goal: { phase: "active", id: "g-1", revision: 1 }, roundsStarted: 0 };
    liveGoal = { phase: "active", activation: "armed", id: "g-1", revision: 1 };
    const idleGap = await service.runTask({
      sessionId: sid,
      workspace: mock.workspaces[0].id,
      text: "kick off goal",
      autoArchive: true,
    });
    assert.equal(idleGap.verified, false);
    assert.equal(idleGap.goalActive, true);
    assert.equal(idleGap.archived, false);
    assert.equal(archiveCalls, 0);

    // 10. Explicit HTTP status mapping for DSH native errors and invalid percent-encoding
    const badPct = await call("GET", "/sessions/%ZZ/state");
    assert.equal(badPct.status, 400);
    assert.equal(badPct.json.error.code, "bridge/invalid-session-id");

    const userQuestions = agent.ctx.get("userQuestions");
    const cases = [
      { target: "archive", route: "archive", body: {}, err: Object.assign(new Error("active"), { name: "WorkspaceActiveSessionError" }), status: 409, code: "WorkspaceActiveSessionError" },
      { target: "archive", route: "archive", body: {}, err: Object.assign(new Error("archived"), { name: "WorkspaceArchivedSessionPinError" }), status: 409, code: "WorkspaceArchivedSessionPinError" },
      { target: "archive", route: "archive", body: {}, err: Object.assign(new Error("unknown"), { name: "WorkspaceUnknownSessionError" }), status: 404, code: "WorkspaceUnknownSessionError" },
      { target: "answer", route: "answer", body: { callId: "q-1", answers: [{ id: "a", selected: ["yes"] }] }, err: Object.assign(new Error("bad answer"), { name: "UserQuestionError", code: "BAD_ANSWER" }), status: 400, code: "BAD_ANSWER" },
      { target: "answer", route: "answer", body: { callId: "q-1", answers: [{ id: "a", selected: ["yes"] }] }, err: Object.assign(new Error("queued"), { name: "UserQuestionError", code: "REPLY_QUEUED" }), status: 409, code: "REPLY_QUEUED" },
    ];
    for (const c of cases) {
      if (c.target === "archive") {
        mock.ctx.workspaceRegistry.archiveSession = async () => {
          throw c.err;
        };
      } else {
        userQuestions.answer = async () => {
          throw c.err;
        };
      }
      const resp = await call("POST", `/sessions/${sid}/${c.route}`, c.body);
      assert.equal(resp.status, c.status, c.code);
      assert.equal(resp.json.error.code, c.code);
    }

    // 11. Auto-archive TOCTOU guard: a new turn completing during the final projection check
    //     prevents archiving even when projections return stale asOfSeq.
    mock.ctx.workspaceRegistry.archiveSession = async () => {
      archiveCalls++;
    };
    const baseProjFn = mock.ctx.sessionController.historyController.projections;
    const basePromptFn = mock.ctx.sessionController.commands.prompt;
    for (const staleAsOfSeq of [false, true]) {
      reset();
      archiveCalls = 0;
      let prompted = false;
      let postPromptProjReads = 0;
      mock.ctx.sessionController.commands.prompt = async (req) => {
        const res = await basePromptFn(req);
        prompted = true;
        return res;
      };
      mock.ctx.sessionController.historyController.projections = async (req) => {
        const snapCursor = records.length - 1;
        if (prompted && ++postPromptProjReads === 2) {
          appendTurn({ kind: "user", rpcId: "interleaved-req" }, "interleaved reply");
        }
        const res = await baseProjFn(req);
        return staleAsOfSeq ? { ...res, asOfSeq: snapCursor } : res;
      };
      const raced = await service.runTask({
        sessionId: sid,
        workspace: mock.workspaces[0].id,
        requestId: "toctou-req",
        text: "archive me if idle",
        autoArchive: true,
      });
      assert.equal(postPromptProjReads, 2, `staleAsOfSeq=${staleAsOfSeq}`);
      assert.equal(raced.archived, false, `staleAsOfSeq=${staleAsOfSeq}`);
      assert.equal(archiveCalls, 0, `staleAsOfSeq=${staleAsOfSeq}`);
    }
    mock.ctx.sessionController.commands.prompt = basePromptFn;
    mock.ctx.sessionController.historyController.projections = baseProjFn;

    // 12. Long goal continuations that push original replies out of waitResult.output's tail
    //     still recover the bounded original reply from durable history while honoring maxMessages.
    const origWaitFn = mock.ctx.sessionController.stateController.wait;
    mock.ctx.sessionController.stateController.wait = async ({ afterSeq = -1, maxMessages = 50 }) => {
      const replies = records
        .filter((r) => r.event.type === "assistant/message" && r.event.seq > afterSeq)
        .reverse();
      return {
        reason: "idle",
        state: { cursor: records.length - 1, active: true, running: false, queue: [], pendingInput: [] },
        output: {
          records: replies.slice(0, maxMessages),
          truncated: replies.length > maxMessages,
        },
      };
    };

    for (const [maxMessages, rounds] of [[1, 1], [undefined, 50]]) {
      reset();
      for (let round = 1; round <= rounds; round++) {
        appendTurn({ kind: "goal", goalId: "g-long", revision: 1, round }, `goal round ${round}`);
      }
      const res = await service.waitSession(sid, { requestId: "req-1", afterSeq: -1, maxMessages });
      assert.equal(res.goalContinued, true);
      assert.equal(res.verified, false);
      assert.equal(res.replyText, "first reply");
      assert.equal(res.truncated, false);
    }

    // Multiple assistant messages inside the original turn still honor maxMessages & truncated.
    records = [];
    add("turn/start", { turn: 1 });
    add("user/message", { source: { kind: "user", rpcId: "req-multi" }, content: [{ type: "text", text: "go" }] }, { surfaceOp: "append" });
    add("assistant/message", { content: [{ type: "text", text: "part 1" }] });
    add("assistant/message", { content: [{ type: "text", text: "part 2" }] });
    add("turn/end", { turn: 1, reason: { kind: "completed" } });
    appendTurn({ kind: "goal", goalId: "g-multi", revision: 1, round: 1 }, "goal 1");
    appendTurn({ kind: "goal", goalId: "g-multi", revision: 1, round: 2 }, "goal 2");
    const multiRes = await service.waitSession(sid, { requestId: "req-multi", afterSeq: -1, maxMessages: 1 });
    assert.equal(multiRes.goalContinued, true);
    assert.equal(multiRes.verified, false);
    assert.equal(multiRes.replyText, "part 2");
    assert.equal(multiRes.messages.length, 1);
    assert.equal(multiRes.truncated, true);
    mock.ctx.sessionController.stateController.wait = origWaitFn;
  } finally {
    await dispose();
    await rm(root, { recursive: true, force: true });
  }
});

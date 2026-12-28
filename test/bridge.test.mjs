import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { apply } from "../index.js";
import { detectImageMediaType, resolveImageParts } from "../src/attachments.js";
import { isNamedPipePath, resolveBridgePaths } from "../src/paths.js";

const execFileAsync = promisify(execFile);
const CLI_BIN = fileURLToPath(new URL("../bin/dsh-antigravity.mjs", import.meta.url));

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function createMockContext() {
  const workspaces = [
    {
      id: "ws-alpha",
      title: "alpha",
      path: "/tmp/mock-ws/alpha",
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
      path: "/tmp/mock-ws/beta",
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
  makeAgent("session-existing-1", "/tmp/mock-ws/alpha");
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

          agent.session.append("user/message", { source, content: req.content });
          emitEvent("agent/status", { agent, status: "running" });

          if (text.includes("[ASK]")) {
            pendingQuestionsBySession.set(req.sessionId, [
              {
                callId: "call-q-1",
                state: "open",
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

function sockRequest(socketPath, method, path, { token, body, headers } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: {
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
      token: state.token,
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
      token: state.token,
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
      token: state.token,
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
      { token: state.token }
    );
    assert.equal(attachStream.status, 200);
    assert.equal(attachStream.frames[0].type, "state");
    assert.equal(attachStream.frames[attachStream.frames.length - 1].type, "done");

    // 8. Auto-archive on clean idle completion + manual unarchive / pin / unpin / archive
    const ephemeralRun = await sockRequest(socketPath, "POST", "/run", {
      token: state.token,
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
      { token: state.token, body: {} }
    );
    assert.equal(unarch.status, 200);
    assert.equal(unarch.json.archived, false);

    const pinRes = await sockRequest(
      socketPath,
      "POST",
      `/sessions/${encodeURIComponent(ephemeralRun.json.sessionId)}/pin`,
      { token: state.token, body: {} }
    );
    assert.equal(pinRes.status, 200);
    assert.equal(pinRes.json.pinned, true);
    assert.ok(mock.pinnedSessionIds.includes(ephemeralRun.json.sessionId));

    const unpinRes = await sockRequest(
      socketPath,
      "POST",
      `/sessions/${encodeURIComponent(ephemeralRun.json.sessionId)}/unpin`,
      { token: state.token, body: {} }
    );
    assert.equal(unpinRes.status, 200);
    assert.equal(unpinRes.json.pinned, false);

    // 9. Pending approval details + autoArchive skipped when input-required
    const apprRun = await sockRequest(socketPath, "POST", "/run", {
      token: state.token,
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
      { token: state.token }
    );
    assert.equal(afterDecisionState.json.pendingApprovals.length, 0);

    // 10. Pending question detection & answer submission
    const askRes = await sockRequest(socketPath, "POST", "/run", {
      token: state.token,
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
        token: state.token,
        body: { callId: "call-q-1", answers: [{ id: "q1", selected: ["yes"] }] },
      }
    );
    assert.equal(ansRes.status, 200);
    assert.equal(ansRes.json.accepted, true);

    // 11. Model reasoningEffort fallback (max -> high with warning)
    const fallbackRes = await sockRequest(socketPath, "POST", "/run", {
      token: state.token,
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
    ]);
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
        resources: [{ kind: "dir", path: "/tmp/mock-ws/gamma" }],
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

  makeAgent("session-v04-1", "/tmp/mock-ws/gamma");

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
        agent.session.append("user/message", { source: { kind: "user", rpcId: req.requestId }, content: req.content });
        const cur = agent.model.current();
        agent.session.append("assistant/message", {
          content: [{ type: "text", text: `v04-ok effort=${cur.reasoningEffort}: ${text}` }],
        });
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
    const wsRes = await sockRequest(state.socketPath, "GET", "/workspaces", { token: tok });
    assert.equal(wsRes.status, 200);
    assert.equal(wsRes.json.items[0].path, "/tmp/mock-ws/gamma");
    assert.equal(wsRes.json.items[0].defaultEnvironmentId, "env-gamma");

    // 2. Non-existent workspace path returns clean 404 with resolved paths (not ENOENT crash / undefined)
    const missingWs = await sockRequest(state.socketPath, "POST", "/sessions", {
      token: tok,
      body: { workspace: "/tmp/mock-ws/nonexistent-dir" },
    });
    assert.equal(missingWs.status, 404);
    assert.match(missingWs.json.error.message, /\/tmp\/mock-ws\/gamma/);
    assert.doesNotMatch(missingWs.json.error.message, /undefined/);

    // 3. Models expose defaultReasoningEffort from reasoning.defaultEffort
    const modelsRes = await sockRequest(state.socketPath, "GET", "/models", { token: tok });
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.json.models[0].defaultReasoningEffort, "medium");

    // 4. Sessions list extracts title from projections.values.title
    const sessRes = await sockRequest(state.socketPath, "GET", "/sessions?workspace=gamma", { token: tok });
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.json.items[0].title, "Existing v0.4 Title");
    assert.equal(sessRes.json.workspace.path, "/tmp/mock-ws/gamma");

    // 5. Run task using path lookup, public SessionController, setPreset, and defaultEffort fallback (high -> medium)
    const runRes = await sockRequest(state.socketPath, "POST", "/run", {
      token: tok,
      body: {
        workspace: "/tmp/mock-ws/gamma",
        title: "[Antigravity] v0.4 Smoke",
        reasoningEffort: "high",
        text: "ping v0.4",
      },
    });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.json.workspace.path, "/tmp/mock-ws/gamma");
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
      { token: tok }
    );
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.title, "[Antigravity] v0.4 Smoke");
    assert.equal(stRes.json.workspace.path, "/tmp/mock-ws/gamma");
  } finally {
    await dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

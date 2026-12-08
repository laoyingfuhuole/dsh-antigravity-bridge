import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { apply } from "../index.js";

const execFileAsync = promisify(execFile);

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
  const answeredCalls = [];
  let desktopDefaultModelMutated = false;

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
    let selectedModel = { provider: "desktop-custom-provider", model: "desktop-default-model", reasoningEffort: "high" };

    const session = {
      id: sessionId,
      header: { id: sessionId, cwd },
      get seq() {
        return events.length;
      },
      append(type, data) {
        events.push({ seq: events.length, type, time: Date.now(), data });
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
  sessionTitles.set("session-existing-1", "旧会话");

  const effects = [];

  const ctx = {
    effect(fn) {
      const cleanup = fn();
      effects.push(cleanup);
      return cleanup;
    },
    get(key) {
      if (key === "logger") return { info() {}, warn() {}, error() {} };
      return undefined;
    },
    agentDefaultModel: {
      saveSelection() {
        desktopDefaultModelMutated = true;
        return Promise.resolve();
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      list() {
        return workspaces;
      },
      get(id) {
        return workspaces.find((w) => w.id === id);
      },
      async resolveByPath(p) {
        return workspaces.find((w) => w.path === p);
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
          { provider: "deepseek-account", id: "deepseek-flash", name: "DeepSeek Flash" },
          { provider: "deepseek-account", id: "deepseek-v4-preview", name: "DeepSeek V4 Preview" },
        ];
      },
      async resolveModelInfo(provider, model) {
        if (provider !== "deepseek-account") throw new Error("unknown provider");
        if (model === "deepseek-flash") {
          return {
            provider,
            id: model,
            name: "DeepSeek Flash",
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
          const text = req.content[0].text;
          agent.session.append("user/message", { source, content: req.content });
          if (text.includes("[ASK]")) {
            pendingQuestionsBySession.set(req.sessionId, [
              {
                callId: "call-q-1",
                state: "open",
                questions: [{ id: "q1", question: "Allow upload?" }],
              },
            ]);
          } else {
            const cur = agent.model.current();
            agent.session.append("assistant/message", {
              content: [
                { type: "thinking", thinking: "pondering..." },
                {
                  type: "text",
                  text: `Reply from ${cur.provider}/${cur.model}(${cur.reasoningEffort}) in ${agent.session.header.cwd}: ${text}`,
                },
              ],
            });
          }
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
          const hasQ = pendingQuestionsBySession.has(sessionId);
          return {
            cursor: events.length - 1,
            active: true,
            running: agent.status === "running",
            queue: [],
            pendingInput: hasQ ? ["question"] : [],
          };
        },
        async wait({ sessionId, afterSeq }) {
          const events = sessionEvents.get(sessionId) ?? [];
          const hasQ = pendingQuestionsBySession.has(sessionId);
          const records = [];
          for (let i = events.length - 1; i > afterSeq; i--) {
            if (events[i].type === "assistant/message") {
              records.push({ type: "event", event: events[i] });
            }
          }
          return {
            reason: hasQ ? "input-required" : "idle",
            state: {
              cursor: events.length - 1,
              active: true,
              running: false,
              queue: [],
              pendingInput: hasQ ? ["question"] : [],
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
    workspaces,
    liveAgents,
  };
}

function sockRequest(socketPath, method, path, { token, body } = {}) {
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
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      }
    );
    req.on("error", rejectPromise);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("dsh-antigravity-bridge end-to-end socket server, auth, model/permissions, and CLI", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "dsh-ag-bridge-test-"));
  const runtimeDir = join(tmpDir, "runtime");
  const mock = createMockContext();

  const dispose = await apply(mock.ctx, { runtimeDir });
  try {
    const statePath = join(runtimeDir, "state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const socketPath = state.socketPath;

    // 1. Verify strict 0600 permissions
    const stateStat = await stat(statePath);
    const sockStat = await stat(socketPath);
    assert.equal(stateStat.mode & 0o777, 0o600);
    assert.equal(sockStat.mode & 0o777, 0o600);

    assert.ok(socketPath.endsWith(".sock"));
    assert.equal(state.defaults.provider, "deepseek-account");
    assert.equal(state.defaults.model, "deepseek-flash");
    assert.equal(state.defaults.reasoningEffort, "high");
    assert.equal(state.defaults.permissionPreset, "danger-full-access");

    // 2. Unauthorized requests are rejected
    const unauth = await sockRequest(socketPath, "GET", "/health");
    assert.equal(unauth.status, 401);
    const badToken = await sockRequest(socketPath, "GET", "/health", { token: "wrong" });
    assert.equal(badToken.status, 401);

    // 3. Health & workspaces & models
    const health = await sockRequest(socketPath, "GET", "/health", { token: state.token });
    assert.equal(health.status, 200);
    assert.equal(health.json.workspaceCount, 2);
    assert.equal(health.json.officialModels.length, 2);

    const wsRes = await sockRequest(socketPath, "GET", "/workspaces", { token: state.token });
    assert.equal(wsRes.status, 200);
    assert.equal(wsRes.json.items.length, 2);

    // 4. Run a task in alpha with max reasoning effort; ensure desktop default model untouched
    const runRes = await sockRequest(socketPath, "POST", "/run", {
      token: state.token,
      body: {
        workspace: "ALPHA",
        title: "[Antigravity] Test Task",
        reasoningEffort: "max",
        text: "请帮我核对一下文档",
      },
    });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.json.created, true);
    assert.equal(runRes.json.reason, "idle");
    assert.equal(runRes.json.model.provider, "deepseek-account");
    assert.equal(runRes.json.model.model, "deepseek-flash");
    assert.equal(runRes.json.model.reasoningEffort, "max");
    assert.equal(runRes.json.permission.preset, "danger-full-access");
    assert.equal(mock.approvalPolicies.get(runRes.json.sessionId), "never");
    assert.equal(mock.desktopDefaultModelMutated, false);
    assert.match(runRes.json.replyText, /deepseek-account\/deepseek-flash\(max\)/);
    assert.ok(mock.workspaces[0].sessionIds.includes(runRes.json.sessionId));

    // 5. Future model effort fallback (max -> high with warning)
    const fallbackRes = await sockRequest(socketPath, "POST", "/run", {
      token: state.token,
      body: {
        workspace: "beta",
        model: "deepseek-v4-preview",
        reasoningEffort: "max",
        text: "测试新模型降级",
      },
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.json.model.model, "deepseek-v4-preview");
    assert.equal(fallbackRes.json.model.reasoningEffort, "high");
    assert.ok(fallbackRes.json.warnings.some((w) => w.includes("fell back to \"high\"")));

    // 6. Pending question detection & answer submission
    const askRes = await sockRequest(socketPath, "POST", "/run", {
      token: state.token,
      body: {
        workspace: "beta",
        text: "[ASK] trigger question",
      },
    });
    assert.equal(askRes.status, 200);
    assert.equal(askRes.json.reason, "input-required");
    assert.equal(askRes.json.pendingQuestions.length, 1);
    assert.equal(askRes.json.pendingQuestions[0].callId, "call-q-1");

    const ansRes = await sockRequest(
      socketPath,
      "POST",
      `/sessions/${encodeURIComponent(askRes.json.sessionId)}/answer`,
      {
        token: state.token,
        body: {
          callId: "call-q-1",
          answers: [{ id: "q1", selected: ["yes"] }],
        },
      }
    );
    assert.equal(ansRes.status, 200);
    assert.equal(ansRes.json.accepted, true);
    assert.equal(mock.answeredCalls.length, 1);

    // 7. History & Cancel
    const histRes = await sockRequest(
      socketPath,
      "GET",
      `/sessions/${encodeURIComponent(runRes.json.sessionId)}/history?limit=10`,
      { token: state.token }
    );
    assert.equal(histRes.status, 200);
    assert.ok(histRes.json.records.length >= 2);

    const cancelRes = await sockRequest(
      socketPath,
      "POST",
      `/sessions/${encodeURIComponent(runRes.json.sessionId)}/cancel`,
      { token: state.token, body: {} }
    );
    assert.equal(cancelRes.status, 200);
    assert.equal(mock.liveAgents.get(runRes.json.sessionId).cancelled, true);

    // 8. CLI smoke test against live socket
    const cliBin = new URL("../bin/dsh-antigravity.mjs", import.meta.url).pathname;
    const { stdout } = await execFileAsync(process.execPath, [
      cliBin,
      "workspaces",
      "--json",
      "--state-file",
      statePath,
    ]);
    const cliWs = JSON.parse(stdout);
    assert.equal(cliWs.ok, true);
    assert.equal(cliWs.items.length, 2);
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

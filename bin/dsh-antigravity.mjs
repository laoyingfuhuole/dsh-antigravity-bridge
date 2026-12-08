#!/usr/bin/env node
/**
 * dsh-antigravity — Local CLI client for the dsh-antigravity-bridge Cordis plugin.
 * Communicates exclusively over the 0600 Unix Domain Socket exposed by
 * the running DeepSeek Harness Desktop instance.
 */

import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { resolveBridgePaths } from "../src/paths.js";

function usage() {
  return `Usage: dsh-antigravity <command> [options]

Commands:
  health                                 Check bridge & official model readiness
  workspaces                             List registered DSH Desktop workspaces
  models [--provider <id>] [--all]       List available models and reasoning efforts
  sessions [--workspace <ref>] [--limit N] [--archived]
                                         List recent sessions
  create --workspace <ref> [--title T] [--model M] [--provider P] [--effort high|max] [--permission P]
                                         Create a new session in a workspace
  run --workspace <ref> [--title T] [--session <id>] [--model M] [--provider P] [--effort high|max]
      [--permission P] [--async] [--timeout SEC] [--steer] [--stdin | <prompt...>]
                                         Run a task in a workspace (new or existing session)
  send <sessionId> [--model M] [--effort high|max] [--async] [--timeout SEC] [--steer] [--stdin | <prompt...>]
                                         Send a follow-up message to an existing session
  status <sessionId>                     Inspect live session state & pending questions
  wait <sessionId> [--after-seq N] [--timeout SEC]
                                         Wait until session finishes or needs input
  history <sessionId> [--limit N] [--before-seq N]
                                         Read session message history
  cancel <sessionId>                     Cancel active turn in a session
  rename <sessionId> <title...>          Rename a session
  answer <sessionId> --call-id <id> --answers-json <json>
                                         Submit answer to a pending ask_user_question

Global flags:
  --json                                 Emit raw JSON response
  --state-file <path>                    Override bridge state.json path
  -h, --help                             Show this help
`;
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (["json", "all", "archived", "async", "steer", "stdin", "create-workspace"].includes(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length) {
      flags[key] = argv[++i];
    } else {
      throw new Error(`Missing value for flag --${key}`);
    }
  }
  return { positionals, flags };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function loadState(stateFileOverride) {
  const paths = resolveBridgePaths({ statePath: stateFileOverride });
  let raw;
  try {
    raw = await readFile(paths.statePath, "utf8");
  } catch (error) {
    throw new Error(
      `Cannot read bridge state at ${paths.statePath}. Is DeepSeek Harness Desktop running with dsh-antigravity-bridge enabled? (${error.code ?? error.message})`
    );
  }
  const state = JSON.parse(raw);
  if (!state?.socketPath || !state?.token) {
    throw new Error(`Invalid bridge state file at ${paths.statePath}`);
  }
  return state;
}

function callBridge(state, method, path, body = undefined, timeoutMs = 310_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = httpRequest(
      {
        socketPath: state.socketPath,
        path,
        method,
        headers: {
          authorization: `Bearer ${state.token}`,
          ...(payload !== null
            ? {
                "content-type": "application/json; charset=utf-8",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { ok: false, raw };
          }
          if ((res.statusCode ?? 500) >= 400 || parsed.ok === false) {
            const msg = parsed?.error?.message ?? `HTTP ${res.statusCode}`;
            const code = parsed?.error?.code ?? `HTTP_${res.statusCode}`;
            const err = new Error(`[${code}] ${msg}`);
            err.response = parsed;
            err.statusCode = res.statusCode;
            rejectPromise(err);
            return;
          }
          resolvePromise(parsed);
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Bridge request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (error) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
        rejectPromise(
          new Error(
            `Cannot connect to dsh-antigravity-bridge socket (${state.socketPath}). Make sure DeepSeek Harness Desktop is running and the plugin is active.`
          )
        );
        return;
      }
      rejectPromise(error);
    });

    if (payload !== null) req.write(payload);
    req.end();
  });
}

function parseTimeoutMs(flagValue, fallbackMs = 300_000) {
  if (flagValue === undefined) return fallbackMs;
  const sec = Number(flagValue);
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error(`--timeout must be a positive number of seconds (got "${flagValue}")`);
  }
  return Math.round(sec * 1000);
}

function printHuman(command, data) {
  switch (command) {
    case "health": {
      console.log(`dsh-antigravity-bridge v${data.pluginVersion} (pid=${data.pid})`);
      console.log(
        `default: ${data.defaults.provider}/${data.defaults.model} (effort=${data.defaults.reasoningEffort}, permission=${data.defaults.permissionPreset})`
      );
      console.log(`workspaces: ${data.workspaceCount}, liveAgents: ${data.liveAgentCount}`);
      if (data.officialModels?.length) {
        console.log("official models:");
        for (const m of data.officialModels) {
          const efforts = m.reasoningEfforts ? ` [efforts: ${m.reasoningEfforts.join(", ")}]` : "";
          console.log(`  - ${m.provider}/${m.id} (${m.name})${efforts}`);
        }
      }
      return;
    }
    case "workspaces": {
      for (const ws of data.items ?? []) {
        console.log(`- ${ws.title}  [${ws.sessionCount} sessions]  id=${ws.workspaceId}`);
        console.log(`  path: ${ws.path}`);
      }
      return;
    }
    case "models": {
      for (const m of data.models ?? []) {
        const efforts = m.reasoningEfforts
          ? ` efforts=[${m.reasoningEfforts.map((e) => e.id).join(",")}]`
          : "";
        const ctx = m.contextWindow ? ` ctx=${m.contextWindow}` : "";
        console.log(`- ${m.provider}/${m.id} (${m.name})${ctx}${efforts}`);
      }
      return;
    }
    case "sessions": {
      for (const s of data.items ?? []) {
        const badge = s.running ? "[RUNNING]" : s.active ? "[ACTIVE]" : "[IDLE]";
        console.log(
          `${badge} ${s.sessionId}  ws=${s.workspaceTitle ?? "-"}  title=${s.title ?? "(untitled)"}`
        );
      }
      return;
    }
    case "run":
    case "send":
    case "wait": {
      if (data.reason) {
        console.log(
          `[session=${data.sessionId} reason=${data.reason} duration=${data.durationMs ?? 0}ms]`
        );
      } else {
        console.log(`[session=${data.sessionId} queued beforeSeq=${data.beforeSeq}]`);
      }
      if (data.warnings?.length) {
        for (const w of data.warnings) console.error(`warning: ${w}`);
      }
      if (data.replyText) {
        console.log("");
        console.log(data.replyText);
      }
      if (data.pendingQuestions?.length) {
        console.log("\n[PENDING QUESTIONS]");
        console.log(JSON.stringify(data.pendingQuestions, null, 2));
      }
      return;
    }
    case "history": {
      for (const rec of data.records ?? []) {
        if (rec.role === "user" || rec.role === "assistant") {
          console.log(`\n--- [${rec.seq}] ${rec.role.toUpperCase()} ---`);
          console.log(rec.text || "(empty)");
        } else if (rec.role === "tool_call") {
          console.log(`[${rec.seq}] TOOL CALL: ${rec.name}`);
        } else if (rec.role === "tool_result") {
          console.log(`[${rec.seq}] TOOL RESULT (${rec.name ?? rec.callId}): ${rec.preview}`);
        }
      }
      return;
    }
    default: {
      console.log(JSON.stringify(data, null, 2));
    }
  }
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];
  if (!command || flags.help) {
    process.stdout.write(usage());
    return;
  }

  const state = await loadState(flags["state-file"]);
  let result;

  switch (command) {
    case "health": {
      result = await callBridge(state, "GET", "/health", undefined, 15_000);
      break;
    }
    case "workspaces": {
      result = await callBridge(state, "GET", "/workspaces", undefined, 15_000);
      break;
    }
    case "models": {
      const params = new URLSearchParams();
      if (flags.provider) params.set("provider", flags.provider);
      if (flags.all) params.set("all", "1");
      const qs = params.toString() ? `?${params.toString()}` : "";
      result = await callBridge(state, "GET", `/models${qs}`, undefined, 30_000);
      break;
    }
    case "sessions": {
      const params = new URLSearchParams();
      if (flags.workspace) params.set("workspace", flags.workspace);
      if (flags.limit) params.set("limit", flags.limit);
      if (flags.archived) params.set("includeArchived", "1");
      const qs = params.toString() ? `?${params.toString()}` : "";
      result = await callBridge(state, "GET", `/sessions${qs}`, undefined, 30_000);
      break;
    }
    case "create": {
      if (!flags.workspace) throw new Error("create requires --workspace <ref>");
      result = await callBridge(
        state,
        "POST",
        "/sessions",
        {
          workspace: flags.workspace,
          title: flags.title,
          provider: flags.provider,
          model: flags.model,
          reasoningEffort: flags.effort,
          permissionPreset: flags.permission,
          createWorkspaceIfMissing: Boolean(flags["create-workspace"]),
        },
        30_000
      );
      break;
    }
    case "run": {
      if (!flags.workspace && !flags.session) {
        throw new Error("run requires --workspace <ref> or --session <sessionId>");
      }
      const promptParts = positionals.slice(1);
      const text =
        flags.stdin || (promptParts.length === 1 && promptParts[0] === "-")
          ? await readStdin()
          : promptParts.join(" ");
      if (!text.trim()) throw new Error("run requires prompt text (as arguments or via --stdin)");
      const timeoutMs = parseTimeoutMs(flags.timeout, 300_000);
      result = await callBridge(
        state,
        "POST",
        "/run",
        {
          workspace: flags.workspace,
          sessionId: flags.session,
          title: flags.title,
          text,
          provider: flags.provider,
          model: flags.model,
          reasoningEffort: flags.effort,
          permissionPreset: flags.permission,
          mode: flags.steer ? "steer" : "queue",
          wait: !flags.async,
          timeoutMs,
          createWorkspaceIfMissing: Boolean(flags["create-workspace"]),
        },
        flags.async ? 30_000 : timeoutMs + 15_000
      );
      break;
    }
    case "send": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("send requires <sessionId>");
      const promptParts = positionals.slice(2);
      const text =
        flags.stdin || (promptParts.length === 1 && promptParts[0] === "-")
          ? await readStdin()
          : promptParts.join(" ");
      if (!text.trim()) throw new Error("send requires prompt text");
      const timeoutMs = parseTimeoutMs(flags.timeout, 300_000);
      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          text,
          provider: flags.provider,
          model: flags.model,
          reasoningEffort: flags.effort,
          permissionPreset: flags.permission,
          mode: flags.steer ? "steer" : "queue",
          wait: !flags.async,
          timeoutMs,
        },
        flags.async ? 30_000 : timeoutMs + 15_000
      );
      break;
    }
    case "status": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("status requires <sessionId>");
      result = await callBridge(
        state,
        "GET",
        `/sessions/${encodeURIComponent(sessionId)}/state`,
        undefined,
        15_000
      );
      break;
    }
    case "wait": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("wait requires <sessionId>");
      const timeoutMs = parseTimeoutMs(flags.timeout, 300_000);
      const afterSeq =
        flags["after-seq"] !== undefined ? Number.parseInt(flags["after-seq"], 10) : undefined;
      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/wait`,
        { afterSeq, timeoutMs },
        timeoutMs + 15_000
      );
      break;
    }
    case "history": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("history requires <sessionId>");
      const params = new URLSearchParams();
      if (flags.limit) params.set("limit", flags.limit);
      if (flags["before-seq"]) params.set("beforeSeq", flags["before-seq"]);
      const qs = params.toString() ? `?${params.toString()}` : "";
      result = await callBridge(
        state,
        "GET",
        `/sessions/${encodeURIComponent(sessionId)}/history${qs}`,
        undefined,
        30_000
      );
      break;
    }
    case "cancel": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("cancel requires <sessionId>");
      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/cancel`,
        {},
        15_000
      );
      break;
    }
    case "rename": {
      const sessionId = positionals[1];
      const title = positionals.slice(2).join(" ").trim();
      if (!sessionId || !title) throw new Error("rename requires <sessionId> <title>");
      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/rename`,
        { title },
        15_000
      );
      break;
    }
    case "answer": {
      const sessionId = positionals[1];
      if (!sessionId || !flags["call-id"] || !flags["answers-json"]) {
        throw new Error("answer requires <sessionId> --call-id <id> --answers-json <json>");
      }
      const answers = JSON.parse(flags["answers-json"]);
      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/answer`,
        { callId: flags["call-id"], answers },
        30_000
      );
      break;
    }
    default:
      throw new Error(`Unknown command "${command}". Run "dsh-antigravity --help".`);
  }

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHuman(command, result);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

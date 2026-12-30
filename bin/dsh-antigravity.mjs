#!/usr/bin/env node
/**
 * dsh-antigravity — Local CLI client for the dsh-antigravity-bridge Cordis plugin.
 * Communicates exclusively over the local 0600 Unix Domain Socket (macOS/Linux)
 * or Named Pipe (Windows) exposed by the running DeepSeek Harness Desktop instance.
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isNamedPipePath,
  resolveBridgePaths,
  resolveDesktopProfilePackagePath,
  resolveGlobalSkillDir,
} from "../src/paths.js";
import { clientLabel, WORKSPACE_POLICY } from "../src/clients.js";
import { renderBridgeSkill } from "../src/skill-template.js";

const CLI_FILE = fileURLToPath(import.meta.url);

function usage() {
  return `Usage: dsh-antigravity <command> [options]

Session commands use the nearest registered workspace containing the current directory.
--workspace only checks that match. The bridge cannot create or switch workspaces.

Commands:
  health                                 Check bridge & official model readiness
  doctor [--client codex|antigravity]    Run end-to-end diagnostics (DSH, socket, safety-net, skill)
  install-skill [--client codex|antigravity] [--target DIR] [--force] [--print]
                                         Install the selected client's SKILL.md (default: Antigravity)
  workspace                              Show the current registered workspace (from cwd)
  workspaces                             List registered DSH Desktop workspaces
  models [--provider <id>] [--all]       List available models and reasoning efforts
  sessions [--workspace <ref>] [--limit N] [--archived]
                                         List recent sessions
  create [--workspace <ref>] [--title T] [--model M] [--provider P] [--effort high|max] [--permission P]
                                         Create a new session in a workspace
  run [--workspace <ref>] [--title T] [--session <id>] [--model M] [--provider P] [--effort high|max]
      [--permission P] [--image PATH]... [--stream] [--auto-archive] [--async] [--timeout SEC]
      [--steer] [--stdin | <prompt...>]
                                         Run a task in a workspace (new or existing session)
  send <sessionId> [--workspace <ref>] [--permission P] [--model M] [--effort high|max] [--image PATH]... [--stream] [--async]
       [--timeout SEC] [--steer] [--stdin | <prompt...>]
                                         Send a follow-up message to an existing session
  status <sessionId>                     Inspect live session state, pending questions & approvals
  stream <sessionId> [--after-seq N] [--request-id ID] [--timeout SEC]
                                         Stream real-time tool & message events until completion
  wait <sessionId> [--after-seq N] [--request-id ID] [--timeout SEC]
                                         Wait until session finishes or needs input
  history <sessionId> [--limit N] [--before-seq N]
                                         Read session message history
  archive <sessionId> [--stop-activity]  Archive a session in DSH Desktop sidebar
  unarchive <sessionId>                  Restore an archived session to the sidebar
  pin <sessionId>                        Pin a session in the sidebar
  unpin <sessionId>                      Unpin a session
  cancel <sessionId>                     Cancel active turn in a session
  rename <sessionId> <title...>          Rename a session
  answer <sessionId> --call-id <id> --answers-json <json>
                                         Submit answer to a pending ask_user_question

Global flags:
  --client codex|antigravity             Label creates and prompts, or select a skill for doctor/install-skill
  --json                                 Emit raw JSON (or raw NDJSON with --stream)
  --state-file <path>                    Override bridge state.json path
  -h, --help                             Show this help
`;
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "all",
  "archived",
  "async",
  "steer",
  "stdin",
  "stream",
  "auto-archive",
  "stop-activity",
  "force",
  "print",
]);

const REPEATABLE_FLAGS = new Set(["image"]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--create-workspace" || arg.startsWith("--create-workspace=")) {
      throw new Error("Workspace creation is disabled. Run the bridge from the current registered workspace.");
    }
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
      const key = arg.slice(2, eq);
      const val = arg.slice(eq + 1);
      if (REPEATABLE_FLAGS.has(key)) {
        flags[key] = flags[key] ?? [];
        flags[key].push(val);
      } else {
        flags[key] = val;
      }
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length) {
      const val = argv[++i];
      if (REPEATABLE_FLAGS.has(key)) {
        flags[key] = flags[key] ?? [];
        flags[key].push(val);
      } else {
        flags[key] = val;
      }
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
  if (typeof state?.socketPath !== "string" || !state.socketPath.trim() ||
      typeof state.token !== "string" || !state.token.trim()) {
    throw new Error(`Invalid bridge state file at ${paths.statePath}`);
  }
  return state;
}

function callBridge(state, method, path, body, timeoutMs = 310_000) {
  return requestBridge(state, method, path, body, timeoutMs);
}

function callBridgeStream(state, method, path, body, timeoutMs, onFrame) {
  return requestBridge(state, method, path, body, timeoutMs, onFrame);
}

function checkResponse(data, status) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid bridge response");
  if (status >= 400 || data.ok === false || data.accepted === false || data.type === "error") {
    const code = data.error?.code ?? (data.accepted === false ? "bridge/not-accepted" : `HTTP_${status}`);
    throw new Error(`[${code}] ${data.error?.message ?? "Bridge request was not accepted"}`);
  }
  return data;
}

async function requestBridge(state, method, path, body, timeoutMs, onFrame) {
  const payload = body === undefined ? null : JSON.stringify(body);
  const response = await new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath: state.socketPath, path, method, timeout: timeoutMs,
      headers: {
        authorization: `Bearer ${state.token}`,
        "x-dsh-cwd": encodeURIComponent(process.cwd()),
        ...(onFrame ? { accept: "application/x-ndjson" } : {}),
        ...(payload === null ? {} : {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(payload),
        }),
      },
    }, resolve);
    req.on("timeout", () => req.destroy(new Error(`Bridge request timed out after ${timeoutMs}ms`)));
    req.on("error", (error) => {
      if (["ENOENT", "ECONNREFUSED"].includes(error.code)) {
        reject(new Error(`Cannot connect to ${state.socketPath}. Check DSH Desktop and the bridge plugin.`));
      } else reject(error);
    });
    req.end(payload);
  });
  const status = response.statusCode ?? 500;
  const streaming = onFrame && status < 400;
  let buffer = "";
  let done = null;
  let sessionId = body?.sessionId;
  function frame(line) {
    if (!line.trim()) return;
    if (done) throw new Error("Unexpected frame after done");
    const item = JSON.parse(line);
    if (!item || typeof item.type !== "string") throw new Error("Invalid NDJSON event");
    sessionId = item.sessionId ?? sessionId;
    if (item.type === "error") onFrame(item);
    checkResponse(item, status);
    if (item.type === "done") done = item;
    else onFrame(item);
  }
  try {
    response.setEncoding("utf8");
    for await (const chunk of response) {
      buffer += chunk;
      if (!streaming) continue;
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        frame(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    }
    if (!response.complete) throw new Error("Incomplete HTTP response");
    if (!streaming) return checkResponse(JSON.parse(buffer), status);
    frame(buffer);
    if (!done?.sessionId || !done.reason) throw new Error("Missing or invalid NDJSON done frame");
    onFrame(done);
    return done;
  } catch (error) {
    const context = sessionId ? ` (session=${sessionId})` : "";
    throw new Error(`Bridge response failed${context}: ${error.message}`, { cause: error });
  }
}

function parseTimeoutMs(flagValue, fallbackMs = 300_000) {
  if (flagValue === undefined) return fallbackMs;
  const sec = Number(flagValue);
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error(`--timeout must be a positive number of seconds (got "${flagValue}")`);
  }
  return Math.round(sec * 1000);
}

function resolveImageFlags(flagImages) {
  if (!Array.isArray(flagImages) || flagImages.length === 0) return undefined;
  return flagImages.map((p) => ({ path: resolve(p) }));
}

function printStreamFrame(frame, rawJson) {
  if (rawJson) {
    console.log(JSON.stringify(frame));
    return;
  }

  switch (frame.type) {
    case "started": {
      const m = frame.model
        ? `${frame.model.provider}/${frame.model.model}${frame.model.reasoningEffort ? `(${frame.model.reasoningEffort})` : ""}`
        : "default";
      const imgs = frame.imageCount ? ` images=${frame.imageCount}` : "";
      console.error(`[started] session=${frame.sessionId} model=${m}${imgs}`);
      return;
    }
    case "state": {
      console.error(
        `[attached] session=${frame.sessionId} running=${Boolean(frame.state?.running)} cursor=${frame.state?.cursor ?? -1}`
      );
      return;
    }
    case "status": {
      console.error(`[status] session=${frame.sessionId} ${frame.running ? "running" : "idle"}`);
      return;
    }
    case "event": {
      const ev = frame.event;
      if (!ev) return;
      if (ev.role === "tool_call") {
        const preview = ev.argumentsPreview ? ` ${ev.argumentsPreview}` : "";
        console.error(`[#${ev.seq}] TOOL CALL: ${ev.name}${preview}`);
      } else if (ev.role === "tool_result") {
        const status = ev.isError ? "ERROR" : "OK";
        const preview = ev.preview ? ` — ${ev.preview.replace(/\s+/g, " ").slice(0, 140)}` : "";
        console.error(`[#${ev.seq}] TOOL RESULT (${ev.name ?? ev.callId}, ${status})${preview}`);
      } else if (ev.role === "approval_asked") {
        console.error(
          `[#${ev.seq}] APPROVAL ASKED: tool=${ev.toolName ?? "unknown"} reason=${ev.reason ?? "-"}`
        );
      } else if (ev.role === "approval_decided") {
        console.error(`[#${ev.seq}] APPROVAL DECIDED: ${ev.outcome ?? "unknown"}`);
      } else if (ev.role === "assistant") {
        const tools = ev.toolCalls?.length
          ? ` (calling: ${ev.toolCalls.map((t) => t.name).join(", ")})`
          : "";
        if (ev.text) {
          const snippet = ev.text.replace(/\s+/g, " ").slice(0, 160);
          console.error(`[#${ev.seq}] ASSISTANT${tools}: ${snippet}${ev.text.length > 160 ? "..." : ""}`);
        } else if (tools) {
          console.error(`[#${ev.seq}] ASSISTANT${tools}`);
        }
      }
      return;
    }
    case "done": {
      const archivedTag = frame.archived === true ? " archived=true" : "";
      console.log(
        `[session=${frame.sessionId} reason=${frame.reason} turn=${frame.turnReason ?? "unknown"} duration=${frame.durationMs ?? 0}ms${archivedTag}]`
      );
      if (frame.turnError) {
        const errMsg =
          typeof frame.turnError === "string"
            ? frame.turnError
            : frame.turnError.message ?? JSON.stringify(frame.turnError);
        const errCode = frame.turnError?.code ? `[${frame.turnError.code}] ` : "";
        console.error(`turn error: ${errCode}${errMsg}`);
      }
      if (frame.warnings?.length) {
        for (const w of frame.warnings) console.error(`warning: ${w}`);
      }
      if (frame.replyText) {
        console.log("");
        console.log(frame.replyText);
      }
      if (frame.pendingQuestions?.length) {
        console.log("\n[PENDING QUESTIONS]");
        console.log(JSON.stringify(frame.pendingQuestions, null, 2));
      }
      if (frame.pendingApprovals?.length) {
        console.log("\n[PENDING APPROVALS]");
        console.log(JSON.stringify(frame.pendingApprovals, null, 2));
      }
      return;
    }
    default:
      return;
  }
}

function printHuman(command, data) {
  switch (command) {
    case "health": {
      console.log(
        `dsh-antigravity-bridge v${data.pluginVersion} (pid=${data.pid}, ${data.platform}/${data.transport})`
      );
      console.log(
        `default: ${data.defaults.provider}/${data.defaults.model} (effort=${data.defaults.reasoningEffort}, permission=${data.defaults.permissionPreset})`
      );
      console.log(
        `workspaces: ${data.workspaceCount}, liveAgents: ${data.liveAgentCount}, cc-safety-net: ${data.safetyNetEnabled === true ? "enabled" : data.safetyNetEnabled === false ? "DISABLED" : "unknown"}`
      );
      if (data.officialModels?.length) {
        console.log("official models:");
        for (const m of data.officialModels) {
          const efforts = m.reasoningEfforts ? ` [efforts: ${m.reasoningEfforts.join(", ")}]` : "";
          const vision = m.inputModalities?.includes("image") ? " [vision]" : "";
          console.log(`  - ${m.provider}/${m.id} (${m.name})${efforts}${vision}`);
        }
      }
      return;
    }
    case "doctor": {
      for (const check of data.checks) {
        const badge = check.status === "pass" ? "[PASS]" : check.status === "warn" ? "[WARN]" : "[FAIL]";
        console.log(`${badge} ${check.name}: ${check.detail}`);
      }
      console.log(
        `\nSummary: ${data.ok ? "HEALTHY" : "ISSUES FOUND"} (${data.passCount} pass, ${data.warnCount} warn, ${data.failCount} fail)`
      );
      return;
    }
    case "workspace": {
      const ws = data.workspace;
      console.log(`${ws.title}  id=${ws.workspaceId}  ${ws.path}`);
      return;
    }
    case "workspaces": {
      for (const ws of data.items ?? []) {
        console.log(`- ${ws.title}  [${ws.sessionCount} sessions]  id=${ws.workspaceId}`);
        console.log(`  path: ${ws.path ?? "(unknown)"}`);
      }
      return;
    }
    case "models": {
      for (const m of data.models ?? []) {
        const efforts = m.reasoningEfforts
          ? ` efforts=[${m.reasoningEfforts.map((e) => e.id).join(",")}]`
          : "";
        const ctx = m.contextWindow ? ` ctx=${m.contextWindow}` : "";
        const vision = m.inputModalities?.includes("image") ? " [vision]" : "";
        console.log(`- ${m.provider}/${m.id} (${m.name})${ctx}${efforts}${vision}`);
      }
      return;
    }
    case "sessions": {
      for (const s of data.items ?? []) {
        const badge = s.running ? "[RUNNING]" : s.active ? "[ACTIVE]" : "[IDLE]";
        const flags = [s.pinned ? "PIN" : "", s.archived ? "ARCHIVED" : ""].filter(Boolean).join(",");
        const suffix = flags ? ` (${flags})` : "";
        console.log(
          `${badge} ${s.sessionId}  ws=${s.workspaceTitle ?? "-"}  title=${s.title ?? "(untitled)"}${suffix}`
        );
      }
      return;
    }
    case "run":
    case "send":
    case "wait": {
      if (data.reason) {
        const archivedTag = data.archived === true ? " archived=true" : "";
        const imgs = data.imageCount ? ` images=${data.imageCount}` : "";
        console.log(
          `[session=${data.sessionId} reason=${data.reason} turn=${data.turnReason ?? "unknown"} duration=${data.durationMs ?? 0}ms${imgs}${archivedTag}]`
        );
      } else {
        console.log(`[session=${data.sessionId} queued beforeSeq=${data.beforeSeq} requestId=${data.requestId}]`);
      }
      if (command === "wait" && data.superseded) console.error("Another prompt followed this request. Check session history.");
      if (data.turnError) {
        const errMsg =
          typeof data.turnError === "string"
            ? data.turnError
            : data.turnError.message ?? JSON.stringify(data.turnError);
        const errCode = data.turnError?.code ? `[${data.turnError.code}] ` : "";
        console.error(`turn error: ${errCode}${errMsg}`);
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
      if (data.pendingApprovals?.length) {
        console.log("\n[PENDING APPROVALS]");
        console.log(JSON.stringify(data.pendingApprovals, null, 2));
      }
      return;
    }
    case "history": {
      for (const rec of data.records ?? []) {
        if (rec.role === "user" || rec.role === "assistant") {
          const imgs = rec.imageCount ? ` [+${rec.imageCount} image(s)]` : "";
          console.log(`\n--- [${rec.seq}] ${rec.role.toUpperCase()}${imgs} ---`);
          console.log(rec.text || "(empty)");
        } else if (rec.role === "tool_call") {
          const preview = rec.argumentsPreview ? ` ${rec.argumentsPreview}` : "";
          console.log(`[${rec.seq}] TOOL CALL: ${rec.name}${preview}`);
        } else if (rec.role === "tool_result") {
          console.log(`[${rec.seq}] TOOL RESULT (${rec.name ?? rec.callId}): ${rec.preview}`);
        } else if (rec.role === "approval_asked") {
          console.log(`[${rec.seq}] APPROVAL ASKED: ${rec.toolName} (${rec.reason ?? "-"})`);
        } else if (rec.role === "approval_decided") {
          console.log(`[${rec.seq}] APPROVAL DECIDED: ${rec.outcome}`);
        }
      }
      return;
    }
    default: {
      console.log(JSON.stringify(data, null, 2));
    }
  }
}

async function runDoctor(flags) {
  const checks = [];
  const addCheck = (name, status, detail) => checks.push({ name, status, detail });

  // 1. Node version check
  const [major, minor] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10));
  if (major > 22 || (major === 22 && minor >= 19)) {
    addCheck("node", "pass", `Node.js v${process.versions.node} (>= 22.19)`);
  } else {
    addCheck("node", "fail", `Node.js v${process.versions.node} is below required >= 22.19`);
  }

  // 2. Desktop profile package.json & bundle check
  const desktopPkgPath = resolveDesktopProfilePackagePath();
  let desktopBundles = null;
  try {
    const pkg = JSON.parse(await readFile(desktopPkgPath, "utf8"));
    desktopBundles = pkg?.dsh?.profile?.bundles ?? [];
    if (desktopBundles.includes("dsh-antigravity-bridge")) {
      addCheck("desktop-profile", "pass", `dsh-antigravity-bridge enabled in ${desktopPkgPath}`);
    } else {
      addCheck("desktop-profile", "warn", `dsh-antigravity-bridge not listed in ${desktopPkgPath} bundles`);
    }
  } catch (error) {
    addCheck("desktop-profile", "warn", `Could not read ${desktopPkgPath} (${error.code ?? error.message})`);
  }

  // 3. Bridge state file & permissions
  const paths = resolveBridgePaths({ statePath: flags["state-file"] });
  let state = null;
  try {
    const st = await stat(paths.statePath);
    state = await loadState(paths.statePath);
    if (process.platform !== "win32") {
      const mode = st.mode & 0o777;
      if (mode === 0o600) {
        addCheck("state-file", "pass", `${paths.statePath} (mode 0600, pid=${state.pid})`);
      } else {
        addCheck("state-file", "warn", `${paths.statePath} has mode 0${mode.toString(8)}; expected 0600`);
      }
    } else {
      addCheck("state-file", "pass", `${paths.statePath} (pid=${state.pid})`);
    }
  } catch (error) {
    addCheck(
      "state-file",
      "fail",
      `Missing or unreadable ${paths.statePath} (${error.code ?? error.message})`
    );
  }

  // 4. Socket permissions & live health
  let health = null;
  if (state?.socketPath) {
    if (!isNamedPipePath(state.socketPath) && process.platform !== "win32") {
      try {
        const sockSt = await stat(state.socketPath);
        const mode = sockSt.mode & 0o777;
        if (mode === 0o600) {
          addCheck("socket-perms", "pass", `${state.socketPath} (mode 0600)`);
        } else {
          addCheck("socket-perms", "warn", `${state.socketPath} has mode 0${mode.toString(8)}; expected 0600`);
        }
      } catch (error) {
        addCheck("socket-perms", "fail", `Socket missing at ${state.socketPath} (${error.code ?? error.message})`);
      }
    } else {
      addCheck("socket-perms", "pass", `Named pipe transport: ${state.socketPath}`);
    }

    try {
      health = await callBridge(state, "GET", "/health", undefined, 10_000);
      addCheck(
        "bridge-health",
        "pass",
        `Connected to v${health.pluginVersion} (workspaces=${health.workspaceCount}, liveAgents=${health.liveAgentCount})`
      );
    } catch (error) {
      addCheck("bridge-health", "fail", error instanceof Error ? error.message : String(error));
    }
  }

  // 5. Official DeepSeek models
  if (health) {
    if (health.workspacePolicy !== WORKSPACE_POLICY || state?.workspacePolicy !== WORKSPACE_POLICY) {
      addCheck("workspace-policy", "fail", "Reload the updated bridge in DSH Desktop before using session commands");
    } else {
      addCheck("workspace-policy", "pass", "Sessions are limited to the caller's current registered workspace");
    }
    const models = health.officialModels ?? [];
    if (models.length > 0) {
      const summary = models.map((m) => `${m.provider}/${m.id}`).join(", ");
      addCheck("official-models", "pass", `${models.length} model(s) ready: ${summary}`);
    } else {
      addCheck("official-models", "warn", "No official DeepSeek models discovered; verify DSH Desktop login");
    }

    // 6. cc-safety-net check
    const safetyEnabled =
      health.safetyNetEnabled ?? (Array.isArray(desktopBundles) ? desktopBundles.includes("cc-safety-net") : null);
    if (safetyEnabled === true) {
      addCheck("cc-safety-net", "pass", "cc-safety-net is enabled to guard danger-full-access sessions");
    } else if (safetyEnabled === false) {
      addCheck(
        "cc-safety-net",
        "warn",
        "cc-safety-net is NOT enabled; recommended when using default danger-full-access preset"
      );
    } else {
      addCheck("cc-safety-net", "warn", "Could not confirm cc-safety-net status");
    }
  }

  // Check only the requested client. Existing Antigravity installs need no Codex files.
  const client = flags.client ?? "antigravity";
  if (health && flags.client && !health.clients?.includes(client)) {
    addCheck("client-support", "fail", "Reload the updated bridge in DSH Desktop before using --client");
  }
  const skillPath = join(resolveGlobalSkillDir(process.env, client), "SKILL.md");
  try {
    const content = await readFile(skillPath, "utf8");
    if (content.includes("dsh-antigravity.mjs") && (client !== "codex" || content.includes("--client codex"))) {
      addCheck(client + "-skill", "pass", `Installed at ${skillPath}`);
    } else {
      addCheck(client + "-skill", "warn", `${skillPath} does not point to the expected bridge command`);
    }
  } catch {
    addCheck(
      client + "-skill",
      "warn",
      `Not installed at ${skillPath} (run "dsh-antigravity install-skill --client ${client}" to install)`
    );
  }

  const passCount = checks.filter((c) => c.status === "pass").length;
  const warnCount = checks.filter((c) => c.status === "warn").length;
  const failCount = checks.filter((c) => c.status === "fail").length;
  return {
    ok: failCount === 0,
    passCount,
    warnCount,
    failCount,
    checks,
  };
}

async function runInstallSkill(flags) {
  const client = flags.client ?? "antigravity";
  const targetDir = flags.target ? resolve(flags.target) : resolveGlobalSkillDir(process.env, client);
  const targetFile = join(targetDir, "SKILL.md");
  const content = renderBridgeSkill({
    client,
    cliPath: CLI_FILE,
  });

  if (flags.print) {
    process.stdout.write(content);
    return { printed: true, targetFile };
  }

  let exists = false;
  try {
    await stat(targetFile);
    exists = true;
  } catch {
    exists = false;
  }

  if (exists && !flags.force) {
    throw new Error(
      `Skill already exists at ${targetFile}. Pass --force to overwrite or --print to preview.`
    );
  }

  await mkdir(targetDir, { recursive: true });
  await writeFile(targetFile, content, { encoding: "utf8", flag: flags.force ? "w" : "wx" });
  return {
    ok: true,
    installed: true,
    client,
    overwritten: exists,
    skillPath: targetFile,
    cliPath: CLI_FILE,
  };
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];
  if (!command || flags.help) {
    process.stdout.write(usage());
    return;
  }

  clientLabel(flags.client);
  // Commands that do not require an already-running bridge to start:
  if (command === "doctor") {
    const report = await runDoctor(flags);
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else printHuman("doctor", report);
    if (!report.ok) process.exit(1);
    return;
  }

  if (command === "install-skill") {
    const res = await runInstallSkill(flags);
    if (flags.print) return;
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Installed ${clientLabel(res.client)} skill at ${res.skillPath}`);
    return;
  }

  const state = await loadState(flags["state-file"]);
  if (!["health", "models", "workspaces"].includes(command) && state.workspacePolicy !== WORKSPACE_POLICY) {
    throw new Error("The running bridge does not enforce the current workspace. Reload the plugin in DSH Desktop.");
  }
  if (flags.workspace !== undefined && !["sessions", "create", "run", "send"].includes(command)) {
    throw new Error("This command does not accept --workspace. Session IDs must belong to the current workspace.");
  }
  if (flags.client && ["run", "create", "send"].includes(command) && !state.clients?.includes(flags.client)) {
    throw new Error("The running bridge does not support --client yet. Reload the plugin in DSH Desktop.");
  }
  let result;

  switch (command) {
    case "health": {
      result = await callBridge(state, "GET", "/health", undefined, 15_000);
      break;
    }
    case "workspace": {
      result = await callBridge(state, "GET", "/workspace", undefined, 15_000);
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
      if (flags.workspace !== undefined) params.set("workspace", flags.workspace);
      if (flags.limit) params.set("limit", flags.limit);
      if (flags.archived) params.set("includeArchived", "1");
      const qs = params.toString() ? `?${params.toString()}` : "";
      result = await callBridge(state, "GET", `/sessions${qs}`, undefined, 30_000);
      break;
    }
    case "create": {
      result = await callBridge(
        state,
        "POST",
        "/sessions",
        {
          client: flags.client,
          workspace: flags.workspace,
          title: flags.title,
          provider: flags.provider,
          model: flags.model,
          reasoningEffort: flags.effort,
          permissionPreset: flags.permission,
        },
        30_000
      );
      break;
    }
    case "run": {
      const promptParts = positionals.slice(1);
      const text =
        flags.stdin || (promptParts.length === 1 && promptParts[0] === "-")
          ? await readStdin()
          : promptParts.join(" ");
      const images = resolveImageFlags(flags.image);
      if (!text.trim() && !images?.length) {
        throw new Error("run requires prompt text (as arguments or via --stdin) or --image <path>");
      }
      const timeoutMs = parseTimeoutMs(flags.timeout, 300_000);
      const body = {
        client: flags.client,
        workspace: flags.workspace,
        sessionId: flags.session,
        title: flags.title,
        text,
        images,
        provider: flags.provider,
        model: flags.model,
        reasoningEffort: flags.effort,
        permissionPreset: flags.permission,
        mode: flags.steer ? "steer" : "queue",
        wait: !flags.async,
        autoArchive: Boolean(flags["auto-archive"]),
        timeoutMs,
      };

      if (flags.stream) {
        if (flags.async) throw new Error("--stream cannot be combined with --async");
        await callBridgeStream(
          state,
          "POST",
          "/run",
          { ...body, stream: true },
          timeoutMs + 15_000,
          (frame) => printStreamFrame(frame, Boolean(flags.json))
        );
        return;
      }

      result = await callBridge(state, "POST", "/run", body, flags.async ? 30_000 : timeoutMs + 15_000);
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
      const images = resolveImageFlags(flags.image);
      if (!text.trim() && !images?.length) {
        throw new Error("send requires prompt text or --image <path>");
      }
      const timeoutMs = parseTimeoutMs(flags.timeout, 300_000);
      const body = {
        client: flags.client,
        workspace: flags.workspace,
        text,
        images,
        provider: flags.provider,
        model: flags.model,
        reasoningEffort: flags.effort,
        permissionPreset: flags.permission,
        mode: flags.steer ? "steer" : "queue",
        wait: !flags.async,
        timeoutMs,
      };

      if (flags.stream) {
        if (flags.async) throw new Error("--stream cannot be combined with --async");
        await callBridgeStream(
          state,
          "POST",
          `/sessions/${encodeURIComponent(sessionId)}/prompt`,
          { ...body, stream: true },
          timeoutMs + 15_000,
          (frame) => printStreamFrame(frame, Boolean(flags.json))
        );
        return;
      }

      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/prompt`,
        body,
        flags.async ? 30_000 : timeoutMs + 15_000
      );
      break;
    }
    case "stream": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("stream requires <sessionId>");
      const timeoutMs = parseTimeoutMs(flags.timeout, 300_000);
      const params = new URLSearchParams();
      if (flags["after-seq"] !== undefined) params.set("afterSeq", flags["after-seq"]);
      if (flags["request-id"] !== undefined) params.set("requestId", flags["request-id"]);
      params.set("timeoutMs", String(timeoutMs));
      await callBridgeStream(
        state,
        "GET",
        `/sessions/${encodeURIComponent(sessionId)}/stream?${params.toString()}`,
        undefined,
        timeoutMs + 15_000,
        (frame) => printStreamFrame(frame, Boolean(flags.json))
      );
      return;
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
        { afterSeq, timeoutMs, requestId: flags["request-id"] },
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
    case "archive": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("archive requires <sessionId>");
      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/archive`,
        { stopActivity: Boolean(flags["stop-activity"]) },
        15_000
      );
      break;
    }
    case "unarchive": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("unarchive requires <sessionId>");
      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/unarchive`,
        {},
        15_000
      );
      break;
    }
    case "pin": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("pin requires <sessionId>");
      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/pin`,
        {},
        15_000
      );
      break;
    }
    case "unpin": {
      const sessionId = positionals[1];
      if (!sessionId) throw new Error("unpin requires <sessionId>");
      result = await callBridge(
        state,
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/unpin`,
        {},
        15_000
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

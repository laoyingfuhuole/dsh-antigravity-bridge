#!/usr/bin/env node
/**
 * dsh-antigravity — Local CLI client for the dsh-antigravity-bridge Cordis plugin.
 * Communicates exclusively over the local 0600 Unix Domain Socket (macOS/Linux)
 * or Named Pipe (Windows) exposed by the running DeepSeek Harness Desktop instance.
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isNamedPipePath,
  resolveBridgePaths,
  resolveDesktopProfilePackagePath,
  resolveGlobalSkillDir,
} from "../src/paths.js";
import { renderAntigravitySkill } from "../src/skill-template.js";

const CLI_FILE = fileURLToPath(import.meta.url);
const REPO_DIR = resolve(dirname(CLI_FILE), "..");

function usage() {
  return `Usage: dsh-antigravity <command> [options]

Commands:
  health                                 Check bridge & official model readiness
  doctor                                 Run end-to-end diagnostics (DSH, socket, safety-net, skill)
  install-skill [--target DIR] [--force] [--print]
                                         Install Antigravity global SKILL.md for this bridge
  workspaces                             List registered DSH Desktop workspaces
  models [--provider <id>] [--all]       List available models and reasoning efforts
  sessions [--workspace <ref>] [--limit N] [--archived]
                                         List recent sessions
  create --workspace <ref> [--title T] [--model M] [--provider P] [--effort high|max] [--permission P]
                                         Create a new session in a workspace
  run --workspace <ref> [--title T] [--session <id>] [--model M] [--provider P] [--effort high|max]
      [--permission P] [--image PATH]... [--stream] [--auto-archive] [--async] [--timeout SEC]
      [--steer] [--stdin | <prompt...>]
                                         Run a task in a workspace (new or existing session)
  send <sessionId> [--model M] [--effort high|max] [--image PATH]... [--stream] [--async]
       [--timeout SEC] [--steer] [--stdin | <prompt...>]
                                         Send a follow-up message to an existing session
  status <sessionId>                     Inspect live session state, pending questions & approvals
  stream <sessionId> [--after-seq N] [--timeout SEC]
                                         Stream real-time tool & message events until completion
  wait <sessionId> [--after-seq N] [--timeout SEC]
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
  "create-workspace",
  "force",
  "print",
]);

const REPEATABLE_FLAGS = new Set(["image"]);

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

function callBridgeStream(state, method, path, body, timeoutMs, onFrame) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    let finalFrame = null;
    let streamError = null;

    const req = httpRequest(
      {
        socketPath: state.socketPath,
        path,
        method,
        headers: {
          authorization: `Bearer ${state.token}`,
          accept: "application/x-ndjson",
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
        if ((res.statusCode ?? 500) >= 400) {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed;
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch {
              parsed = {};
            }
            const msg = parsed?.error?.message ?? `HTTP ${res.statusCode}`;
            const code = parsed?.error?.code ?? `HTTP_${res.statusCode}`;
            rejectPromise(new Error(`[${code}] ${msg}`));
          });
          return;
        }

        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let nl;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            let frame;
            try {
              frame = JSON.parse(line);
            } catch {
              continue;
            }
            onFrame(frame);
            if (frame.type === "done") finalFrame = frame;
            if (frame.type === "error") {
              streamError = new Error(
                `[${frame.error?.code ?? "bridge/stream-error"}] ${frame.error?.message ?? "Stream failed"}`
              );
            }
          }
        });
        res.on("end", () => {
          const trailing = buffer.trim();
          if (trailing) {
            try {
              const frame = JSON.parse(trailing);
              onFrame(frame);
              if (frame.type === "done") finalFrame = frame;
              if (frame.type === "error") {
                streamError = new Error(
                  `[${frame.error?.code ?? "bridge/stream-error"}] ${frame.error?.message ?? "Stream failed"}`
                );
              }
            } catch {
              // Ignore malformed trailing fragment.
            }
          }
          if (streamError) rejectPromise(streamError);
          else resolvePromise(finalFrame);
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Bridge stream timed out after ${timeoutMs}ms`));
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
        `[session=${frame.sessionId} reason=${frame.reason} duration=${frame.durationMs ?? 0}ms${archivedTag}]`
      );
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
          `[session=${data.sessionId} reason=${data.reason} duration=${data.durationMs ?? 0}ms${imgs}${archivedTag}]`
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
    const raw = await readFile(paths.statePath, "utf8");
    state = JSON.parse(raw);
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

  // 7. Antigravity global skill check
  const skillPath = join(resolveGlobalSkillDir(), "SKILL.md");
  try {
    const content = await readFile(skillPath, "utf8");
    if (content.includes("dsh-antigravity.mjs")) {
      addCheck("antigravity-skill", "pass", `Installed at ${skillPath}`);
    } else {
      addCheck("antigravity-skill", "warn", `${skillPath} exists but does not reference dsh-antigravity.mjs`);
    }
  } catch {
    addCheck(
      "antigravity-skill",
      "warn",
      `Not installed at ${skillPath} (run "dsh-antigravity install-skill" to install)`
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
  const targetDir = flags.target ? resolve(flags.target) : resolveGlobalSkillDir();
  const targetFile = join(targetDir, "SKILL.md");
  const content = renderAntigravitySkill({
    cliPath: CLI_FILE,
    repoDir: REPO_DIR,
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
  await writeFile(targetFile, content, "utf8");
  return {
    ok: true,
    installed: true,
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
    else console.log(`Installed Antigravity skill at ${res.skillPath}`);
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
      const images = resolveImageFlags(flags.image);
      if (!text.trim() && !images?.length) {
        throw new Error("run requires prompt text (as arguments or via --stdin) or --image <path>");
      }
      const timeoutMs = parseTimeoutMs(flags.timeout, 300_000);
      const body = {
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
        createWorkspaceIfMissing: Boolean(flags["create-workspace"]),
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

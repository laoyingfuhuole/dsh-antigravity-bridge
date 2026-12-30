import { CLIENTS, WORKSPACE_POLICY } from "./clients.js";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { BridgeHttpError } from "./bridge-service.js";
import { isNamedPipePath, resolveBridgePaths } from "./paths.js";

const MAX_BODY_BYTES = 25 * 1024 * 1024;

function safeTokenMatch(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function beginNdjsonStream(res) {
  if (!res.headersSent && !res.destroyed) {
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
  }
  return {
    write(frame) {
      if (res.writableEnded || res.destroyed) return;
      res.write(`${JSON.stringify(frame)}\n`);
    },
    end() {
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    },
  };
}

function callerDirectory(req) {
  try {
    return decodeURIComponent(req.headers["x-dsh-cwd"] ?? "");
  } catch {
    throw new BridgeHttpError(400, "bridge/invalid-cwd", "Invalid X-DSH-Cwd encoding.");
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new BridgeHttpError(
        413,
        "bridge/payload-too-large",
        "Request body exceeds 25 MiB limit"
      );
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new BridgeHttpError(400, "bridge/bad-request", "JSON body must be an object");
    }
    return parsed;
  } catch (error) {
    if (error instanceof BridgeHttpError) throw error;
    throw new BridgeHttpError(400, "bridge/invalid-json", `Invalid JSON body: ${error.message}`);
  }
}

function parseIntQuery(value) {
  if (value === null || value === "") return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function mapErrorToHttp(error) {
  if (error instanceof BridgeHttpError) {
    return {
      status: error.status,
      body: {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
    };
  }

  const name = typeof error?.name === "string" ? error.name : "";
  const rawCode = typeof error?.code === "string" && error.code.length > 0 ? error.code : null;
  const code = rawCode ?? (name && name !== "Error" ? name : "bridge/internal");
  let status = 500;
  if (
    name === "WorkspaceUnknownSessionError" ||
    code === "SESSION_NOT_FOUND" ||
    code.includes("not-found")
  ) {
    status = 404;
  } else if (
    name === "URIError" ||
    code === "BAD_ANSWER" ||
    code.includes("bad-request") ||
    code.includes("invalid") ||
    code.includes("UNSUPPORTED")
  ) {
    status = 400;
  } else if (
    name === "WorkspaceActiveSessionError" ||
    name === "WorkspaceActiveSessionsError" ||
    name === "WorkspaceArchivedSessionPinError" ||
    name === "WorkspaceSessionOwnedError" ||
    code === "REPLY_QUEUED" ||
    code.includes("busy") ||
    code.includes("conflict") ||
    code.includes("active")
  ) {
    status = 409;
  } else if (code.includes("timeout")) {
    status = 408;
  } else if (code.includes("cancelled") || name === "AbortError") {
    status = 499;
  }

  return {
    status,
    body: {
      ok: false,
      error: {
        code,
        message: error instanceof Error ? error.message : String(error),
      },
    },
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function cleanupDeadSockets(runtimeDir, keepFilename) {
  let entries;
  try {
    entries = await readdir(runtimeDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === keepFilename || !name.endsWith(".sock")) continue;
    const match = /^(?:b|bridge)-(\d+)-[a-f0-9]+\.sock$/i.exec(name);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    if (!isPidAlive(pid)) {
      await rm(join(runtimeDir, name), { force: true }).catch(() => {});
    }
  }
}

export async function startBridgeSocketServer(service, options = {}) {
  const token = options.token ?? randomBytes(32).toString("hex");
  const instanceId = randomUUID();
  const instanceTag = instanceId.slice(0, 6);
  const paths = resolveBridgePaths({ ...options, instanceTag });
  const namedPipe = isNamedPipePath(paths.socketPath);

  service.transport = paths.transport;

  await mkdir(paths.runtimeDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(paths.runtimeDir, 0o700).catch(() => {});
  }
  if (!namedPipe) {
    await cleanupDeadSockets(paths.runtimeDir, `b-${process.pid}-${instanceTag}.sock`);
    await rm(paths.socketPath, { force: true }).catch(() => {});
  }

  const activeControllers = new Set();

  const server = createServer(async (req, res) => {
    const authHeader = req.headers.authorization ?? "";
    const providedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!safeTokenMatch(providedToken, token)) {
      sendJson(res, 401, {
        ok: false,
        error: { code: "bridge/unauthorized", message: "Missing or invalid Bearer token" },
      });
      return;
    }

    const abortController = new AbortController();
    activeControllers.add(abortController);
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort(new Error("Client disconnected"));
      }
    };
    res.on("close", onClose);

    let ndjsonStream = null;

    try {
      const url = new URL(req.url ?? "/", "http://dsh-antigravity-bridge.local");
      const method = (req.method ?? "GET").toUpperCase();
      const pathname = url.pathname.replace(/\/+$/, "") || "/";
      const acceptsNdjson = String(req.headers.accept ?? "").includes("application/x-ndjson");

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, await service.health());
        return;
      }

      if (method === "GET" && pathname === "/workspaces") {
        sendJson(res, 200, { ok: true, ...service.listWorkspaces() });
        return;
      }

      if (method === "GET" && pathname === "/models") {
        const provider = url.searchParams.get("provider") ?? undefined;
        const all = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";
        sendJson(res, 200, { ok: true, ...(await service.listModels({ provider, all })) });
        return;
      }

      // All session routes, including legacy requests without a client label, share this gate.
      const workspace = await service.workspaceForDirectory(callerDirectory(req));
      const workspaceId = String(workspace.id);
      await service.assertWorkspaceRef(workspace, url.searchParams.get("workspace") ?? undefined);
      const body = method === "POST" ? await readJsonBody(req) : null;
      if (body) {
        if (body.createWorkspaceIfMissing) {
          throw new BridgeHttpError(403, "bridge/workspace-creation-disabled",
            "The bridge cannot create workspaces. Use the current registered workspace.");
        }
        await service.assertWorkspaceRef(workspace, body.workspace);
        body.workspace = workspaceId;
      }

      if (method === "GET" && pathname === "/workspace") {
        sendJson(res, 200, { ok: true, workspace: service.workspaceSummary(workspace) });
        return;
      }

      if (method === "GET" && pathname === "/sessions") {
        const limit = parseIntQuery(url.searchParams.get("limit"));
        const includeArchived =
          url.searchParams.get("includeArchived") === "1" ||
          url.searchParams.get("includeArchived") === "true";
        sendJson(res, 200, {
          ok: true,
          ...(await service.listSessions(
            { workspace: workspaceId, limit, includeArchived },
            abortController.signal
          )),
        });
        return;
      }

      if (method === "POST" && pathname === "/sessions") {
        sendJson(res, 201, { ok: true, ...(await service.createSession(body)) });
        return;
      }

      if (method === "POST" && pathname === "/run") {
        if (typeof body.sessionId === "string" && body.sessionId.trim()) {
          await service.checkSessionWorkspace(body.sessionId.trim(), workspaceId, abortController.signal);
        }
        const wantsStream = body.stream === true || acceptsNdjson;
        if (wantsStream) {
          ndjsonStream = beginNdjsonStream(res);
          const result = await service.runTask(
            {
              ...body,
              wait: true,
              onEvent: (frame) => ndjsonStream.write(frame),
            },
            abortController.signal
          );
          ndjsonStream.write({ type: "done", ok: true, ...result });
          ndjsonStream.end();
          return;
        }
        sendJson(res, 200, { ok: true, ...(await service.runTask(body, abortController.signal)) });
        return;
      }

      const sessionMatch = /^\/sessions\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
      if (sessionMatch) {
        let sessionId;
        try {
          sessionId = decodeURIComponent(sessionMatch[1]);
        } catch {
          throw new BridgeHttpError(
            400,
            "bridge/invalid-session-id",
            "Invalid percent-encoding in sessionId."
          );
        }
        const action = sessionMatch[2] ?? "";
        await service.checkSessionWorkspace(sessionId, workspaceId, abortController.signal);

        if (method === "GET" && (action === "" || action === "state")) {
          sendJson(res, 200, {
            ok: true,
            ...(await service.getSessionState(sessionId, abortController.signal)),
          });
          return;
        }

        if (method === "GET" && action === "stream") {
          const afterSeq = parseIntQuery(url.searchParams.get("afterSeq"));
          const timeoutMs = parseIntQuery(url.searchParams.get("timeoutMs"));
          const maxMessages = parseIntQuery(url.searchParams.get("maxMessages"));
          const rawRequestId = url.searchParams.get("requestId");
          const requestId = rawRequestId === null ? undefined : rawRequestId;
          if (requestId !== undefined && !requestId.trim()) {
            throw new BridgeHttpError(400, "bridge/invalid-request-id", "requestId must be a nonempty string");
          }
          ndjsonStream = beginNdjsonStream(res);
          await service.streamSession(
            sessionId,
            { afterSeq, requestId, timeoutMs, maxMessages },
            (frame) => ndjsonStream.write(frame),
            abortController.signal
          );
          ndjsonStream.end();
          return;
        }

        if (method === "GET" && action === "history") {
          const limit = parseIntQuery(url.searchParams.get("limit"));
          const beforeSeq = parseIntQuery(url.searchParams.get("beforeSeq"));
          const throughSeq = parseIntQuery(url.searchParams.get("throughSeq"));
          sendJson(res, 200, {
            ok: true,
            ...(await service.getSessionHistory(
              sessionId,
              { limit, beforeSeq, throughSeq },
              abortController.signal
            )),
          });
          return;
        }

        if (method === "POST" && action === "prompt") {
          const wantsStream = body.stream === true || acceptsNdjson;
          if (wantsStream) {
            ndjsonStream = beginNdjsonStream(res);
            const result = await service.promptSession(
              sessionId,
              {
                ...body,
                wait: true,
                onEvent: (frame) => ndjsonStream.write(frame),
              },
              abortController.signal
            );
            ndjsonStream.write({ type: "done", ok: true, ...result });
            ndjsonStream.end();
            return;
          }
          sendJson(res, 200, {
            ok: true,
            ...(await service.promptSession(sessionId, body, abortController.signal)),
          });
          return;
        }

        if (method === "POST" && action === "wait") {
          sendJson(res, 200, {
            ok: true,
            ...(await service.waitSession(sessionId, body, abortController.signal)),
          });
          return;
        }

        if (method === "POST" && action === "cancel") {
          sendJson(res, 200, { ok: true, ...service.cancelSession(sessionId) });
          return;
        }

        if (method === "POST" && action === "rename") {
          sendJson(res, 200, { ok: true, ...(await service.renameSession(sessionId, body.title)) });
          return;
        }

        if (method === "POST" && action === "archive") {
          sendJson(res, 200, {
            ok: true,
            ...(await service.archiveSession(sessionId, {
              stopActivity: body.stopActivity === true,
            })),
          });
          return;
        }

        if (method === "POST" && action === "unarchive") {
          sendJson(res, 200, { ok: true, ...(await service.unarchiveSession(sessionId)) });
          return;
        }

        if (method === "POST" && action === "pin") {
          sendJson(res, 200, { ok: true, ...(await service.pinSession(sessionId)) });
          return;
        }

        if (method === "POST" && action === "unpin") {
          sendJson(res, 200, { ok: true, ...(await service.unpinSession(sessionId)) });
          return;
        }

        if (method === "POST" && action === "answer") {
          sendJson(res, 200, {
            ok: true,
            ...(await service.answerQuestion(sessionId, body, abortController.signal)),
          });
          return;
        }
      }

      sendJson(res, 404, {
        ok: false,
        error: { code: "bridge/route-not-found", message: `Unknown route ${method} ${pathname}` },
      });
    } catch (error) {
      const mapped = mapErrorToHttp(error);
      if (ndjsonStream || res.headersSent) {
        if (ndjsonStream) {
          ndjsonStream.write({ type: "error", ...mapped.body });
          ndjsonStream.end();
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      } else {
        sendJson(res, mapped.status, mapped.body);
      }
    } finally {
      activeControllers.delete(abortController);
      res.off("close", onClose);
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    const onError = (err) => {
      server.off("listening", onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(paths.socketPath);
  });

  const statePayload = {
    version: 2,
    instanceId,
    pluginVersion: service.pluginVersion,
    clients: Object.keys(CLIENTS),
    workspacePolicy: WORKSPACE_POLICY,
    pid: process.pid,
    platform: process.platform,
    transport: paths.transport,
    startedAt: service.startedAt,
    socketPath: paths.socketPath,
    token,
    defaults: { ...service.defaults },
  };

  const tmpStatePath = `${paths.statePath}.${process.pid}.${instanceId}.tmp`;
  try {
    if (!namedPipe && process.platform !== "win32") {
      await chmod(paths.socketPath, 0o600);
    }
    await writeFile(tmpStatePath, `${JSON.stringify(statePayload, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(tmpStatePath, 0o600).catch(() => {});
    }
    await rename(tmpStatePath, paths.statePath);
  } catch (error) {
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
    await rm(tmpStatePath, { force: true }).catch(() => {});
    if (!namedPipe) {
      await rm(paths.socketPath, { force: true }).catch(() => {});
    }
    throw error;
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;

    const closeGraceMs =
      Number.isInteger(options.closeGraceMs) && options.closeGraceMs >= 0
        ? options.closeGraceMs
        : 250;

    // Abort in-flight bridge waits/streams without cancelling active DSH sessions.
    for (const ctrl of activeControllers) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(new Error("Bridge shutting down"));
      }
    }

    await new Promise((resolveClose) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        resolveClose();
      };
      server.close(finish);
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
      const graceTimer = setTimeout(() => {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        finish();
      }, closeGraceMs);
      graceTimer.unref?.();
    });

    // Always remove our own instance socket on POSIX, but only unlink state.json
    // if we still own it (prevents clobbering an overlapping HMR successor).
    if (!namedPipe) {
      await rm(paths.socketPath, { force: true }).catch(() => {});
    }

    let stillOwner = true;
    try {
      const current = JSON.parse(await readFile(paths.statePath, "utf8"));
      if (current?.instanceId && current.instanceId !== instanceId) {
        stillOwner = false;
      }
    } catch {
      // Ignore missing or unreadable state file.
    }

    if (stillOwner) {
      await rm(paths.statePath, { force: true }).catch(() => {});
    }
  }

  return {
    instanceId,
    socketPath: paths.socketPath,
    transport: paths.transport,
    statePath: paths.statePath,
    token,
    server,
    close,
  };
}

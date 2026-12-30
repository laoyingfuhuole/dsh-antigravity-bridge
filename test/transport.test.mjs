import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WORKSPACE_POLICY } from "../src/clients.js";
import { resolveBridgePaths } from "../src/paths.js";
import { startBridgeSocketServer } from "../src/socket-server.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/dsh-antigravity.mjs", import.meta.url));

test("incomplete HTTP, malformed NDJSON, missing done and invalid state fail visibly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-response-"));
  const { statePath, socketPath } = resolveBridgePaths({ runtimeDir: dir, instanceTag: randomUUID().slice(0, 6) });
  let respond;
  const server = createServer((req, res) => { req.resume(); respond(res); });
  try {
    server.listen(socketPath);
    await once(server, "listening");
    const call = (command) => exec(process.execPath, [cli, command, "s", "--json", "--state-file", statePath],
      { timeout: 5000, env: { ...process.env, HOME: dir, USERPROFILE: dir, DSH_HOME: dir } });
    await writeFile(statePath, "{}", { mode: 0o600 });
    await assert.rejects(call("doctor"), (e) => e.code === 1 && JSON.parse(e.stdout).ok === false);
    await writeFile(statePath, JSON.stringify({ socketPath, token: "mock" }));
    await assert.rejects(call("status"), /does not enforce the current workspace/);
    await writeFile(statePath, JSON.stringify({ socketPath, token: "mock", workspacePolicy: WORKSPACE_POLICY }));
    for (const cmd of ["status", "stream"]) {
      respond = (res) => {
        res.writeHead(200, { "content-length": 500 });
        res.write(cmd === "status" ? '{"ok":true,' : '{"type":"started","sessionId":"s"}\n');
        setTimeout(() => res.destroy(), 15);
      };
      await assert.rejects(call(cmd), (e) => e.code === 1 && /Bridge response failed/.test(e.stderr));
    }
    const state = '{"type":"state","sessionId":"s"}\n';
    const done = '{"type":"done","sessionId":"s","reason":"idle"}';
    for (const body of [state, state + "{bad}\n" + done, state + done + "\n" + done, '{"type":"done"}']) {
      respond = (res) => res.end(body);
      await assert.rejects(call("stream"), (e) => e.code === 1 && !e.stdout.includes('"done"'));
    }
    respond = (res) => res.end('{"ok":true,"accepted":false}');
    await assert.rejects(call("status"), /not-accepted/);
    respond = (res) => res.end(state + done);
    assert.deepEqual((await call("stream")).stdout.trim().split("\n").map((s) => JSON.parse(s).type), ["state", "done"]);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("server close aborts in-flight bridge waits promptly without cancelling DSH sessions, and startup publish failure cleans up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-lifecycle-"));
  const wsDir = join(dir, "ws");
  await mkdir(wsDir);

  let aborted = false;
  let cancelCalled = false;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const service = {
    pluginVersion: "0.5.1",
    startedAt: new Date().toISOString(),
    defaults: {},
    workspaceForDirectory: async () => ({ id: "ws-1", title: "WS", path: wsDir }),
    assertWorkspaceRef: async () => {},
    checkSessionWorkspace: async () => {},
    cancelSession: () => {
      cancelCalled = true;
      return { accepted: true };
    },
    waitSession: async (id, _opts, signal) => {
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          release.resolve();
        },
        { once: true }
      );
      started.resolve();
      await release.promise;
      return { sessionId: id, reason: "timeout" };
    },
  };

  let handle;
  try {
    handle = await startBridgeSocketServer(service, {
      runtimeDir: join(dir, "run"),
      closeGraceMs: 100,
    });
    const reqPromise = new Promise((resolvePromise) => {
      const req = httpRequest(
        {
          socketPath: handle.socketPath,
          path: "/sessions/s1/wait",
          method: "POST",
          headers: {
            authorization: `Bearer ${handle.token}`,
            "x-dsh-cwd": encodeURIComponent(wsDir),
            "content-type": "application/json",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolvePromise(res.statusCode));
          res.on("close", () => resolvePromise(res.statusCode));
        }
      );
      req.on("error", () => resolvePromise(null));
      req.end("{}");
    });

    await started.promise;
    const t0 = Date.now();
    await handle.close();
    const elapsed = Date.now() - t0;
    await reqPromise;
    assert.equal(aborted, true);
    assert.equal(cancelCalled, false);
    assert.ok(elapsed < 1000, `close() took too long: ${elapsed}ms`);

    // Startup publish failure (statePath is an existing directory -> rename fails):
    // server must stop accepting connections, and neither socket nor .tmp file may remain.
    if (process.platform !== "win32") {
      const failDir = join(dir, "publish-fail");
      const stateAsDir = join(failDir, "state-as-dir");
      const sockPath = join(failDir, "fail.sock");
      await mkdir(stateAsDir, { recursive: true });
      await assert.rejects(
        startBridgeSocketServer(service, {
          runtimeDir: failDir,
          statePath: stateAsDir,
          socketPath: sockPath,
        })
      );
      const sock = createConnection(sockPath);
      const accepting = await once(sock, "connect").then(
        () => true,
        () => false
      );
      sock.destroy();
      const left = await readdir(failDir);
      assert.equal(accepting, false);
      assert.equal(left.includes("fail.sock"), false);
      assert.equal(left.some((f) => f.endsWith(".tmp")), false);
      // Existing path at statePath (e.g. successor's state) is preserved.
      assert.equal(left.includes("state-as-dir"), true);
    }
  } finally {
    await handle?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

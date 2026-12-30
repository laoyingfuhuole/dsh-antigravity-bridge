import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WORKSPACE_POLICY } from "../src/clients.js";
import { resolveBridgePaths } from "../src/paths.js";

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

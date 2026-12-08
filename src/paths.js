import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveDshHome(env = process.env) {
  if (typeof env.DSH_HOME === "string" && env.DSH_HOME.trim().length > 0) {
    return resolve(env.DSH_HOME.trim());
  }
  return join(homedir(), ".dsh");
}

const MAX_UNIX_SOCKET_PATH_BYTES = 100;

export function resolveBridgePaths(options = {}) {
  const runtimeDir =
    typeof options.runtimeDir === "string" && options.runtimeDir.trim().length > 0
      ? resolve(options.runtimeDir.trim())
      : join(resolveDshHome(options.env), "antigravity-bridge");
  const explicitSocket =
    typeof options.socketPath === "string" && options.socketPath.trim().length > 0
      ? resolve(options.socketPath.trim())
      : null;
  const instanceTag =
    typeof options.instanceTag === "string" && options.instanceTag.trim().length > 0
      ? options.instanceTag.trim()
      : null;

  const sockName = instanceTag ? `b-${process.pid}-${instanceTag}.sock` : "bridge.sock";
  let socketPath = explicitSocket ?? join(runtimeDir, sockName);

  // macOS sun_path is capped at 104 bytes (including NUL). Fall back to /tmp if needed.
  if (!explicitSocket && Buffer.byteLength(socketPath, "utf8") >= MAX_UNIX_SOCKET_PATH_BYTES) {
    const uid = typeof process.getuid === "function" ? process.getuid() : "u";
    socketPath = join("/tmp", `dsh-agb-${uid}-${process.pid}-${instanceTag ?? "0"}.sock`);
  }

  return {
    runtimeDir,
    socketPath,
    statePath:
      typeof options.statePath === "string" && options.statePath.trim().length > 0
        ? resolve(options.statePath.trim())
        : join(runtimeDir, "state.json"),
  };
}

import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";

const MAX_UNIX_SOCKET_PATH_BYTES = 100;

export function isNamedPipePath(socketPath) {
  return typeof socketPath === "string" && socketPath.startsWith("\\\\.\\pipe\\");
}

export function resolveDshHome(env = process.env) {
  if (typeof env.DSH_HOME === "string" && env.DSH_HOME.trim().length > 0) {
    return resolve(env.DSH_HOME.trim());
  }
  return join(homedir(), ".dsh");
}

export function resolveDesktopProfilePackagePath(env = process.env) {
  return join(resolveDshHome(env), "profiles", "desktop", "package.json");
}

export function resolveGlobalSkillDir(env = process.env, client = "antigravity") {
  const home =
    typeof env.HOME === "string" && env.HOME.trim().length > 0
      ? resolve(env.HOME.trim())
      : typeof env.USERPROFILE === "string" && env.USERPROFILE.trim().length > 0
        ? resolve(env.USERPROFILE.trim())
        : homedir();
  if (client === "codex") return join(home, ".agents", "skills", "dsh-codex-bridge");
  return join(home, ".gemini", "config", "skills", "dsh-antigravity-bridge");
}

function safeUserTag() {
  try {
    const name = userInfo().username || "user";
    return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "user";
  } catch {
    return "user";
  }
}

export function resolveBridgePaths(options = {}) {
  const platform = options.platform ?? process.platform;
  const runtimeDir =
    typeof options.runtimeDir === "string" && options.runtimeDir.trim().length > 0
      ? resolve(options.runtimeDir.trim())
      : join(resolveDshHome(options.env), "antigravity-bridge");
  const explicitSocket =
    typeof options.socketPath === "string" && options.socketPath.trim().length > 0
      ? isNamedPipePath(options.socketPath.trim())
        ? options.socketPath.trim()
        : resolve(options.socketPath.trim())
      : null;
  const instanceTag =
    typeof options.instanceTag === "string" && options.instanceTag.trim().length > 0
      ? options.instanceTag.trim()
      : null;

  let socketPath;
  if (explicitSocket) {
    socketPath = explicitSocket;
  } else if (platform === "win32") {
    const tag = instanceTag ?? "0";
    socketPath = `\\\\.\\pipe\\dsh-antigravity-bridge-${safeUserTag()}-${process.pid}-${tag}`;
  } else {
    const sockName = instanceTag ? `b-${process.pid}-${instanceTag}.sock` : "bridge.sock";
    socketPath = join(runtimeDir, sockName);

    // macOS sun_path is capped at 104 bytes (including NUL). Fall back to /tmp if needed.
    if (Buffer.byteLength(socketPath, "utf8") >= MAX_UNIX_SOCKET_PATH_BYTES) {
      const uid = typeof process.getuid === "function" ? process.getuid() : "u";
      socketPath = join("/tmp", `dsh-agb-${uid}-${process.pid}-${instanceTag ?? "0"}.sock`);
    }
  }

  return {
    runtimeDir,
    socketPath,
    transport: isNamedPipePath(socketPath) ? "named-pipe" : "unix-socket",
    statePath:
      typeof options.statePath === "string" && options.statePath.trim().length > 0
        ? resolve(options.statePath.trim())
        : join(runtimeDir, "state.json"),
  };
}

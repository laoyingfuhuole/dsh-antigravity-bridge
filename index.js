import { readFileSync } from "node:fs";
import { AntigravityBridgeService } from "./src/bridge-service.js";
import { startBridgeSocketServer } from "./src/socket-server.js";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

export const name = "antigravity-bridge";
export const inject = ["workspaceRegistry", "sessionController", "agents", "sessions", "llm"];

export async function apply(ctx, config = {}) {
  const logger = typeof ctx.get === "function" ? ctx.get("logger") : undefined;
  const service = new AntigravityBridgeService(ctx, {
    ...config,
    pluginVersion: pkg.version,
  });

  const handle = await startBridgeSocketServer(service, config);

  logger?.info?.(
    `[dsh-antigravity-bridge] listening on ${handle.socketPath} (default: ${service.defaults.provider}/${service.defaults.model} effort=${service.defaults.reasoningEffort}, permission=${service.defaults.permissionPreset})`
  );

  const dispose = async () => {
    await handle.close();
    logger?.info?.("[dsh-antigravity-bridge] bridge stopped");
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => dispose, "antigravity-bridge.socket-server");
  }

  return dispose;
}

export default {
  name,
  inject,
  apply,
};

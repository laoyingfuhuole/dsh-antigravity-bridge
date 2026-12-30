export const WORKSPACE_POLICY = "registered-cwd-v1";

// Labels help two local orchestrators coordinate. They are not an authentication mechanism.
export const CLIENTS = Object.freeze({ antigravity: "Antigravity", codex: "Codex" });

export function clientLabel(client) {
  if (client === undefined) return undefined;
  if (typeof client !== "string" || !Object.hasOwn(CLIENTS, client)) {
    throw Object.assign(new Error("client must be antigravity or codex"), { code: "bridge/invalid-client" });
  }
  return CLIENTS[client];
}

export function sessionTitle(title, client) {
  const label = clientLabel(client);
  const text = typeof title === "string" ? title.trim() : "";
  if (!label) return text;
  const prefix = `[${label}]`;
  return text.startsWith(prefix) ? text : `${prefix} ${text || "DSH task"}`;
}

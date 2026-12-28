/**
 * Applies a session-level permission preset without mutating the user's global
 * default preset. Designed for full-access delegated sessions guarded by
 * cc-safety-net at the tool-execution layer.
 */

export const DEFAULT_PERMISSION_PRESET = "danger-full-access";

function softGet(ctxLike, key) {
  if (!ctxLike) return undefined;
  if (typeof ctxLike.get === "function") {
    try {
      return ctxLike.get(key);
    } catch {
      return undefined;
    }
  }
  return ctxLike[key];
}

export function locatePermissionServices(rootCtx, agent) {
  const agentCtx = agent?.ctx;
  const permissionPresets =
    softGet(agentCtx, "permissionPresets") ?? softGet(rootCtx, "permissionPresets");
  const approval = softGet(agentCtx, "approval") ?? softGet(rootCtx, "approval");
  return { permissionPresets, approval };
}

export function applySessionPermissionPreset(rootCtx, agent, presetName = DEFAULT_PERMISSION_PRESET) {
  if (!presetName) {
    return { applied: false, reason: "no-preset-requested" };
  }

  const { permissionPresets, approval } = locatePermissionServices(rootCtx, agent);
  if (!permissionPresets) {
    return {
      applied: false,
      requested: presetName,
      reason: "permissionPresets service not mounted on agent or host context",
    };
  }

  const available = Array.isArray(permissionPresets.names) ? [...permissionPresets.names] : [];
  if (available.length > 0 && !available.includes(presetName)) {
    return {
      applied: false,
      requested: presetName,
      available,
      reason: `preset "${presetName}" is not configured (available: ${available.join(", ")})`,
    };
  }

  try {
    if (typeof permissionPresets.apply === "function" && approval && typeof approval.setPolicy === "function") {
      permissionPresets.apply(agent.session, presetName, (policy) => {
        approval.setPolicy(agent, policy);
      });
    } else if (typeof permissionPresets.setPreset === "function") {
      permissionPresets.setPreset({
        sessionId: agent.id ?? agent.session?.id,
        preset: presetName,
      });
    } else if (typeof permissionPresets.set === "function") {
      permissionPresets.set(agent.session, presetName);
    } else {
      return {
        applied: false,
        requested: presetName,
        reason: "permissionPresets exposes none of apply(), setPreset(), or set()",
      };
    }
  } catch (error) {
    return {
      applied: false,
      requested: presetName,
      available,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const current =
    typeof permissionPresets.current === "function" ? permissionPresets.current(agent.session) : presetName;

  return {
    applied: true,
    preset: current,
    available,
  };
}

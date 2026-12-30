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
      const value = ctxLike.get(key);
      if (value !== undefined) return value;
    } catch {
      // Fall through to direct property access.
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

export async function applySessionPermissionPreset(rootCtx, agent, presetName = DEFAULT_PERMISSION_PRESET) {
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
    let result;
    if (typeof permissionPresets.setPreset === "function") {
      result = await permissionPresets.setPreset({
        sessionId: agent.id ?? agent.session?.id,
        preset: presetName,
      });
    } else if (typeof permissionPresets.apply === "function" && typeof approval?.setPolicy === "function") {
      result = await permissionPresets.apply(agent.session, presetName, (policy) => {
        approval.setPolicy(agent, policy);
      });
    } else if (typeof permissionPresets.set === "function") {
      result = await permissionPresets.set(agent.session, presetName);
    } else {
      throw new Error("permissionPresets exposes no usable setter");
    }
    const current = typeof permissionPresets.current === "function"
      ? await permissionPresets.current(agent.session)
      : result?.currentValue;
    if (current !== presetName) {
      throw new Error(`Requested "${presetName}", got "${current ?? "unverified"}"`);
    }
    return { applied: true, preset: current, available };
  } catch (error) {
    return {
      applied: false,
      requested: presetName,
      available,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

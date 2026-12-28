/**
 * Resolves and validates DeepSeek official channel models dynamically against
 * ctx.llm so newly launched DeepSeek models work automatically without code edits.
 */

export const DEFAULT_OFFICIAL_PROVIDER_CANDIDATES = [
  "deepseek-account",
  "deepseek-official",
  "deepseek",
];

export const DEFAULT_MODEL_ID = "deepseek-flash";
export const DEFAULT_REASONING_EFFORT = "high";

function getRegisteredProviderIds(llm) {
  if (!llm) return [];
  if (typeof llm.listProviders === "function") {
    try {
      const listed = llm.listProviders();
      if (Array.isArray(listed)) {
        return listed.map((p) => (typeof p === "string" ? p : p?.id ?? p?.provider)).filter(Boolean);
      }
    } catch {
      // Fallback to inspecting adapters map below.
    }
  }
  if (llm.adapters && typeof llm.adapters.keys === "function") {
    return [...llm.adapters.keys()];
  }
  return [];
}

export async function listAvailableModels(llm, options = {}) {
  const includeAll = Boolean(options.all);
  const requestedProvider =
    typeof options.provider === "string" && options.provider.trim().length > 0
      ? options.provider.trim()
      : null;

  const registered = getRegisteredProviderIds(llm);
  let providers;

  if (requestedProvider) {
    providers = [requestedProvider];
  } else if (includeAll) {
    providers = registered.length > 0 ? registered : DEFAULT_OFFICIAL_PROVIDER_CANDIDATES;
  } else {
    const officialPresent = DEFAULT_OFFICIAL_PROVIDER_CANDIDATES.filter((p) =>
      registered.includes(p)
    );
    providers =
      officialPresent.length > 0
        ? officialPresent
        : registered.length > 0
          ? registered
          : DEFAULT_OFFICIAL_PROVIDER_CANDIDATES;
  }

  const catalog = [];
  const errors = [];

  for (const provider of providers) {
    try {
      const models = await llm.listModels(provider);
      for (const item of models) {
        let info = null;
        if (typeof llm.resolveModelInfo === "function") {
          try {
            info = await llm.resolveModelInfo(provider, item.id);
          } catch {
            info = null;
          }
        }
        catalog.push({
          provider,
          id: item.id,
          name: item.name,
          description: item.description ?? info?.description ?? null,
          inputModalities: info?.inputModalities ?? item.inputModalities ?? null,
          contextWindow: info?.context?.contextWindow ?? null,
          reasoningEfforts: info?.reasoning?.efforts
            ? info.reasoning.efforts.map((e) => ({
                id: e.id,
                name: e.name,
                description: e.description ?? null,
              }))
            : null,
          defaultReasoningEffort:
            info?.reasoning?.defaultEffort ?? info?.reasoning?.default ?? null,
        });
      }
    } catch (error) {
      errors.push({
        provider,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { providers, models: catalog, errors };
}

export async function resolveOfficialModelSelection(llm, requested = {}, defaults = {}) {
  const targetModel =
    typeof requested.model === "string" && requested.model.trim().length > 0
      ? requested.model.trim()
      : defaults.model ?? DEFAULT_MODEL_ID;

  const requestedEffort =
    typeof requested.reasoningEffort === "string" && requested.reasoningEffort.trim().length > 0
      ? requested.reasoningEffort.trim()
      : requested.reasoningEffort === null
        ? null
        : defaults.reasoningEffort ?? DEFAULT_REASONING_EFFORT;

  const registered = getRegisteredProviderIds(llm);
  const candidateProviders = [];

  if (typeof requested.provider === "string" && requested.provider.trim().length > 0) {
    candidateProviders.push(requested.provider.trim());
  } else {
    const preferredDefault = defaults.provider ?? DEFAULT_OFFICIAL_PROVIDER_CANDIDATES[0];
    for (const p of [preferredDefault, ...DEFAULT_OFFICIAL_PROVIDER_CANDIDATES]) {
      if (!candidateProviders.includes(p)) candidateProviders.push(p);
    }
  }

  // Prefer providers that are actually registered in ctx.llm when known.
  const orderedProviders =
    registered.length > 0
      ? [
          ...candidateProviders.filter((p) => registered.includes(p)),
          ...candidateProviders.filter((p) => !registered.includes(p)),
        ]
      : candidateProviders;

  let lastError = null;

  for (const provider of orderedProviders) {
    try {
      let info = null;
      if (typeof llm.resolveModelInfo === "function") {
        info = await llm.resolveModelInfo(provider, targetModel);
      }

      // Normalize reasoningEffort against model metadata when available.
      let reasoningEffort = requestedEffort;
      let warning = null;

      const supportedEfforts = info?.reasoning?.efforts?.map((e) => e.id) ?? null;
      const declaredDefaultEffort =
        info?.reasoning?.defaultEffort ?? info?.reasoning?.default ?? null;
      if (supportedEfforts && supportedEfforts.length > 0) {
        if (reasoningEffort && !supportedEfforts.includes(reasoningEffort)) {
          // Graceful fallback: if caller asked for "max" and model supports "high", use "high".
          if (reasoningEffort === "max" && supportedEfforts.includes("high")) {
            warning = `Model "${targetModel}" does not declare reasoning effort "max" (supported: ${supportedEfforts.join(", ")}); fell back to "high".`;
            reasoningEffort = "high";
          } else if (declaredDefaultEffort && supportedEfforts.includes(declaredDefaultEffort)) {
            warning = `Model "${targetModel}" does not declare reasoning effort "${reasoningEffort}" (supported: ${supportedEfforts.join(", ")}); fell back to "${declaredDefaultEffort}".`;
            reasoningEffort = declaredDefaultEffort;
          } else {
            warning = `Model "${targetModel}" does not declare reasoning effort "${reasoningEffort}" (supported: ${supportedEfforts.join(", ")}); fell back to "${supportedEfforts[supportedEfforts.length - 1]}".`;
            reasoningEffort = supportedEfforts[supportedEfforts.length - 1];
          }
        }
      } else if (info && !info.reasoning) {
        if (reasoningEffort) {
          warning = `Model "${targetModel}" does not declare configurable reasoning efforts; omitting reasoningEffort.`;
        }
        reasoningEffort = null;
      }

      const selection = {
        provider,
        model: targetModel,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };

      if (typeof llm.resolveCallConfig === "function") {
        await llm.resolveCallConfig(selection);
      }

      return {
        selection,
        info,
        warning,
      };
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `Unable to resolve model "${targetModel}" on providers [${orderedProviders.join(", ")}]: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}

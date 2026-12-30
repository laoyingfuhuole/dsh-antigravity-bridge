// Controller.wait describes quiescence. Only durable events can identify how a turn ended.
// Do not infer success from assistant text, which can predate an error or a later request.

function extractTurnReason(event) {
  const value = event?.data?.reason;
  return typeof value === "string" ? value : value?.kind ?? null;
}

function extractTurnError(event) {
  const reason = event?.data?.reason;
  const err =
    event?.data?.error ?? (reason && typeof reason === "object" ? reason.error : undefined);
  return err ?? null;
}

function classifyUserMessage(event) {
  // Replace-surface maintenance events (e.g. compact-checkpoint) are never prompt turns.
  if (event?.surfaceOp === "replace") return "context";
  const source = event?.data?.source ?? event?.data?.message?.source;
  const kind = source?.kind;
  if (kind === "user" || kind === "retry") return "user";
  if (kind === "goal") return "goal";
  if (kind === undefined && typeof source?.rpcId === "string" && source.rpcId.length > 0) {
    return "user";
  }
  return "context";
}

export function inspectTurn(records, afterSeq, requestId) {
  const bound = requestId !== undefined;
  let matched = !bound;
  let requestSeq;
  let replyThroughSeq;
  let reason = null;
  let turnError = null;
  let superseded = false;
  let goalContinued = false;
  let inRequestTurn = !bound;
  let requestTurnEnded = false;
  // Tracks a subsequent turn that began after our request matched, until its trigger source is seen.
  let subsequentTurnPendingSource = false;
  let permanentlySuperseded = false;

  for (const record of records) {
    const event = record?.event ?? record;
    if (!event || !(event.seq > afterSeq)) continue;

    if (event.type === "turn/start") {
      if (bound && matched) {
        if (subsequentTurnPendingSource) {
          // Prior subsequent turn ended/restarted without a goal trigger -> unknown turn.
          permanentlySuperseded = true;
        }
        inRequestTurn = false;
        subsequentTurnPendingSource = true;
        // Conservative default until a trigger user/message identifies a goal continuation.
        superseded = true;
      } else if (!bound) {
        reason = null;
        turnError = null;
      }
      continue;
    }

    if (event.type === "user/message") {
      const kind = classifyUserMessage(event);
      if (kind === "context") {
        // Pure context/maintenance injections (runtime-context, compact-checkpoint, etc.)
        // never clear a recorded turn/end reason or supersede a prompt.
        continue;
      }

      const source = event.data?.source ?? event.data?.message?.source;
      if (bound && kind === "user" && source?.rpcId === requestId) {
        matched = true;
        requestSeq = event.seq;
        replyThroughSeq = undefined;
        reason = null;
        turnError = null;
        superseded = false;
        permanentlySuperseded = false;
        goalContinued = false;
        inRequestTurn = true;
        requestTurnEnded = false;
        subsequentTurnPendingSource = false;
      } else if (bound && matched) {
        if (kind === "goal" && subsequentTurnPendingSource && !permanentlySuperseded && requestTurnEnded) {
          // A DSH goal-driver continuation followed our completed turn:
          // preserve the bounded reply/outcome of our own turn while flagging goalContinued
          // so callers do not treat the overall goal or session as verified/archivable.
          goalContinued = true;
          superseded = false;
          subsequentTurnPendingSource = false;
        } else if (kind === "user") {
          permanentlySuperseded = true;
          superseded = true;
          inRequestTurn = false;
          subsequentTurnPendingSource = false;
        }
      } else if (!bound && (kind === "user" || kind === "goal")) {
        reason = null;
        turnError = null;
      }
      continue;
    }

    if (event.type === "turn/end") {
      if (!bound) {
        reason = extractTurnReason(event);
        turnError = extractTurnError(event);
        replyThroughSeq = event.seq;
      } else if (matched && inRequestTurn && !superseded) {
        reason = extractTurnReason(event);
        turnError = extractTurnError(event);
        replyThroughSeq = event.seq;
        requestTurnEnded = true;
        inRequestTurn = false;
      } else if (bound && matched) {
        if (subsequentTurnPendingSource) {
          permanentlySuperseded = true;
        }
        subsequentTurnPendingSource = false;
      }
    }
  }

  return {
    bound,
    turnReason: superseded ? null : reason,
    turnError: superseded ? null : turnError,
    superseded,
    goalContinued,
    matched,
    requestSeq,
    replyThroughSeq: superseded ? undefined : replyThroughSeq,
  };
}

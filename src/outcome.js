// Controller.wait describes quiescence. Only durable events can identify how a turn ended.
// Do not infer success from assistant text, which can predate an error or a later request.
export function inspectTurn(records, afterSeq, requestId) {
  let matched = requestId === undefined;
  let requestSeq;
  let reason = null;
  let superseded = false;
  for (const record of records) {
    const event = record?.event ?? record;
    if (!event || !(event.seq > afterSeq)) continue;
    if (event.type === "turn/start") {
      if (requestId && matched) superseded = true;
      reason = null;
    } else if (event.type === "user/message") {
      const source = event.data?.source ?? event.data?.message?.source;
      if (source?.rpcId === requestId && requestId) {
        matched = true;
        requestSeq = event.seq;
      } else if (requestId && matched && source?.kind === "user") superseded = true;
      reason = null;
    } else if (event.type === "turn/end" && matched && !superseded) {
      const value = event.data?.reason;
      reason = typeof value === "string" ? value : value?.kind ?? null;
    }
  }
  return { turnReason: superseded ? null : reason, superseded, matched, requestSeq };
}

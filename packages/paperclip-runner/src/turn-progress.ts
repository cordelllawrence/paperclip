// A single optional extension for recent, distinct document revisions.
// Retain only revision identifiers. Incomplete receipts are not evidence.
export function turnProgress(timeoutMs: number, requestedMs = 0) {
  const grace = Number.isSafeInteger(requestedMs) && requestedMs > 0
    ? Math.min(requestedMs, 300_000, Math.floor(timeoutMs / 4)) : 0;
  const seen = new Set<string>();
  let recent = -Infinity;
  let extended = false;
  return {
    record(payload: Record<string, unknown>, now: number) {
      if (!grace || extended || seen.size >= 512 || payload.status !== "completed" ||
          typeof payload.name !== "string" || !/^(?:paperclip_)?(?:read|write)_(?:task_)?document$/.test(payload.name) ||
          typeof payload.output !== "string") return;
      try {
        const outer = JSON.parse(payload.output);
        const receipt = typeof outer?.text === "string" ? JSON.parse(outer.text) : outer;
        if ([outer, receipt].some(value => !value || value.success === false || value.ok === false ||
          value.error || value.disposition === "rejected")) return;
        const revision = (receipt.document ?? receipt.data ?? receipt).latestRevisionId;
        if (typeof revision !== "string" || !revision.trim() || revision.length > 128 || seen.has(revision)) return;
        seen.add(revision);
        recent = now;
      } catch { /* truncated receipt */ }
    },
    extend(now: number) {
      if (!grace || extended || now - recent > Math.min(120_000, timeoutMs / 4)) return 0;
      extended = true;
      return grace;
    },
  };
}

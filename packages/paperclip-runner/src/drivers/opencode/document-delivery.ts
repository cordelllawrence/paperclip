import { createHash } from "node:crypto";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function documentTarget(tool: string, input: unknown) {
  if (!/^(?:paperclip_)?write_(?:task_)?document$/.test(tool) || !record(input)) return null;
  const path = record(input.path) ? input.path : {};
  const key = input.key ?? path.key;
  if (typeof key !== "string" || !key) return null;
  const identity = JSON.stringify([input.taskId ?? input.issueId ?? path.id ?? null, key]);
  return "document:" + createHash("sha256").update(identity).digest("hex");
}

function receipt(value: unknown) {
  if (record(value) && typeof value.text === "string") {
    try { value = JSON.parse(value.text); } catch { return null; }
  }
  if (!record(value) || value.error || value.success === false || value.ok === false ||
      value.disposition === "rejected") return null;
  return value;
}

function applied(value: Record<string, unknown>) {
  const doc = value.disposition === "applied" ? value.document : value.ok === true ? value.data : null;
  return record(doc) && typeof doc.latestRevisionId === "string" && doc.latestRevisionId ? doc : null;
}

const cursors = new Map([
  ["read_document", "bodyOffset"], ["read_task_document", "bodyOffset"],
  ["get_task", "taskOffset"], ["get_task_context", "taskOffset"],
]);

// State belongs to one bridge. Keep fingerprints only. Every page must pass
// through the controller again with the original, authorized arguments.
export class DocumentDelivery {
  private readonly enabled = new Map<string, string>();
  private readonly versions = new Map<string, string>();
  private readonly failed = new Set<string>();
  private pending = 0;
  private readonly repairVersions = new Map<string, string>();
  private readonly rejectedFinishes = new Set<string>();

  noteRead(tool: string, args: unknown, result: unknown) {
    if (!this.failed.size || (tool !== "read_document" && tool !== "read_task_document")) return;
    const target = documentTarget("write_document", args);
    if (!target || !this.failed.has(target)) return;
    const value = receipt(result);
    const doc = value?.document ?? value?.data;
    if (record(doc) && typeof doc.latestRevisionId === "string" &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(doc.latestRevisionId)) {
      this.repairVersions.set(target, doc.latestRevisionId);
    }
  }

  finishError(callId: string) {
    if (this.rejectedFinishes.size < 3) this.rejectedFinishes.add(callId);
    const revision = this.failed.size === 1 ? this.repairVersions.get([...this.failed][0]!) : undefined;
    const repair = revision
      ? 'Merge your changes with the document you read and save with baseRevisionId "' + revision + '".'
      : "Read the latest revision and retry with latestRevisionId as baseRevisionId.";
    return "A document edit failed or is pending. " + repair + (this.rejectedFinishes.size >= 3
      ? " Stop retrying finish. If you cannot verify the save, use paperclip_block and report the failed edit."
      : " If unable to save, use paperclip_block.");
  }

  enable(name: string, schema: Record<string, unknown>) {
    const cursor = cursors.get(name);
    if (!cursor) return;
    const properties = record(schema.properties) ? schema.properties : {};
    if (Object.hasOwn(properties, cursor)) return;
    schema.properties = { ...properties, [cursor]: {
      type: "integer", minimum: 0, description: "Use the next offset returned by a partial read.",
    } };
    this.enabled.set(name, cursor);
  }

  strip(tool: string, args: unknown) {
    const copy = structuredClone(args);
    const cursor = this.enabled.get(tool);
    if (cursor && record(copy)) delete copy[cursor];
    return copy;
  }

  rejected(tool: string, input: unknown) {
    const target = documentTarget(tool, input);
    if (target) { this.repairVersions.delete(target); this.failed.add(target); }
  }

  unresolved() {
    return this.pending > 0 || this.failed.size > 0;
  }

  async observe(target: string, execution: Promise<unknown>) {
    this.pending++;
    let saved = false;
    try {
      const result = await execution;
      const value = receipt(result);
      saved = !!value && !!applied(value);
      return result;
    } finally {
      this.pending--;
      this.repairVersions.delete(target);
      if (saved) {
        this.failed.delete(target);
        this.rejectedFinishes.clear();
      }
      else this.failed.add(target);
    }
  }

  format(tool: string, args: unknown, text: string) {
    const cursor = this.enabled.get(tool);
    const offset = cursor && record(args) && typeof args[cursor] === "number" ? Number(args[cursor]) : 0;
    const large = Buffer.byteLength(text) >= 3500;
    if (!cursor && !large) return text;
    if (text === "undefined") return text;
    const outer = JSON.parse(text);
    const value = receipt(outer);
    if (!value) return text;
    const api = value.ok === true && value.apiOperationId;
    const data = api ? value.data : value;
    const pack = (part: unknown) => JSON.stringify(api ? { ...value, data: part } : part);
    if (!cursor) {
      if (tool === "write_document" || tool === "write_task_document") {
        const doc = applied(value);
        if (!doc || typeof doc.body !== "string") return text;
        delete doc.body;
        doc.bodyOmitted = true;
        if (outer !== value) outer.text = JSON.stringify(value);
        return JSON.stringify(outer);
      }
      if (tool !== "list_documents" && tool !== "list_task_documents") return text;
      const list = api ? data : value.documents;
      if (!Array.isArray(list)) return text;
      for (const doc of list) {
        if (record(doc) && typeof doc.body === "string") {
          delete doc.body;
          doc.bodyOmitted = true;
        }
      }
      return JSON.stringify(value);
    }
    if (!record(data)) return text;
    const doc = record(data.document) ? data.document : data;
    const task = cursor === "taskOffset";
    const source = task ? JSON.stringify(data) : doc.body;
    if (typeof source !== "string") return text;
    const identity = JSON.stringify([tool, this.strip(tool, args)]);
    const digest = createHash("sha256").update(source).update(JSON.stringify(doc.latestRevisionId ?? null)).digest("hex");
    const prior = this.versions.get(identity);
    if (offset && prior && prior !== digest) return pack({ error: "Content changed. Restart at " + cursor + " 0." });
    this.versions.set(identity, digest);
    if (!large && !offset) return text;
    if (task && record(args) && args.taskOffset == null) {
      const info = record(data.activeTask) ? data.activeTask : record(data.task) ? data.task : data;
      const docs = info.documentSummaries ?? data.documentSummaries;
      const summary = pack({
        id: info.id, identifier: info.identifier, title: info.title, status: info.status,
        parentId: info.parentId, assigneeAgentId: info.assigneeAgentId, sourceTrust: info.sourceTrust ?? data.sourceTrust,
        description: typeof info.description === "string" ? Array.from(info.description).slice(0, 500).join("") : undefined,
        documentSummaries: Array.isArray(docs) ? docs.filter(record).slice(0, 6)
          .map(({ key, latestRevisionId }) => ({ key, latestRevisionId })) : undefined,
        partial: true, instruction: "Summary only. Request full JSON with taskOffset 0, then use nextTaskOffset.",
      });
      if (Buffer.byteLength(summary) < 3500) return summary;
    }
    const chars = Array.from(source);
    const next = task ? "nextTaskOffset" : "nextBodyOffset";
    const meta = task ? {} : {
      key: doc.key, title: doc.title, latestRevisionId: doc.latestRevisionId,
      latestRevisionNumber: doc.latestRevisionNumber,
      editHint: "Read all pages before replacing the body. Use latestRevisionId as baseRevisionId.",
    };
    for (let count = Math.min(3000, chars.length - offset); count >= 0; count = Math.floor(count * 0.8)) {
      const end = offset + count;
      if (!count && end !== chars.length) break;
      const result = pack({
        ...meta, sourceTrust: doc.sourceTrust ?? data.sourceTrust ?? value.sourceTrust,
        [cursor]: offset, totalCharacters: chars.length,
        [task ? "jsonFragment" : "body"]: chars.slice(offset, end).join(""),
        ...(end === chars.length ? { complete: true } : {
          [next]: end, instruction: "Repeat this request with " + cursor + " set to " + next + ".",
        }),
      });
      if (Buffer.byteLength(result) < 3500) return result;
      if (!count) break;
    }
    return pack({ error: "Page unavailable. Check metadata size and restart at " + cursor + " 0." });
  }
}

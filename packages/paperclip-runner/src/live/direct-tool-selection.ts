import { setImmediate } from "node:timers/promises";
import { runAttachToolCatalogBytes, runAttachToolCatalogByteLimit } from "../control-plane/durable-prp-control-plane.js";
import { codexSemanticToolSpecs } from "../drivers/codex/codex-driver-values.js";
import { admitToolInputSchema } from "../drivers/tool-input-schema.js";
import type { NativeToolCatalog } from "../contracts/types.js";
import { bridgeToolListBudget } from "../drivers/tool-list-budget.js";
import {
  authorizedToolSet,
  RUNNER_AUTHORIZED_TOOL_BYTES,
  RUNNER_AUTHORIZED_TOOL_LIMIT,
} from "./runnerd-codex-transport.js";

type Definition = Readonly<Record<string, unknown>>;

function bytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function usable(tool: Definition): tool is Definition & { inputSchema: Record<string, unknown> } {
  return typeof tool.name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(tool.name)
    && typeof tool.description === "string" && tool.description.trim().length > 0
    && !tool.description.includes("\0") && Buffer.byteLength(tool.description) <= 16 * 1024
    && tool.inputSchema !== null && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema);
}

// Grammar compilation can fail well below the transport byte limit. Offer
// only flat, closed scalar schemas here. Discovery still serves all other tools.
function simpleAppSchema(schema: Record<string, unknown>) {
  if (schema.type !== "object" || schema.additionalProperties !== false ||
      Object.keys(schema).some(key => !["type", "properties", "required", "additionalProperties", "description"].includes(key))) return false;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return false;
  const fields = Object.values(properties);
  return fields.length <= 4 && fields.every(field =>
    field && typeof field === "object" && ["string", "integer", "number", "boolean"].includes(field.type)
    && Object.keys(field).every(key => ["type", "description", "minLength", "maxLength"].includes(key)));
}

export async function selectRunnerDirectTools<T extends Definition>(input: {
  /** Pass the harness descriptor's capabilities.toolCatalog, including undefined for Runner defaults. */
  toolCatalog: NativeToolCatalog | undefined;
  extraMcpServerCount?: number;
  reservedRunAttachBytes?: number;
  reserved: readonly Definition[];
  authorizedCandidates(limit: number): AsyncIterable<T | null> | Iterable<T | null>;
}): Promise<T[]> {
  const { toolCatalog } = input;
  if (toolCatalog?.appToolDelivery === "deferred") return [];
  const bounded = toolCatalog?.appToolDelivery === "bounded";
  const required = [...input.reserved, ...codexSemanticToolSpecs()];
  const slots = Math.min(RUNNER_AUTHORIZED_TOOL_LIMIT, toolCatalog?.maxOperations ?? Infinity) - required.length;
  if (!Number.isInteger(slots) || slots <= 0) return [];
  const catalogLimit = Math.min(
    RUNNER_AUTHORIZED_TOOL_BYTES,
    runAttachToolCatalogByteLimit(input.reservedRunAttachBytes),
    toolCatalog?.maxBytes ?? Infinity,
  );
  const catalogBytes = (tools: readonly Definition[]) =>
    runAttachToolCatalogBytes(authorizedToolSet(tools));
  let remaining = catalogLimit - catalogBytes(required);
  if (!(remaining > 0)) return [];
  const bridge = toolCatalog?.bridge
    ? bridgeToolListBudget(toolCatalog.bridge, input.extraMcpServerCount)
    : null;
  const bridgeBytes = (tool: Definition) => bridge ? bytes(tool) + bridge.perToolOverheadBytes : 0;
  let bridgeRemaining = bridge ? bridge.maxBytes - required.reduce((n, tool) => n + bridgeBytes(tool), 0) : Infinity;
  if (bridgeRemaining <= 0) return [];
  let appBytes = bounded ? 2048 : Infinity;
  const emptyCatalogBytes = catalogBytes([]);
  const selected: T[] = [];
  const names = new Set(required.map(tool => tool.name));
  const limit = Math.min(slots + Math.min(slots, 32), bounded ? 16 : Infinity);
  function include(candidate: T) {
    if (names.has(candidate.name) || !usable(candidate)) return;
    let delta: number;
    let bridgeDelta: number;
    try {
      delta = catalogBytes([candidate]) - emptyCatalogBytes + 1;
      bridgeDelta = bridgeBytes(candidate);
    } catch {
      return;
    }
    if (delta > remaining || bridgeDelta > bridgeRemaining || delta > appBytes) return;
    if (bounded && !simpleAppSchema(candidate.inputSchema)) return;
    if (!admitToolInputSchema(candidate.inputSchema, { omitSchema: true }).ok) return;
    selected.push(candidate);
    names.add(candidate.name);
    remaining -= delta;
    appBytes -= delta;
    bridgeRemaining -= bridgeDelta;
  }
  let inspected = 0;
  let lastYield = performance.now();
  for await (const candidate of input.authorizedCandidates(limit)) {
    if (performance.now() - lastYield >= 8) {
      await setImmediate();
      lastYield = performance.now();
    }
    inspected++;
    if (candidate) include(candidate);
    if (inspected === limit || selected.length === slots || (bounded && selected.length === 2)) break;
  }
  return selected;
}

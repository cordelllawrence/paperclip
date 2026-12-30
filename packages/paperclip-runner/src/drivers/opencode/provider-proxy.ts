import { guideAssignedTools, narrowUnproductiveLookups } from "./exploration-feedback.js";
import { guardFinishStream, type StreamCutoff } from "./finish-stream.js";
import { modelProfile } from "./model-profile.js";
import { localReasoning } from "./local-reasoning.js";
import { selectLookupHistory, shortenLookupInstructions } from "./lookup-instructions.js";
import { compactLookupHistory, createRouter, lookupCatalog, routingConfig } from "./chat-routing.js";
import { compactGreetingHistory, narrowLocalGreeting, stableLocations } from "./greeting.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as requestHttp,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import { Agent as HttpsAgent, request as requestHttps } from "node:https";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { getCACertificates } from "node:tls";

import { isOpenRouterUrl, OPENROUTER_ATTRIBUTION_HEADERS } from "../openrouter-attribution.js";
import { redactOpenCodeModelRequest } from "./output-custody.js";
import {
  createOpenCodeProviderTrafficMeter,
  type OpenCodeProviderTrafficMeter,
} from "./provider-traffic.js";
import { attributeUnsupportedToolMedia } from "./tool-media-attribution.js";
import { createUpstreamServedTap, type UpstreamServed } from "./upstream-served.js";

export type OpenCodeProviderProtocol =
  | "openai_compatible_gateway"
  | "google"
  | "anthropic"
  | "openai"
  | "xai"
  | "groq"
  | "opencode";

export interface OpenCodeProviderRoute {
  localRegistry?: boolean;
  configurableReasoning?: boolean;
  protocol: OpenCodeProviderProtocol;
  baseUrl: string;
  key: string;
  localBasePath: "/v1" | "/v1beta";
  overrideOpenAiCompatible?: {
    name: string;
  };
}

export interface OpenCodeProviderProxy {
  baseURL: string;
  token: string;
  traffic: OpenCodeProviderTrafficMeter;
  reasoning: ReturnType<typeof localReasoning>;
  close(): Promise<void>;
}

const DIRECT_PROVIDER_DEFAULTS: Readonly<
  Record<
    Exclude<OpenCodeProviderProtocol, "openai_compatible_gateway">,
    {
      baseUrl: string;
      localBasePath: "/v1" | "/v1beta";
      envKeys: readonly string[];
    }
  >
> = {
  google: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    localBasePath: "/v1beta",
    envKeys: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"],
  },
  anthropic: {
    baseUrl: "https://api.anthropic.com/v1",
    localBasePath: "/v1",
    envKeys: ["ANTHROPIC_API_KEY"],
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    localBasePath: "/v1",
    envKeys: ["OPENAI_API_KEY"],
  },
  xai: {
    baseUrl: "https://api.x.ai/v1",
    localBasePath: "/v1",
    envKeys: ["XAI_API_KEY"],
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1",
    localBasePath: "/v1",
    envKeys: ["GROQ_API_KEY"],
  },
  opencode: {
    baseUrl: "https://opencode.ai/zen/v1",
    localBasePath: "/v1",
    envKeys: ["OPENCODE_API_KEY"],
  },
};

export const OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS: readonly string[] = Object.values(
  DIRECT_PROVIDER_DEFAULTS,
).flatMap((spec) => spec.envKeys);


interface LocalProviderSpec {
  baseUrl: string;
  apiKey?: string;
  displayName?: string;
  localBasePath?: "/v1" | "/v1beta";
}

let CACHED_LOCAL_PROVIDERS: Record<string, LocalProviderSpec> | null = null;
let CACHED_LOCAL_PROVIDERS_RAW: string | undefined;

function readLocalProvidersRegistry(
  environment: NodeJS.ProcessEnv,
): Record<string, LocalProviderSpec> {
  const raw = environment.PAPERCLIP_LOCAL_PROVIDERS ?? process.env.PAPERCLIP_LOCAL_PROVIDERS;
  if (CACHED_LOCAL_PROVIDERS !== null && CACHED_LOCAL_PROVIDERS_RAW === raw) {
    return CACHED_LOCAL_PROVIDERS;
  }
  CACHED_LOCAL_PROVIDERS_RAW = raw;
  if (!raw || typeof raw !== "string") {
    CACHED_LOCAL_PROVIDERS = {};
    return CACHED_LOCAL_PROVIDERS;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      CACHED_LOCAL_PROVIDERS = {};
      return CACHED_LOCAL_PROVIDERS;
    }
    const registry: Record<string, LocalProviderSpec> = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (!name || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.baseUrl !== "string" || !entry.baseUrl.trim()) continue;
      registry[name] = {
        baseUrl: entry.baseUrl.trim(),
        apiKey: typeof entry.apiKey === "string" ? entry.apiKey : undefined,
        displayName: typeof entry.displayName === "string" ? entry.displayName : undefined,
        localBasePath:
          entry.localBasePath === "/v1beta" ? "/v1beta" : "/v1",
      };
    }
    CACHED_LOCAL_PROVIDERS = registry;
    return CACHED_LOCAL_PROVIDERS;
  } catch {
    CACHED_LOCAL_PROVIDERS = {};
    return CACHED_LOCAL_PROVIDERS;
  }
}

export function listLocalProviderNames(
  environment: NodeJS.ProcessEnv = process.env,
): string[] {
  return Object.keys(readLocalProvidersRegistry(environment));
}

export function resolveOpenCodeProviderRoute(
  modelProvider: string | undefined,
  explicitEnvironment: NodeJS.ProcessEnv | undefined,
  providerEnvironment: NodeJS.ProcessEnv,
): OpenCodeProviderRoute | null {
  if (!modelProvider) return null;
  if (modelProvider === "openrouter") {
    const aiProxyBaseUrl =
      providerEnvironment.PAPERCLIP_AI_PROXY_BASE_URL?.trim()
      || providerEnvironment.PAPERCLIP_OPENROUTER_PROXY_URL?.trim();
    if (aiProxyBaseUrl) {
      const aiProxyToken =
        providerEnvironment.PAPERCLIP_AI_PROXY_TOKEN?.trim()
          ? providerEnvironment.PAPERCLIP_AI_PROXY_TOKEN
          : providerEnvironment.PAPERCLIP_OPENROUTER_PROXY_TOKEN
            ?? providerEnvironment.PAPERCLIP_AI_PROXY_TOKEN
            ?? "";
      return {
        protocol: "openai_compatible_gateway",
        baseUrl: aiProxyBaseUrl,
        key: aiProxyToken,
        localBasePath: "/v1",
        overrideOpenAiCompatible: { name: "OpenRouter" },
      };
    }
    return {
      protocol: "openai_compatible_gateway",
      baseUrl: "https://openrouter.ai/api/v1",
      key: providerEnvironment.OPENROUTER_API_KEY ?? "",
      localBasePath: "/v1",
      overrideOpenAiCompatible: { name: "OpenRouter" },
    };
  }
  if (modelProvider === "paperclip" && explicitEnvironment?.PAPERCLIP_AI_PROVIDER_URL) {
    return {
      protocol: "openai_compatible_gateway",
      configurableReasoning: true,
      baseUrl: explicitEnvironment.PAPERCLIP_AI_PROVIDER_URL,
      key: explicitEnvironment.PAPERCLIP_AI_PROVIDER_KEY ?? "",
      localBasePath: "/v1",
      overrideOpenAiCompatible: { name: "Paperclip connection" },
    };
  }
  const localRegistry = readLocalProvidersRegistry(providerEnvironment);
  const localMatch = localRegistry[modelProvider];
  if (localMatch) {
    const envOverrideKey =
      explicitEnvironment?.[`PAPERCLIP_LOCAL_PROVIDER_${modelProvider.toUpperCase()}_KEY`];
    return {
      protocol: "openai_compatible_gateway",
      localRegistry: true,
      configurableReasoning: true,
      baseUrl: localMatch.baseUrl,
      key: (envOverrideKey ?? localMatch.apiKey ?? "").toString(),
      localBasePath: (localMatch.localBasePath ?? "/v1") as "/v1" | "/v1beta",
      overrideOpenAiCompatible: {
        name: localMatch.displayName ?? modelProvider,
      },
    };
  }
  if (!explicitEnvironment) return null;
  if (!Object.hasOwn(DIRECT_PROVIDER_DEFAULTS, modelProvider)) return null;
  const protocol = modelProvider as Exclude<OpenCodeProviderProtocol, "openai_compatible_gateway">;
  const spec = DIRECT_PROVIDER_DEFAULTS[protocol];
  let key = "";
  for (const envKey of spec.envKeys) {
    const candidate = explicitEnvironment[envKey]?.trim();
    if (candidate) {
      key = candidate;
      break;
    }
  }
  if (!key) return null;
  return {
    protocol,
    baseUrl: spec.baseUrl,
    key,
    localBasePath: spec.localBasePath,
  };
}

type ProxyAuthMode = "bearer" | "x-api-key" | "x-goog-api-key";

function secretEquals(actual: string | undefined, expected: string): boolean {
  if (typeof actual !== "string") return false;
  const left = Buffer.from(actual, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function headerString(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

function verifyProxyAuth(
  protocol: OpenCodeProviderProtocol,
  headers: IncomingHttpHeaders,
  token: string,
): ProxyAuthMode | null {
  const expectedBearer = `Bearer ${token}`;
  switch (protocol) {
    case "openai_compatible_gateway":
    case "openai":
    case "xai":
    case "groq":
      return secretEquals(headerString(headers, "authorization"), expectedBearer) ? "bearer" : null;
    case "google":
      return secretEquals(headerString(headers, "x-goog-api-key"), token) ? "x-goog-api-key" : null;
    case "anthropic":
      return secretEquals(headerString(headers, "x-api-key"), token) ? "x-api-key" : null;
    case "opencode":
      if (secretEquals(headerString(headers, "authorization"), expectedBearer)) return "bearer";
      if (secretEquals(headerString(headers, "x-api-key"), token)) return "x-api-key";
      if (secretEquals(headerString(headers, "x-goog-api-key"), token)) return "x-goog-api-key";
      return null;
  }
}

interface MatchedUpstreamRequest {
  upstreamSuffix: string;
  requirePayloadModel: boolean;
  rejectGatewayOverrides: boolean;
  rewriteUnsupportedToolMedia: boolean;
  forwardAnthropicHeaders: boolean;
  forwardOpenCodeHeaders: boolean;
}

function matchProviderProxyRequest(
  protocol: OpenCodeProviderProtocol,
  rawUrl: string | undefined,
  model: string,
): MatchedUpstreamRequest | null {
  if (!rawUrl || !rawUrl.startsWith("/")) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    return null;
  }
  const encodedModel = encodeURIComponent(model);
  const { pathname, search } = parsed;
  switch (protocol) {
    case "openai_compatible_gateway":
      if (rawUrl !== "/v1/chat/completions") return null;
      return {
        upstreamSuffix: "/chat/completions",
        requirePayloadModel: true,
        rejectGatewayOverrides: true,
        rewriteUnsupportedToolMedia: true,
        forwardAnthropicHeaders: false,
        forwardOpenCodeHeaders: false,
      };
    case "google": {
      const streamPath = `/v1beta/models/${encodedModel}:streamGenerateContent`;
      const generatePath = `/v1beta/models/${encodedModel}:generateContent`;
      if (pathname === streamPath && (search === "" || search === "?alt=sse")) {
        return {
          upstreamSuffix: `/models/${encodedModel}:streamGenerateContent${search}`,
          requirePayloadModel: false,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: false,
        };
      }
      if (pathname === generatePath && search === "") {
        return {
          upstreamSuffix: `/models/${encodedModel}:generateContent`,
          requirePayloadModel: false,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: false,
        };
      }
      return null;
    }
    case "anthropic":
      if (pathname !== "/v1/messages" || search !== "") return null;
      return {
        upstreamSuffix: "/messages",
        requirePayloadModel: true,
        rejectGatewayOverrides: false,
        rewriteUnsupportedToolMedia: false,
        forwardAnthropicHeaders: true,
        forwardOpenCodeHeaders: false,
      };
    case "openai":
    case "xai":
      if (search !== "") return null;
      if (pathname === "/v1/responses") {
        return {
          upstreamSuffix: "/responses",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: false,
        };
      }
      if (pathname === "/v1/chat/completions") {
        return {
          upstreamSuffix: "/chat/completions",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: true,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: false,
        };
      }
      return null;
    case "groq":
      if (pathname !== "/v1/chat/completions" || search !== "") return null;
      return {
        upstreamSuffix: "/chat/completions",
        requirePayloadModel: true,
        rejectGatewayOverrides: false,
        rewriteUnsupportedToolMedia: true,
        forwardAnthropicHeaders: false,
        forwardOpenCodeHeaders: false,
      };
    case "opencode": {
      if (pathname === "/v1/chat/completions" && search === "") {
        return {
          upstreamSuffix: "/chat/completions",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: true,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: true,
        };
      }
      if (pathname === "/v1/responses" && search === "") {
        return {
          upstreamSuffix: "/responses",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: true,
        };
      }
      if (pathname === "/v1/messages" && search === "") {
        return {
          upstreamSuffix: "/messages",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: true,
          forwardOpenCodeHeaders: true,
        };
      }
      const streamPath = `/v1/models/${encodedModel}:streamGenerateContent`;
      const generatePath = `/v1/models/${encodedModel}:generateContent`;
      if (pathname === streamPath && (search === "" || search === "?alt=sse")) {
        return {
          upstreamSuffix: `/models/${encodedModel}:streamGenerateContent${search}`,
          requirePayloadModel: false,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: true,
        };
      }
      if (pathname === generatePath && search === "") {
        return {
          upstreamSuffix: `/models/${encodedModel}:generateContent`,
          requirePayloadModel: false,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: true,
        };
      }
      return null;
    }
  }
}

function buildUpstreamHeaders(input: {
  route: OpenCodeProviderRoute;
  authMode: ProxyAuthMode;
  matched: MatchedUpstreamRequest;
  incomingHeaders: IncomingHttpHeaders;
  contentLength: number;
}): Record<string, string | number> {
  const headers: Record<string, string | number> = {
    ...(isOpenRouterUrl(input.route.baseUrl) ? OPENROUTER_ATTRIBUTION_HEADERS : {}),
    "Content-Type": "application/json",
    "Content-Length": input.contentLength,
  };
  if (input.route.key) {
    if (input.authMode === "bearer") headers.Authorization = `Bearer ${input.route.key}`;
    else if (input.authMode === "x-api-key") headers["x-api-key"] = input.route.key;
    else if (input.authMode === "x-goog-api-key") headers["x-goog-api-key"] = input.route.key;
  }
  if (input.matched.forwardAnthropicHeaders) {
    for (const name of ["anthropic-version", "anthropic-beta"]) {
      const value = headerString(input.incomingHeaders, name);
      if (value) headers[name] = value;
    }
  }
  if (input.matched.forwardOpenCodeHeaders) {
    for (const name of ["x-opencode-client", "x-opencode-project", "x-opencode-request", "x-opencode-session"]) {
      const value = headerString(input.incomingHeaders, name);
      if (value) headers[name] = value;
    }
  }
  return headers;
}

// An interrupted manager can resume an earlier session. Preserve the prior
// conversation and tool receipts, but omit reasoning from earlier assignments.
function compactRecoveryHistory(messages: unknown) {
  if (!Array.isArray(messages)) return;
  let identifier: string | undefined;
  let boundary = -1;
  for (const [index, message] of messages.entries()) {
    if (message?.role !== "user") continue;
    if (typeof message.content !== "string") return;
    let envelope;
    try { envelope = JSON.parse(message.content); } catch { return; }
    if (envelope?.schema === "paperclip.native-continuation.v1") continue;
    if (envelope?.schema !== "paperclip.native-model-envelope.v3") return;
    const task = envelope.task;
    if (typeof task?.identifier !== "string" || !task.identifier || typeof task.prompt !== "string") return;
    if (identifier && identifier !== task.identifier) return;
    boundary = identifier && /^- reason: issue_blocker_stalled\s*$/m.test(task.prompt) ? index : -1;
    identifier = task.identifier;
  }
  for (let i = 0; i < boundary; i++) {
    const m = messages[i];
    if (m?.role === "assistant" && typeof m.reasoning_content === "string") delete m.reasoning_content;
  }
}

function compactTaskRequest(payload: Record<string, unknown>) {
  if (!Array.isArray(payload.messages)) return false
  let task
  for (const message of payload.messages) {
    if (message?.role !== 'user') continue
    if (typeof message.content !== 'string') return false
    let envelope
    try { envelope = JSON.parse(message.content) } catch { return false }
    if (envelope?.schema === 'paperclip.native-model-envelope.v3') task = envelope.task
    else if (envelope?.schema !== 'paperclip.native-continuation.v1') return false
  }
  if (!task?.identifier || typeof task.prompt !== 'string' || !/\bpaperclip tools only\b/i.test(task.prompt)
    || !/\btask document\b/i.test(task.prompt)) return false
  const allowed = new Set(('block finish write_document write_task_document list_task_documents read_task_document read_document list_documents list_document_revisions read_tool_result get_identity get_agent list_agents get_task get_task_context get_task_history find_resources search_tasks read_current_wake_comments comment_on_task request_human_input answer_consultation resolve_review report_progress create_task create_coordinated_tasks set_dependencies set_task_monitor reassign_task register_deliverable inspect_work_frontier list_assigned_skills read_assigned_skill load_skill').split(' ').map(name=>'paperclip_'+name))
  if (!Array.isArray(payload.tools) || payload.tool_choice !== 'auto') return false
  const tools = payload.tools.filter(t=>allowed.has(t?.function?.name))
  const names = new Set(tools.map(t=>t.function.name))
  if (!['paperclip_finish','paperclip_block','paperclip_write_document','paperclip_read_task_document'].every(name=>names.has(name))) return false
  for (const tool of tools) {
    if (!['paperclip_write_document','paperclip_write_task_document'].includes(tool.function.name)) continue
    const revision = tool.function.parameters?.properties?.baseRevisionId
    if (revision && typeof revision === 'object' && !Array.isArray(revision)) {
      revision.description = 'For a new document use JSON null without quotes. For an edit pass the latest revision UUID returned by the document read.'
      revision.pattern ??= '^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$'
    }
  }
  payload.tools = tools
  for (const m of payload.messages) {
    if (m?.role === 'assistant' && typeof m.reasoning_content === 'string') delete m.reasoning_content
  }
  return true
}

/** Retain reusable gateway and direct provider API keys in the runner; the harness receives only a session-scoped capability. */
export async function startOpenCodeProviderProxy(
  route: OpenCodeProviderRoute,
  model: string,
  environment: NodeJS.ProcessEnv,
  onServed?: (served: UpstreamServed | null) => void,
  secretValues: readonly string[] = [],
  completion?: {
    current: () => { revision: string; criteria: readonly { id: string }[] } | undefined;
    reportAccepted?: () => boolean;
    offerSelection?: (payload: Record<string, unknown>) => boolean;
    questionAttempt?: () => { retry: boolean; cutoff: () => void } | undefined;
    onCutoff?: (reason: StreamCutoff) => void;
  },
): Promise<OpenCodeProviderProxy> {
  const profile = modelProfile(route, model, environment);
  const policy = await routingConfig(environment);
  const routeChat = createRouter(async () => policy);
  const normalizedBaseUrl = route.baseUrl.replace(/\/+$/, "");
  const baseOriginUrl = new URL(normalizedBaseUrl);
  const reasoning = route.configurableReasoning && route.protocol === "openai_compatible_gateway"
    ? localReasoning(environment, normalizedBaseUrl, model, profile?.reasoning) : null;
  const token = randomBytes(32).toString("base64url");
  // Byte and request counts only, so a killed OpenCode can be compared with its model traffic.
  const traffic = createOpenCodeProviderTrafficMeter();
  // Agent-local settings keep one runtime's transport configuration out of other sessions.
  const proxyEnv = {
    HTTP_PROXY: environment.http_proxy ?? environment.HTTP_PROXY ?? environment.all_proxy ?? environment.ALL_PROXY,
    HTTPS_PROXY:
      environment.https_proxy ??
      environment.HTTPS_PROXY ??
      environment.http_proxy ??
      environment.HTTP_PROXY ??
      environment.all_proxy ??
      environment.ALL_PROXY,
    NO_PROXY: environment.no_proxy ?? environment.NO_PROXY,
  };
  const ca = [...getCACertificates("default")];
  if (environment.SSL_CERT_FILE) ca.push(await readFile(environment.SSL_CERT_FILE, "utf8"));
  if (environment.SSL_CERT_DIR) {
    for (const entry of await readdir(environment.SSL_CERT_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        const certificate = await readFile(join(environment.SSL_CERT_DIR, entry.name), "utf8");
        if (certificate.includes("-----BEGIN CERTIFICATE-----")) ca.push(certificate);
      }
    }
  }
  const agent =
    baseOriginUrl.protocol === "https:" ? new HttpsAgent({ proxyEnv, ca }) : new HttpAgent({ proxyEnv });
  const controllers = new Set<AbortController>();
  const server = createHttpServer((request, response) => {
    const controller = new AbortController();
    controllers.add(controller);
    response.once("close", () => controller.abort());
    void (async () => {
      const authMode = verifyProxyAuth(route.protocol, request.headers, token);
      if (!authMode) {
        response.writeHead(401).end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      const matched = matchProviderProxyRequest(route.protocol, request.url, model);
      if (!matched) {
        response.writeHead(404).end();
        return;
      }
      const upstreamUrl = new URL(`${normalizedBaseUrl}${matched.upstreamSuffix}`);
      if (upstreamUrl.origin !== baseOriginUrl.origin) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      let body = Buffer.concat(chunks);
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        response.writeHead(400).end();
        return;
      }
      if (matched.requirePayloadModel && payload.model !== model) {
        response.writeHead(400).end();
        return;
      }
      if (
        matched.rejectGatewayOverrides &&
        ["models", "route", "plugins", "transforms"].some((field) => Object.hasOwn(payload, field))
      ) {
        response.writeHead(400).end();
        return;
      }
      if (reasoning?.apply(payload)) body = Buffer.from(JSON.stringify(payload), "utf8");
      if (environment.PAPERCLIP_LIMIT_EXPLORATION === "1" && matched.upstreamSuffix === "/chat/completions"
        && narrowUnproductiveLookups(payload)) body = Buffer.from(JSON.stringify(payload), "utf8");
      if (route.configurableReasoning && payload.model === model && (profile || policy.mode !== "disabled")) {
        if (profile?.alias) payload.model = profile.alias;
        if (profile?.limit) {
          const key = payload.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
          payload[key] = Math.min(Number(payload[key]) || profile.limit.output, profile.limit.output);
        }
        const greeting = narrowLocalGreeting(profile?.compactGreetings === true, payload);
        if (!greeting && profile?.compactHistory) {
          compactRecoveryHistory(payload.messages);
          compactGreetingHistory(payload.messages);
          compactLookupHistory(payload.messages);
        }
        const messages = payload.messages;
        const reduce = await routeChat(messages, secretValues, greeting);
        const tools = reduce && payload.tool_choice === "auto" ? lookupCatalog(payload.tools, messages) : null;
        if (tools) {
          payload.tools = tools;
          compactLookupHistory(payload.messages);
          if (shortenLookupInstructions(payload.messages)) selectLookupHistory(payload.messages);
          if (Array.isArray(payload.messages)) payload.messages = stableLocations(payload.messages);
        }
        if (profile?.compactDocumentTasks) compactTaskRequest(payload);
        if (profile || tools) body = Buffer.from(JSON.stringify(payload), "utf8");
      }
      // An accepted report still needs a closing reply. Keep the real tool
      // receipt in history but omit every tool (including harness built-ins)
      // from subsequent generation. Never infer acceptance from model text.
      if (completion?.reportAccepted?.()) {
        delete payload.tools;
        delete payload.tool_choice;
        delete payload.parallel_tool_calls;
        delete payload.toolConfig;
        body = Buffer.from(JSON.stringify(payload), "utf8");
      }
      // A retained process may now serve a different assignment. Only annotate
      // the already advertised tool, without changing its schema or authority.
      const finish = profile && Array.isArray(payload.tools)
        ? payload.tools.find(tool => tool?.function?.name === "paperclip_finish")?.function : undefined;
      const selection = matched.upstreamSuffix === "/chat/completions" && completion?.offerSelection?.(payload);
      if (selection) body = Buffer.from(JSON.stringify(payload), "utf8");
      const contract = finish && !selection ? completion?.current() : undefined;
      if (contract && typeof finish.description === "string") {
        const ids = contract.criteria.map(criterion => criterion.id);
        finish.description += " Use contractRevision " + JSON.stringify(contract.revision)
          + " and exactly these criterionIds once each: " + JSON.stringify(ids)
          + ". Do not invent IDs for subtasks. Omit artifactRef when absent. Return only JSON arguments.";
        body = Buffer.from(JSON.stringify(payload), "utf8");
      }
      // Narrow only the next model request after a question stream loops.
      // Never change the bridge validator, add a tool or force a tool call.
      const question = profile && matched.upstreamSuffix === "/chat/completions" && payload.stream === true &&
        Array.isArray(payload.tools) && payload.tools.find(tool => tool?.function?.name === "paperclip_request_human_input")?.function;
      const schema = question?.parameters;
      const attempt = schema?.properties?.questionOptions?.type === "array" && Array.isArray(schema.required) &&
        schema.properties.interactionKind?.enum?.includes("questions") && (!payload.tool_choice || payload.tool_choice === "auto")
        ? completion?.questionAttempt?.() : undefined;
      if (attempt?.retry) {
        delete schema.properties.payload;
        schema.properties.interactionKind = { type: "string", enum: ["questions"] };
        schema.required = [...new Set([...schema.required, "questionOptions"])];
        question.description = "Previous question JSON failed. Only for one required question. Use prompt and questionOptions with unique labels or [] for text. Omit payload. Set continuationPolicy to wake_assignee when work must resume after the answer. Never use for approvals.";
        body = Buffer.from(JSON.stringify(payload), "utf8");
      }
      if (environment.PAPERCLIP_LIMIT_EXPLORATION === "1" && matched.upstreamSuffix === "/chat/completions"
        && !selection && guideAssignedTools(payload)) body = Buffer.from(JSON.stringify(payload), "utf8");
      // Keep OpenCode's unreadable-media notice attributed to the tool result.
      if (matched.rewriteUnsupportedToolMedia && attributeUnsupportedToolMedia(payload)) {
        body = Buffer.from(JSON.stringify(payload), "utf8");
      }
      // Defense in depth: no configured secret value leaves for the model.
      if (secretValues.length > 0) {
        const redacted = redactOpenCodeModelRequest(body, secretValues, payload);
        if (redacted) body = redacted;
      }
      let served: UpstreamServed | null = null;
      const metered = traffic.startRequest(body.length);
      // A response OpenCode stops reading (for example, because it was killed) stays visible as interrupted.
      let responseCompleted = false;
      try {
        const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
          const outgoing = (upstreamUrl.protocol === "https:" ? requestHttps : requestHttp)(
            upstreamUrl,
            {
              method: "POST",
              agent,
              headers: buildUpstreamHeaders({
                route,
                authMode,
                matched,
                incomingHeaders: request.headers,
                contentLength: body.length,
              }),
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]),
            },
            resolve,
          );
          outgoing.once("error", reject);
          outgoing.end(body);
        });
        // Never forward authentication to a redirect destination.
        const status = upstream.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          upstream.destroy();
          throw new Error("Provider redirects are not supported");
        }
        const headers: Record<string, string> = {};
        for (const name of ["content-type", "content-encoding", "cache-control", "retry-after"]) {
          const value = upstream.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        response.writeHead(status, headers);
        const counter = metered.counter();
        let cutoff = false;
        const guardArguments = finish || (profile && Array.isArray(payload.tools)
          && payload.tools.some(tool => tool?.function?.name === "paperclip_request_human_input"));
        const source = guardArguments && matched.upstreamSuffix === "/chat/completions" && payload.stream === true
          && status === 200 && !headers["content-encoding"] && /^text\/event-stream\b/i.test(headers["content-type"] ?? "")
          ? guardFinishStream(upstream, reason => {
              cutoff = true;
              if (reason === "question_argument_loop") attempt?.cutoff();
              try { completion?.onCutoff?.(reason); } catch { /* Telemetry is optional. */ }
            }) : upstream;
        if (onServed && status >= 200 && status < 300) {
          await pipeline(
            source,
            counter,
            createUpstreamServedTap({
              contentType: headers["content-type"],
              contentEncoding: headers["content-encoding"],
              onServed: (value) => {
                served = value;
              },
            }),
            response,
          );
        } else {
          await pipeline(source, counter, response);
        }
        responseCompleted = !cutoff;
      } finally {
        metered.end(responseCompleted);
        try {
          onServed?.(served);
        } catch {
          /* Recording never affects the response. */
        }
      }
    })()
      .catch(() => {
        if (!response.headersSent) response.writeHead(502).end("Provider request failed");
        else response.destroy();
      })
      .finally(() => controllers.delete(controller));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    agent.destroy();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    agent.destroy();
    throw new Error("Could not bind OpenCode provider proxy");
  }
  return {
    baseURL: `http://127.0.0.1:${address.port}${route.localBasePath}`,
    token,
    traffic,
    reasoning,
    close: async () => {
      for (const controller of controllers) controller.abort();
      agent.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

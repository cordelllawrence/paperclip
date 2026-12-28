import { registerDecisionOperator } from "./decision-operator.js";
import { Command, Option } from "commander";
import {
  createAiConnectionSchema, localDecisionModesSchema, updateDecisionModelSchema,
  type DecisionConnectionChoice, type DecisionModelSettings, type LocalDecisionSettings,
} from "@paperclipai/shared";
import { addCommonClientOptions, apiPath, handleCommandError, printOutput, resolveCommandContext,
  type BaseClientOptions } from "./common.js";

interface Settings {
  canManage: boolean;
  settings: DecisionModelSettings | null;
  choices: DecisionConnectionChoice[];
  local?: LocalDecisionSettings;
}

export function registerDecisionModelCommands(program: Command) {
  const group = program.command("decision-model").description("Manage company decisions and local routing");
  registerDecisionOperator(group);
  const company = (name: string, description: string) =>
    addCommonClientOptions(group.command(name).description(description), { includeCompany: true });
  function context(opts: BaseClientOptions) {
    const ctx = resolveCommandContext(opts, { requireCompany: true });
    const root = apiPath`/api/companies/${ctx.companyId}`;
    return { api: ctx.api, root, path: root + "/decision-model", show: (v: unknown) => printOutput(v, { json: ctx.json }) };
  }
  company("show", "Show saved settings and eligible shared connection and grant IDs")
    .action(async (opts: BaseClientOptions) => {
      try {
        const { api, path, show } = context(opts);
        const result = await api.get<Settings>(path);
        if (!result) throw new Error("Decision settings unavailable");
        const { canManage, settings, choices, local } = result;
        show({ canManage, settings, local, choices: choices.map(({ id, grantId, name, decisionModel, status }) =>
          ({ connectionId: id, grantId, name, decisionModel, status })) });
      } catch (err) { handleCommandError(err); }
    });

  company("add-local", "Create a shared keyless local connection without installing it on agents or selecting it")
    .requiredOption("--name <name>", "Connection name")
    .requiredOption("--base-url <url>", "Operator-approved private or loopback base URL ending in /v1")
    .requiredOption("--model <id>", "Exact operator-approved Ollama model tag")
    .action(async (opts: BaseClientOptions & { name: string; baseUrl: string; model: string }) => {
      try {
        const { api, root, show } = context(opts);
        if (!/\/v1\/?$/.test(opts.baseUrl)) throw new Error("Expected a /v1 base URL");
        const payload = createAiConnectionSchema.parse({
          provider: "openai", method: "api_key", name: opts.name, ownership: "shared",
          agentIds: [], allAgents: false,
          routing: { kind: "local", protocol: "chat", auth: "none", baseUrl: opts.baseUrl, models: [{ id: opts.model }] },
        });
        show(await api.post(root + "/ai-connections", payload));
      } catch (err) { handleCommandError(err); }
    });

  company("select", "Enable the specified connection. Background use requires --background")
    .requiredOption("--connection-id <id>", "Shared connection ID")
    .requiredOption("--grant-id <id>", "Authorized grant ID")
    .option("--background", "Allow company-sponsored background decisions")
    .action(async (opts: BaseClientOptions & { connectionId: string; grantId: string; background?: boolean }) => {
      try {
        const { api, path, show } = context(opts);
        show(await api.put(path, updateDecisionModelSchema.parse({ enabled: true, connectionId: opts.connectionId,
          grantId: opts.grantId, allowBackground: !!opts.background })));
      } catch (err) { handleCommandError(err); }
    });

  company("disable", "Disable shared decisions and clear the selection, retaining independent routing modes")
    .action(async (opts: BaseClientOptions) => {
      try {
        const { api, path, show } = context(opts);
        show(await api.put(path, { enabled: false, connectionId: null, grantId: null, allowBackground: false }));
      } catch (err) { handleCommandError(err); }
    });

  company("routing", "Set both independent local modes. Shadow and enforced send eligible context to the operator endpoint")
    .requiredOption("--chat <mode>", "disabled, shadow or enforced")
    .requiredOption("--advice <mode>", "disabled, shadow or enforced")
    .action(async (opts: BaseClientOptions & { chat: string; advice: string }) => {
      try {
        const { api, path, show } = context(opts);
        show(await api.put(path + "/local", localDecisionModesSchema.parse({
          localChatMode: opts.chat, localAdviceMode: opts.advice,
        })));
      } catch (err) { handleCommandError(err); }
    });

  company("test", "Run the fixed sample. The selected provider may charge for usage")
    .option("--local", "Probe only the operator endpoint without using the selected connection")
    .action(async (opts: BaseClientOptions & { local?: boolean }) => {
      try {
        const { api, path, show } = context(opts);
        const result = await api.post<{ status?: string; ok?: boolean }>(path + (opts.local ? "/local/test" : "/test"), {});
        show(result);
        if (opts.local ? result?.ok !== true : result?.status !== "succeeded") process.exitCode = 1;
      } catch (err) { handleCommandError(err); }
    });

  company("history", "List recent company decision invocations and usage")
    .action(async (opts: BaseClientOptions) => {
      try {
        const { api, path, show } = context(opts);
        show(await api.get(path + "/history?limit=100"));
      } catch (err) { handleCommandError(err); }
    });

  addCommonClientOptions(group.command("instance-priority")
    .description("Inspect or change experimental inbox prioritization for the entire instance")
    .addOption(new Option("--set <state>", "Affects all companies on the instance").choices(["on", "off"])))
    .action(async (opts: BaseClientOptions & { set?: string }) => {
      try {
        const { api, json } = resolveCommandContext(opts);
        const path = "/api/instance/settings/experimental";
        const result = opts.set === undefined
          ? await api.get<{ enableDecisionPrioritization: boolean }>(path)
          : await api.patch<{ enableDecisionPrioritization: boolean }>(path, { enableDecisionPrioritization: opts.set === "on" });
        if (typeof result?.enableDecisionPrioritization !== "boolean") throw new Error("Prioritization setting unavailable");
        printOutput({ enableDecisionPrioritization: result.enableDecisionPrioritization }, { json });
      } catch (err) { handleCommandError(err); }
    });
}

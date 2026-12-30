import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { LocalDecisionModes, LocalDecisionSettings } from "@paperclipai/shared";
import { decisionModelsApi, type DecisionSettingsResponse } from "@/api/decision-models";
import { Button } from "@/components/ui/button";

function sameModes(a: LocalDecisionModes, b: LocalDecisionModes) {
  return a.localChatMode === b.localChatMode && a.localAdviceMode === b.localAdviceMode;
}

export function LocalDecisionPanel({ companyId, settings }: { companyId: string; settings: LocalDecisionSettings }) {
  const client = useQueryClient();
  const [edit, setEdit] = useState<{ base: LocalDecisionModes; modes: LocalDecisionModes } | null>(null);
  const draft = edit && sameModes(edit.base, settings) ? edit.modes : { localChatMode: settings.localChatMode, localAdviceMode: settings.localAdviceMode };
  const save = useMutation({
    mutationFn: (modes: LocalDecisionModes) => decisionModelsApi.updateLocal(companyId, modes),
    onSuccess: local => {
      client.setQueryData<DecisionSettingsResponse>(["decision-model", companyId], current => current && { ...current, local });
      setEdit(null);
    },
  });
  const test = useMutation({ mutationFn: () => decisionModelsApi.testLocal(companyId) });
  const pending = save.isPending || test.isPending;
  const dirty = !sameModes(draft, settings);
  function selector(key: keyof LocalDecisionModes, label: string, ready: boolean) {
    return <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
      {label}
      <select className="rounded-md border bg-background px-2 py-1.5" value={draft[key]}
        disabled={pending || (!ready && draft[key] === "disabled" && settings[key] === "disabled")}
        onChange={event => {
          save.reset();
          const next = { ...draft, [key]: event.target.value };
          setEdit(sameModes(next, settings) ? null : { base: settings, modes: next });
        }}>
        <option value="disabled">Off</option>
        <option value="shadow" disabled={!ready}>Shadow</option>
        <option value="enforced" disabled={!ready}>Apply</option>
      </select>
    </label>;
  }
  return <section aria-labelledby="local-decisions-heading" className="max-w-2xl space-y-3 border-t pt-6">
    <h3 id="local-decisions-heading" className="font-semibold">Local decisions</h3>
    <p className="text-sm text-muted-foreground">{settings.localModel
      ? `Ollama · ${settings.localModel}` : "Ask the server operator to configure an Ollama decision endpoint and model."}</p>
    <p className="text-sm text-muted-foreground">These routing controls use the operator’s Ollama endpoint independently of the selected decision connection. Shadow sends eligible messages or task context for classification only. Apply also uses the result to narrow lookup tools or suggest an escalation. Changes apply to new sessions.</p>
    {selector("localChatMode", "OpenCode chat routing", settings.chatConfigured)}
    {selector("localAdviceMode", "Organizational advice", settings.adviceConfigured)}
    {!settings.adviceConfigured && settings.chatConfigured &&
      <p className="text-xs text-muted-foreground">Organizational advice requires a role profile for this company.</p>}
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" disabled={!settings.chatConfigured || pending}
        onClick={() => test.mutate()}>Test local model</Button>
      {dirty && <Button size="sm" disabled={pending} onClick={() => save.mutate(draft)}>Save local settings</Button>}
    </div>
    {save.isError && <p role="alert">Could not save local settings.</p>}
    {save.isSuccess && !dirty && sameModes(save.data, settings) && <p role="status">Local settings saved.</p>}
    {test.isPending && <p role="status">Testing with sample data…</p>}
    {test.data?.ok && <p role="status">The local model answered all three sample questions.</p>}
    {(test.isError || test.data?.ok === false) && <p role="alert">The local model did not return a valid response. Check the server configuration.</p>}
  </section>;
}

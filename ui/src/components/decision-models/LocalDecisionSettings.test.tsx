// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { LocalDecisionPanel } from "./LocalDecisionSettings";
import { decisionModelsApi } from "@/api/decision-models";

vi.mock("@/lib/router", () => ({ Link: "a" }));

it("saves only the selected company modes without changing the paid provider", async () => {
  const client = new QueryClient();
  const container = document.createElement("div");
  const root = createRoot(container);
  const settings = { localChatMode: "disabled", localAdviceMode: "disabled", chatConfigured: true,
    adviceConfigured: false, localModel: "test" } as const;
  const update = vi.spyOn(decisionModelsApi, "updateLocal").mockResolvedValue({ ...settings, localChatMode: "shadow" });
  const paid = vi.spyOn(decisionModelsApi, "update").mockRejectedValue(Error("Unexpected cloud request"));
  const test = vi.spyOn(decisionModelsApi, "testLocal").mockResolvedValue({ ok: true });
  try {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <LocalDecisionPanel companyId="example" settings={settings} />
    </QueryClientProvider>));
    const [chat, advice] = container.querySelectorAll("select");
    expect(advice?.disabled).toBe(true);
    expect(chat?.value).toBe("disabled");
    await act(async () => {
      chat!.value = "shadow";
      chat!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const button = (text: string) => [...container.querySelectorAll("button")].find(el => el.textContent === text)!;
    await act(async () => { button("Save local settings").click(); });
    expect(update).toHaveBeenCalledWith("example", { localChatMode: "shadow", localAdviceMode: "disabled" });
    await act(async () => { button("Test local model").click(); });
    expect(test).toHaveBeenCalledWith("example");
    expect(paid).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.restoreAllMocks();
  }
});

it("keeps confirmation across a parent cache refresh and clears it on company change", async () => {
  const { DecisionModelSettingsSection } = await import("./DecisionModelSettings");
  const client = new QueryClient();
  const container = document.createElement("div");
  const root = createRoot(container);
  const local = { localChatMode: "disabled", localAdviceMode: "disabled", chatConfigured: true,
    adviceConfigured: false, localModel: "fixture" } as const;
  for (const companyId of ["first", "second"]) {
    client.setQueryData(["decision-model", companyId], { local, choices: [], canManage: true,
      settings: { companyId, enabled: false, connectionId: null, grantId: null, allowBackground: false } });
  }
  const render = (companyId: string) => act(async () => root.render(<QueryClientProvider client={client}>
    <DecisionModelSettingsSection companyId={companyId} />
  </QueryClientProvider>));
  vi.spyOn(decisionModelsApi, "updateLocal").mockResolvedValue({ ...local, localChatMode: "shadow" });
  const chat = () => container.querySelector<HTMLSelectElement>("section[aria-labelledby=local-decisions-heading] select")!;
  try {
    await render("first");
    await act(async () => {
      chat().value = "shadow";
      chat().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      [...container.querySelectorAll("button")].find(el => el.textContent === "Save local settings")!.click();
    });
    await render("first");
    expect(chat().value).toBe("shadow");
    expect(container.textContent).toContain("Local settings saved.");
    await render("second");
    expect(chat().value).toBe("disabled");
    expect(container.textContent).not.toContain("Local settings saved.");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.restoreAllMocks();
  }
});

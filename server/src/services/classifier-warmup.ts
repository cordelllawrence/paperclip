import type { Logger } from "pino";
import { localDecisionProvider } from "./local-decision-settings.js";
import { runSystemOne } from "../vendor/paperclip-runner/index.js";

export async function warmClassifierOrSkip(logger: Logger): Promise<void> {
  const provider = localDecisionProvider();
  if (!provider || process.env.PAPERCLIP_DECISION_WARMUP !== "1") return;
  const result = await runSystemOne(provider, {
    state: "Hello.", questions: { route: { type: "choice", instructions: "Select a category.",
      criteria: { CHAT: "Greeting", WORK: "Task" } } },
  });
  if (result) logger.info("Local decision model warmed");
  else logger.warn("Local decision model warmup unavailable");
}

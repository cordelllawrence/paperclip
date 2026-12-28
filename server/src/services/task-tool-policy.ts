/**
 * Compile a tool-execution policy from an issue description and enforce it
 * at tool-dispatch time. Prompt text alone is advisory; agents comply
 * often but not reliably.
 *
 * Call `compileTaskToolPolicy` at run claim time, cache on the run
 * context, and `assertToolAllowed` at each native-tool dispatch.
 */

export interface TaskToolPolicy {
  researchAllowed: boolean;
  externalActionAllowed: boolean;
  publicationAllowed: boolean;
}

export function compileTaskToolPolicy(issue: {
  description: string | null;
  parentDescription?: string | null;
}): TaskToolPolicy {
  const text = `${issue.description ?? ""}\n${issue.parentDescription ?? ""}`;
  return {
    researchAllowed: !/\bno (external|web) (research|actions)\b|\binternal draft only\b|\bno web research\b/i.test(text),
    externalActionAllowed: !/\bno external actions?\b|\binternal draft only\b/i.test(text),
    publicationAllowed: !/\bno post(?:ing)?\b|\bno publish(?:ing)?\b|\bno outreach\b/i.test(text),
  };
}

export type ToolCapability =
  | "external_fetch"
  | "external_action"
  | "publication";

export class ToolForbiddenByTaskPolicyError extends Error {
  readonly code = "tool_forbidden_by_task_policy";
  constructor(
    public readonly detail: { tool: string; capability: ToolCapability },
  ) {
    super(
      `Tool ${detail.tool} is blocked by this task's no-${detail.capability} policy. `
        + `Update the task description if the constraint has changed.`,
    );
    this.name = "ToolForbiddenByTaskPolicyError";
  }
}

export function assertToolAllowed(
  policy: TaskToolPolicy,
  tool: { name: string; capabilities: ToolCapability[] },
): void {
  for (const capability of tool.capabilities) {
    const allowed =
      (capability === "external_fetch" && policy.researchAllowed)
      || (capability === "external_action" && policy.externalActionAllowed)
      || (capability === "publication" && policy.publicationAllowed);
    if (!allowed) {
      throw new ToolForbiddenByTaskPolicyError({ tool: tool.name, capability });
    }
  }
}

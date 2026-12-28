import { describe, expect, it } from "vitest";
import { consultDecisionModel, decisionContext, guidance } from "./organizational-decision.js";
const input = { role: "Writer", authority: "Draft only", manager: "Lead", project: "Test", task: "Hero",
  brief: "Internal draft", question:"Which headline should I draft?", options:["A","B"], parent:"Waitlist",
  decisions:["Keep the tone simple"], recommendation:"A" };
describe("organizational routing", () => {
  it("includes relevant context without arbitrary fields", () => {
    const extra = {...input, transcript:"private"};
    expect(JSON.parse(decisionContext(extra)!)).toEqual({...input,currentQuestion:input.question});
    const current = JSON.parse(decisionContext({...input,brief:"Internal draft\nDecision needed: Old question?\nPreserve limits"})!);
    expect(current.brief).toContain("Preserve limits");
    expect(current.brief).not.toContain("Old question");
    expect(current.question).toBe(input.question);
  });
  it("skips long and sensitive input before inference", async () => {
    let called = false;
    for (const brief of ["🔵".repeat(2000),"api_key=abc","Bearer xyz","password=private"]) {
      expect(await consultDecisionModel({...input,brief},async()=>{called=true;throw Error()})).toBeNull();
    }
    expect(called).toBe(false);
  });
  it("falls back on unavailable or invalid decisions", async () => {
    for (const verdict of ["APPROVED","__proto__",null]) {
      expect(await consultDecisionModel(input,async()=>Response.json({verdict}))).toBeNull();
    }
    expect(await consultDecisionModel(input,async()=>{throw Error()})).toBeNull();
  });
  it("never redirects protected requests or grants authority", () => {
    for (const question of ["Which headline should the board choose?", "Human decision on wording?", "Publish this headline?", "Spend $5 on this CTA?", "Approve the copy?"]) {
      for (const route of ["MANAGER","SELF_DECIDE","HUMAN"] as const)
        expect(guidance({...input,question},route,"enforced")).toBeNull();
    }
  });
  it("only narrows reversible draft questions in enforced mode", () => {
    expect(guidance(input,"SELF_DECIDE","shadow")).toBeNull();
    expect(guidance(input,"SELF_DECIDE","enforced")).toContain("judgment");
    expect(guidance({...input,question:"Change our strategy?"},"SELF_DECIDE","enforced")).toBeNull();
    expect(guidance(input,"MANAGER","enforced")).toContain("Lead");
    expect(guidance({...input,manager:undefined},"MANAGER","enforced")).toBeNull();
  });
});

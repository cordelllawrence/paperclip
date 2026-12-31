import { describe, expect, it } from "vitest";
import { deploymentReadiness } from "../services/deployment-readiness.js";

const baseUrl = "http://models.invalid/v1";
const worker = {
  id: "agent", status: "idle", lifecycleState: "ready", lifecycleError: null,
  adapterType: "paperclip_runner", runtimeConfig: {},
  adapterConfig: { provider: "opencode", model: "team/group/model", openCodeModelProfile: { baseUrl } },
};
const env = { PAPERCLIP_AGENT_JWT_SECRET: "private", PAPERCLIP_LOCAL_PROVIDERS: JSON.stringify({ team: { baseUrl } }) };
const native = { team: { models: { "group/model": {} }, options: { baseURL: baseUrl + "/" } } };
const check = (agent: Parameters<typeof deploymentReadiness>[0][number]) =>
  deploymentReadiness([agent], new Map(), native, env);

describe("read-only deployment checks", () => {
  it("matches nested models, trailing slashes and both signing options", () => {
    expect(check(worker).findings).toEqual([]);
    expect(deploymentReadiness([worker], new Map(), native, {
      ...env, PAPERCLIP_AGENT_JWT_SECRET: " ", BETTER_AUTH_SECRET: "fallback",
    }).findings).toEqual([]);
  });
  it("reports unsigned servers and ignores terminated agents", () => {
    expect(deploymentReadiness([{ ...worker, status: "terminated" }], new Map(), {}, {}).failed).toBe(2);
  });
  it("checks grant and connection together", () => {
    const managed = { ...worker, runtimeConfig: { aiConnection: { mode: "delegated", grantId: "g", connectionId: "c" } } };
    expect(check(managed).failed).toBe(1);
    expect(deploymentReadiness([managed], new Map([["g", "other"]]), {}, env).failed).toBe(1);
    expect(deploymentReadiness([managed], new Map([["g", "c"]]), {}, env).failed).toBe(0);
  });
  it("honors plain agent overrides, reports stale profiles and keeps configuration private", () => {
    const value = JSON.stringify({ team: { baseUrl: "http://private.invalid/v1" } });
    const report = check({ ...worker, lifecycleError: "private", adapterConfig: {
      ...worker.adapterConfig, env: { PAPERCLIP_LOCAL_PROVIDERS: { type: "plain", value } },
    } });
    expect(report.findings.map(f => f.code)).toEqual(["verification_failed", "profile_endpoint_mismatch", "native_endpoint_mismatch"]);
    expect(JSON.stringify(report)).not.toContain("private");
  });
  it("keeps unknown worker and secret-backed settings unverified", () => {
    expect(check({ ...worker, defaultEnvironmentId: "remote" }).warned).toBe(1);
    expect(check({ ...worker, adapterConfig: { ...worker.adapterConfig,
      env: { PAPERCLIP_LOCAL_PROVIDERS: { type: "secret_ref", secretId: "s" } },
    } }).warned).toBe(1);
    expect(deploymentReadiness([worker], new Map(), {}, env).warned).toBe(1);
    expect(deploymentReadiness([worker], new Map(), {}, { ...env, PAPERCLIP_LOCAL_PROVIDERS: "{" }).failed).toBe(1);
  });
});

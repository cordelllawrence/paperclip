import { expect, it, vi } from "vitest";
import { runSystemOne } from "./systemone.js";

const provider = { url: "http://inference.example/v1/systemone", model: "decision", timeoutMs: 3000 };
const request = { state: "Synthetic", questions: {
  valid: { type: "boolean" as const, instructions: "Valid?" },
  route: { type: "choice" as const, instructions: "Where?", criteria: { A: "First", B: "Second" } },
  level: { type: "score" as const, instructions: "How much?", criteria: ["Low", "Medium", "High"] },
} };
const answers = { valid: { type: "noul", noul: 0.7 }, route: { type: "choice", choice: "A" },
  level: { type: "score", score: 1.2 } };

it("translates binary questions while preserving choice and score semantics", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ answers }));
  expect(await runSystemOne(provider, request, send)).toEqual({ ...answers, valid: { type: "boolean", probability: 0.7 } });
  const [url, init] = send.mock.calls[0]!;
  expect(url).toBe(provider.url);
  expect(init?.redirect).toBe("error");
  expect(JSON.parse(String(init?.body))).toEqual({ ...request, model: provider.model,
    questions: { ...request.questions, valid: { type: "noul", instructions: "Valid?" } } });
});

it.each([{ valid: { type: "noul", noul: 2 } }, { route: { type: "choice", choice: "__proto__" } },
  { level: { type: "score", score: 3 } }, { level: null }])("rejects partial or invalid results", async invalid => {
  expect(await runSystemOne(provider, request, async () => Response.json({ answers: { ...answers, ...invalid } }))).toBeNull();
});

it("rejects malformed destinations and unsupported scale sizes before sending", async () => {
  const send = vi.fn<typeof fetch>();
  for (const url of ["bad", "file:///tmp/file", "http://user:secret@inference.example/", "https://example.org/?secret=x"])
    expect(await runSystemOne({ ...provider, url }, request, send)).toBeNull();
  expect(await runSystemOne(provider, { state: "Example", questions: {
    scale: { type: "score", instructions: "Size?", criteria: Array(11).fill("item") },
  } }, send)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

import { expect, it } from "vitest";
import { installFinalizationHook } from "../packages/cli/src/agent-driver.js";
import { selectSibling } from "../packages/cli/src/host-sibling-verify.js";
import { validateTrustedManifest, type TaskRecord } from "../packages/core/src/index.js";

it.each(["in-place", "replace"])("chains the %s Pi hook and modifies only the one request", async mode => {
  const calls: unknown[] = [];
  const model = { api: "openai-completions" } as const;
  const agent: Parameters<typeof installFinalizationHook>[0] = {
    async onPayload(payload, actualModel) {
      calls.push(actualModel);
      if (mode === "replace") return { ...payload as object, extra: true };
      Object.assign(payload as object, { extra: true });
    },
  };
  let armed = false;
  installFinalizationHook(agent, () => {
    const consume = armed;
    armed = false;
    return consume;
  });
  const base = { messages: [{ role: "system", content: "unchanged" }], tools: [{ name: "write" }] };
  for (const shot of [false, true, false]) {
    if (shot) armed = true;
    const request = { ...base };
    const result = await agent.onPayload!(request, model as never) ?? request;
    expect(result).toEqual({ ...base, extra: true, ...(shot && { tool_choice: "none" }) });
    expect((result as typeof base).messages).toBe(base.messages);
    expect((result as typeof base).tools).toBe(base.tools);
    expect(request).not.toHaveProperty("tool_choice");
  }
  expect(calls).toEqual([model, model, model]);
});

function select(required: string, optional: string, changed: string) {
  const target = { targetId: "main", clauseId: "R1", command: required, kind: "behavioral_test",
    expectedOutcome: "pass", source: "trusted_manifest" };
  const trustedManifest = validateTrustedManifest({ schemaVersion: 1, targets: [target],
    optionalTargets: [{ ...target, targetId: "other", command: optional }] });
  return selectSibling({ trustedManifest } as TaskRecord, [changed], []);
}

const django = "python tests/runtests.py";
const pytest = "python -m pytest";
it.each([
  [django + " --parallel 1", "servers.test_liveserverthread", "servers.test_basehttp", "basehttp.py"],
  [django, "model_formsets.tests.ModelFormsetTest", "model_fields.test_related", "related.py"],
  [pytest + " -q -p no:cacheprovider", "xarray/tests/test_dataarray.py xarray/tests/test_dataset.py -k where",
    "xarray/tests/test_computation.py", "computation.py"],
  [pytest, "xarray/tests/test_dataarray.py xarray/tests/test_dataset.py -k swap_dims",
    "xarray/tests/test_variable.py", "variable.py"],
])("selects relevant disjoint public checks for %s", (prefix, subject, sibling, file) => {
  const required = prefix + " " + subject, optional = prefix + " " + sibling;
  expect(select(required, optional, file).target?.command).toBe(optional);
  expect(select(required, required, file).skip).toBe("SKIPPED_NO_CANDIDATE");
  expect(select(required, optional, "unrelated.py").skip).toBe("SKIPPED_NO_CANDIDATE");
  const short = prefix.startsWith(django) ? django : pytest;
  if (prefix !== short) expect(select(required, short + " " + sibling, file).skip).toBe("SKIPPED_UNSUPPORTED_RUNNER");
});

it.each(["bash -c", "sh -c", "python -c", "python -m pytestx", "python tests/runtests.pyx"])(
  "rejects the unsupported prefix %s", prefix => {
    const optional = prefix + " test_related.py";
    expect(select(prefix + " test_main.py", optional, "related.py").skip).toBe("SKIPPED_UNSUPPORTED_RUNNER");
    expect(select(pytest + " test_main.py", optional, "related.py").skip).toBe("SKIPPED_UNSUPPORTED_RUNNER");
  });

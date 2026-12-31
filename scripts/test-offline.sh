#!/bin/sh
# Whole suites with local fixtures only. Fail if a listed file disappears.
set -eu
cd "$(dirname "$0")/.."
export AEH_ROOT=/nonexistent HARGENT_OFFLINE_ONLY=1
set -- \
  test/cli-call-id.test.ts \
  test/cli-core.test.ts \
  test/cli-exploration-governor.test.ts \
  test/cli-handover-evidence.test.ts \
  test/cli-interrupt-unit.test.ts \
  test/cli-ownership-guard.test.ts \
  test/core-exploration-budget.test.ts \
  test/dsh-plugin-bundle.test.ts \
  test/gateway.test.ts \
  test/pr5-checkpoint-primitive.test.ts \
  test/pr5a-deliver-steering.test.ts \
  test/pr5a-git-tracked-ignored.test.ts \
  test/regressions/fault-fixture-replay.test.ts \
  test/v02-decision-activation.test.ts \
  test/v03-cli-offline.test.ts \
  test/v03-dynamic-decision-replay.test.ts \
  test/v03-ingress-and-supplementary.test.ts \
  test/v031-finalize-and-runners.test.ts \
  test/v032-budget-preflight.test.ts \
  test/v035-docker-probe.test.ts \
  test/v3-cycle2-control-plane.test.ts
for suite do
  test -f "$suite" || { echo "Missing $suite" >&2; exit 1; }
done
exec node node_modules/vitest/vitest.mjs run --maxWorkers=3 --minWorkers=1 "$@"

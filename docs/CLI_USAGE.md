# Hargent CLI Usage Guide

Hargent CLI (`packages/cli`) is a standalone multi-turn coding agent runtime for real Git repositories. It separates framework-agnostic execution governance (`packages/core`) from Pi SDK turn execution, a host restricted inference gateway, and `--network=none` Docker sandboxes.

---

## 1. Prerequisites & Build

- **Node.js**: `>=22.19` (required by `@earendil-works/pi-coding-agent`; tested on Node 24)
- **Package Manager**: `pnpm`
- **Container Runtime**: Docker (or Colima on macOS) with a pre-pulled local image for `--network=none` execution

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
./dist/packages/cli/src/bin.js --help
```

### Configuration (Fail-Fast)

- **API Key**: Export `HARGENT_API_KEY` or `DEEPSEEK_API_KEY`. Hargent **never** auto-reads `.env` files.
- **Docker Image**: Pass `--image <local-docker-image>` or set `HARGENT_DOCKER_IMAGE`. Offline mode never auto-pulls.
- **Upstream URL**: Plain `http://` URLs are rejected unless `--allow-local-upstream` (or `HARGENT_ALLOW_LOCAL_UPSTREAM=1`) is passed **and** the host is loopback (`127.0.0.1` / `localhost` / `::1`) for offline testing.

---

## 2. Core Workflow Commands

### Start a governed task on an existing Git repository

```bash
export HARGENT_API_KEY="<your-key>"
export HARGENT_DOCKER_IMAGE="<local-image>"

./dist/packages/cli/src/bin.js start \
  --repo /path/to/repo \
  --task "Fix role-name validation while keeping existing API fields backward-compatible" \
  --manifest ./acceptance-manifest.json \
  --policy fixed \
  --verify "npm test"
```

- **Dirty repository guard**: Uncommitted changes cause fail-fast refusal (exit code `2`) unless you explicitly pass `--from-head` (isolate committed `HEAD`) or `--snapshot-dirty` (copy non-sensitive dirty changes into the isolated workspace; `.env*`, `*.pem`, `*.key`, and `.ssh/*` are stripped automatically).
- **Policy mode**: `--policy fixed` (deterministic baseline, default) or `--policy adaptive` (budget-aware test-time decision engine). Both enforce the exact same Layer 1 isolation, write authorization, WAL recovery, and release gate invariants.
- **Offline dependencies**: Pass `--copy-deps` to project or copy `node_modules` cleanly into the isolated workspace for offline `--network=none` test runs.

### Multi-turn constraints, review, and explicit verification

```bash
# Add follow-up requirements (automatically revokes stale grants & marks old passes stale)
./dist/packages/cli/src/bin.js continue <taskId> \
  --message "Reject comma-containing role names on both create and rename endpoints"

# Submit code-review feedback and re-verify in a disposable --network=none container
./dist/packages/cli/src/bin.js review <taskId> \
  --feedback "Add boundary tests for empty and multi-role assignments" \
  --verify "npm test"

# Run standalone verification against a disposable CoW snapshot of the controlled workspace
./dist/packages/cli/src/bin.js verify <taskId> --cmd "npm test" --timeout-sec 180
```

### Inspection, recovery, checkpoints, and patch export

```bash
# Inspect executionState, verificationState, reviewReadiness, and active requirements
./dist/packages/cli/src/bin.js list
./dist/packages/cli/src/bin.js status <taskId> [--json]
./dist/packages/cli/src/bin.js diff <taskId> [--stat]

# Pause or resume across OS processes (restores WAL + Pi session checkpoint)
./dist/packages/cli/src/bin.js pause <taskId>
./dist/packages/cli/src/bin.js resume <taskId> [--message "Continue verification"]

# Record explicit human sign-off for a free-text / human-only clause on the current tree
./dist/packages/cli/src/bin.js signoff <taskId> --clause <clauseId> [--by <reviewer>]

# Resolve an interrupted ACTION_INTENT after a crash (zero automatic double-write)
./dist/packages/cli/src/bin.js recover <taskId> --accept-current
./dist/packages/cli/src/bin.js recover <taskId> --rollback-pre-intent

# Export / restore a deterministic runtime checkpoint (directories; restore requires --state-dir)
./dist/packages/cli/src/bin.js checkpoint export <taskId> --out ./ckpt-dir [--state-dir <dir>]
./dist/packages/cli/src/bin.js checkpoint restore --from ./ckpt-dir --state-dir ./restored-state [--task-id <newId>] [--policy fixed|adaptive]

# Export a reviewable patch (refuses with exit code 2 unless ready_for_review)
./dist/packages/cli/src/bin.js export-patch <taskId> --out ./changes.patch
# Override explicitly marks deliveryStatus: "DRAFT_UNVERIFIED"
./dist/packages/cli/src/bin.js export-patch <taskId> --out ./draft.patch --allow-unready

# Export a sanitized non-executable regression fault fixture or audit log
./dist/packages/cli/src/bin.js export-fault-fixture --task <taskId> [--out ./fault.json]
./dist/packages/cli/src/bin.js export-log <taskId> --out ./audit.json
```

Apply an approved patch cleanly to your source repo:

```bash
git apply --check ./changes.patch && git apply ./changes.patch
```

### Interactive terminal REPL

```bash
./dist/packages/cli/src/bin.js chat --repo /path/to/repo --image <local-image>
# Inline commands: /status, /diff, /verify <cmd>, /review <text>, /pause, /abort, /export <path>, /help, /quit
```

---

## 3. Exit Codes

| Exit Code | Meaning |
|---|---|
| `0` | Completed cleanly (and `--verify` passed if requested) |
| `1` | Runtime/config/upstream error, protocol violation, or verification failure/timeout/zero-tests |
| `2` | Guardrail refusal (dirty repo, workspace divergence, not ready for review, pending recovery, aborted/busy lock) |
| `3` | Resumable budget/limit pause or honest escalation (`paused_max_turns`, `paused_request_limit`, `paused_timeout`, `paused_escalation`) |
| `4` | Task terminated concurrently by `abort` |
| `130` | Interrupted by `SIGINT` (`Ctrl+C`) — paused cleanly and disposable resources cleaned up |
| `143` | Interrupted by `SIGTERM` — container and disposable snapshot cleaned up |

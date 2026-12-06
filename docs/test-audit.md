# Test audit

Kept by this repo's owning session, per `~/Code/CLAUDE.md`, "Test self-audits". Newest first.

## 2026-12-05: provider-github, provider-vercel and provider-payload-cli

Promises checked: design.md "Providers" (reads return a Reading, failures are `unknown` with a reason, writes are plan-first, providers never store secrets, contract tests on recorded fixtures) and the read names core asks for.

- Covered, in each package's own test file:
  - The kit contract runs against recorded made-up fixtures, including the failing mode and the no-secret-in-output check.
  - Parsing into the shapes core reads: version and commit, last deploy, health, CI, waiting commits, migration status.
  - State mapping: ready, building, error, no deployment, no CI run, pending migrations.
  - Failures: refused, forbidden, missing, limited, server error, unreadable answer, wrong shape, missing secret (no call made), network error with the token scrubbed, runner that throws, non-zero exit, timeout.
  - Writes: plans make no call, a dry run makes no call, the real call happens only with `dryRun: false`, and the sent request is the one planned.
  - Payload CLI: no runner means no provider; script names, migration names and script files are checked; an edited plan is refused at apply time and runs nothing; only the exit code is reported, never output.
- Gaps left:
  - Nothing has run against a live account or a real Payload project. Real response and table formats are assumed.
  - The health `ms` check only says the time is not negative.
  - GitHub does not page through long lists (100 branches, 50 pull requests).
  - Payload CLI has no real runner, so timeouts and process cleanup are not tested here.
- Gaps skipped (and why): header spelling beyond the token, and the exact wording of every reason, where a looser check covers the behaviour.

## 2026-12-05: workspace skeleton and provider-kit

Promises checked: the "Providers" section of design.md (defineProvider, Reading, plan-first writes, secrets as references, contract tests on recorded fixtures).

- Covered, in `packages/provider-kit/test/kit.test.ts`:
  - `defineProvider` refuses a bad name, kind, schema, empty `can` and a capability that is neither a read function nor a plan and apply pair, and accepts all seven kinds.
  - Settings are validated at load, and the refusal names the provider.
  - A failed read comes back as `unknown` with a reason and no value. A provider that throws or gives an invalid answer is turned into `unknown`, with secret values scrubbed from the reason.
  - Writes: planning changes nothing, apply is a dry run by default, a real run needs `dryRun: false`, and a failed write is a reading, not a throw.
  - Secret references: only `env:` and `keychain:` are accepted, a raw value is refused without being repeated, nothing is cached between calls, and redaction replaces every occurrence.
- Covered, in `packages/provider-kit/test/contract.test.ts`: the fake provider passes every contract check, and ten bad providers each fail the check meant to catch them (zero on failure, no reason, a read that throws, invalid settings accepted, a secret repeated in a settings message, a write that acts while planning, an invalid plan, a secret in a reason, a secret in a console line, a secret too short to check).
- Gaps left:
  - No real provider has run the contract yet. Each provider package adds its own call to `runProviderContract` when it lands.
  - The `keychain:` source takes a lookup function. No operating system keychain is wired in, so none is tested.
  - The contract captures `console` output only. A provider that writes straight to `process.stdout` or a file is not caught.
  - The spec asks for a versioned provider interface so older providers keep working. The contract has no version check yet and waits for the first version bump.
- Gaps skipped (and why): the type-only exports and the error class constructors, which the message tests already cover.
- CI has not run on this branch yet. The workflow is untested until the first pull request run.

## 2026-12-05: first audit (starter kit)

- Promises: none yet.
- Covered: none yet.
- Gaps added: none.
- Gaps skipped (and why): none.

# Test audit

Kept by this repo's owning session, per `~/Code/CLAUDE.md`, "Test self-audits". Newest first.

## 2026-12-07: second review of the providers

- Promises added:
  - A refresh never starts Payload unless the site sets `readMigrations: true`, and the status command never gets a forced `NODE_ENV`.
  - A health request goes to no loopback, link-local or private address, whether written as an address or reached through a host name.
  - A refusal before anything starts reads `failed` in the Payload CLI provider, as in the kit and Vercel.
  - A listed run file that links to an unlisted file does not run. With yarn and bun, a name with no package script does not run.
  - A branch name has no part that is empty, starts with a dot, or ends with a dot or `.lock`.
- Covered: `reader.test.ts` (off by default, off when false, on when true, config refusals), `payload-cli.test.ts` (45: the environment of the status command, refusals as `failed`, the link case, every yarn and bun form, a program, a file and a non-text script standing in for a missing script, a missing or unreadable `package.json`), `vercel.test.ts` (47: private ranges and their public neighbors, eleven lookup answers, a failed and an empty lookup, no lookup for a literal address, a deployment with no target under preview and production), `github.test.ts` (40: branch parts).
- Gaps left:
  - Whether `migrate:status` leaves a real Postgres or MongoDB database unchanged is unproven, which is the reason the read is opt-in.
  - The system's own name lookup is not exercised: tests pass a made-up one so none asks a real name server.
  - A name that resolves to a public address for the check and a local one for the request is not caught, because the request looks the name up again. Closing it needs a `fetch` that connects to the checked address, which the injected `fetch` does not offer.
  - yarn and bun were not run, so their fallback to a program or file is taken from their documentation. For pnpm and npm the script is not looked for in `package.json`, since by their documentation both stop with an error when it is missing.
  - No real command runner, live GitHub or live Vercel, as before.

## 2026-12-07: GitHub, Vercel and Payload CLI providers

- Promises added:
  - Only what the approved plan says runs: an edited plan, an unlisted file, a file that links out of the project or into `node_modules`, and a changed or unfinished deployment are all refused.
  - A token goes only to the configured GitHub host, and a health request follows no redirect.
  - A write that may have partly happened reads `unknown`. CI is judged on the branch's latest commit.
- Covered: `payload-cli.test.ts`, `vercel.test.ts`, `github.test.ts` and `reader.test.ts` (branch passed to the host, migrations in the snapshot).
- Gaps left: no real command runner, so the no-shell, environment and process tree rules are written down and untested. Nothing ran against live GitHub or Vercel. yarn and bun were not run. A health host name that resolves to a local address is not caught. The UI does not show migrations.

## 2026-12-07: review fixes for the provider kit and core

- Promises added:
  - No secret value leaves a provider in a reading, a plan or an apply result, whether or not something threw.
  - `apply` refuses a malformed plan and a plan made for another action, dry run or not.
  - A status with no version or commit is `unknown`. A reading stamped more than a minute ahead shows as `check`.
- Covered: `kit.test.ts` (leaky reading, plan and result, refusals that run nothing), `reader.test.ts` (a leaky ok and check reading through to the snapshot, a provider that throws from `capabilities` or `isWrite`), `snapshot.test.ts` (missing version or commit, future stamp), `config.test.ts` (a TypeScript config file, loaded by Node itself, and the two error messages that are kept).
- Gaps left: a secret that a provider encodes (base64, URL encoding) before returning it is not recognised.

## 2026-12-05: Overview screen (packages/ui)

Promises checked: design.md "State and screens" (the UI only renders snapshots, Check chip after `staleAfter`) and spec.md "Look and branding" and the 0.2 screens, chips and accessibility lines.

- Covered, in `packages/ui/test`:
  - `overview.test.tsx`: environment columns in order with version and short commit; CI, deploy time with a full-time title, and health lines; waiting wording at one, many and zero, with the list button calling `onListWaiting`; Behind only when the snapshot carries it; release plan details (current open, others closed, projected cycles marked a guess); versions newest first with eight rows and Show older; read time and Refresh; unknown shows its reason and no value; Failed and Down; Check for stale readings, including one the snapshot did not mark; chips carry an icon and a fixed width; the multi-tenant fixture (tenants, unknown plan, Nothing waiting); one H1 then H2s and named regions; Tab reaches every button and summary in order with no tabindex; no gradients, balanced wrapping and stacking under 1100 px in the CSS; no sites.
  - `theme.test.ts`: contrast maths against reference values, every text, chip, border and focus pairing in light and dark for the default and four brand colours, a failing pairing is reported, an unreadable colour falls back.
- Gaps left:
  - No real browser pass: Enter and Space on a details summary, visible focus, the light theme and screen reader names are unchecked. One headless screenshot at 1400 and one at 1000 px were looked at, in the dark theme only.
  - jsdom has no media queries, so stacking is checked in the CSS text and one screenshot.
  - Core has no Behind count for the last environment yet.
- Gaps skipped (and why): the date and version helpers beyond what the screen tests reach, and the preview page, which is dev only.

## 2026-12-05: core config, registry and snapshot

Promises checked: design.md "Config" (typed config, references only, presets as functions), "State and screens" (one snapshot per site, Check chip after `staleAfter`) and "Layout" (core imports no provider by name, no network code).

- Covered, in `packages/core/test`:
  - `config.test.ts`: every validation error with its place, all reported together; refusal of a raw address where a reference belongs, without repeating it; no problem text ever contains a reference; duration parsing; release modes; inline and file tenants (bad slug, bad path, a domain in a path, duplicates, unreadable or malformed file); plain-object and file loading; the registry by site and kind; on-demand secret resolution with nothing cached; core's sources import only the provider kit.
  - `snapshot.test.ts`: environment order (also when readings arrive shuffled), version table, waiting counts and none after the last environment, unknown with a reason, stale marking at the boundary and with a changed `staleAfter`, release mode precedence, purity, the multi-tenant fixture, and no reference, secret value or health address anywhere in the snapshot even when a provider repeats them in a failure.
  - `reader.test.ts`: missing provider, missing capability, a write called as a read, a throw, a non-reading answer, tenant health per environment, and one failed read leaving the others intact.
- Gaps left:
  - Core has run only against fakes. The read names and result shapes are a proposal until the first real provider uses them.
  - A real `parity.config.ts` is not loaded in a test, because that needs a Node with TypeScript support.
  - Values a provider returns are scrubbed of references, but core cannot scrub secret values it never saw. That job stays with the provider kit, which scrubs the values it handed out.
  - No webhook, lock, history or runner tests, because that code does not exist yet.
- Gaps skipped (and why): type-only exports and the `ConfigError` constructor, which the message tests cover.
- CI has not run on this branch yet.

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

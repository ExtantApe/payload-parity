# Changelog

## Unreleased

- Added the pnpm workspace: Node 22 or later, ESM, strict TypeScript, Vitest and ESLint, with one `lint`, `typecheck`, `test` and `build` script at the root.
- Added `packages/provider-kit` (`@extantape/parity-provider-kit`, 0.0.0, private until the first release is agreed):
  - `defineProvider` with a name, a kind (host, database, source, payload, assistant, plan or notifier), a settings schema that is validated when the provider loads, and a `can` map of only what the provider supports.
  - `Reading` (`ok`, `check`, `failed` or `unknown`, with a reason and a read time). A failed or missing read is `unknown` with a reason and no value.
  - Secret references (`env:NAME`, `keychain:NAME`), resolved when needed and never stored. A raw value in a settings field is refused without repeating it.
  - Plan-first writes: `plan` says what would happen, and `apply` is a dry run unless `dryRun: false` is passed.
  - The contract tests every provider must pass, as `runProviderContract` from `@extantape/parity-provider-kit/contract`, run against recorded fixtures.
- Added CI: lint, typecheck, tests, build and the leak check on pushes to main and on pull requests. Docs-only changes skip the build.
- Added `packages/core` (`@extantape/parity-core`, 0.0.0, private until the first release is agreed):
  - `defineConfig` and `loadConfig`: a typed `parity.config.ts` (or a plain object) with branding, release mode (`manual` or `automatic`, per config, site or environment), `staleAfter` (default `5m`), sites, environments in order, and optional tenants (`{ from: 'local:tenants.json' }` or an inline list of slugs and health paths). Every problem is reported at once with its place in the config, and no message repeats a value.
  - A provider registry built from the providers the config passes in. Core imports no provider by name, and a test checks that.
  - Secret references are resolved only when asked, kept nowhere, and removed from every reason and value in a snapshot.
  - The snapshot model: `buildSnapshot(config, readings, now)` is a pure function that gives one snapshot per site (environments in order, version, commit, CI, last deploy, health, changes waiting for the next environment, tenants, release plan, versions table). Every value is a `Reading`: a missing or failed read is `unknown` with a reason, and a reading older than `staleAfter` is marked `check`.
  - `readSite` calls the providers' reads (`status`, `lastDeploy`, `health`, `ci`, `compare`, `releasePlan`) and turns throws, missing capabilities and answers that are not readings into unknown readings. It makes no network calls of its own.
- Added `fixtures/`: two made-up sites (one single-tenant, one multi-tenant with a tenant file), recorded provider answers and a fake provider set. Every address is local only.

Tested: 88 Vitest tests on made-up data (41 in the provider kit, 47 in core: config validation errors, secret references kept out of the snapshot and every error, stale marking, unknown on failed reads, environment ordering, waiting-changes counts, the multi-tenant fixture), plus lint, typecheck, build and the leak check, all green locally.

Not tested: CI has not run yet on this change. No real provider exists, so the contract has only run against the fake. The `keychain:` source takes a lookup function and no operating system keychain is wired in. Core has run only against the fake providers, so the read names in `CAPABILITIES` are a proposal until a real provider uses them. Loading a `parity.config.ts` file is untested (the test loads a `.mjs` file) and needs Node 22.18 or later. Reading the local tenant file is tested, but never as a file inside a real project. The packages have not been installed from npm because nothing is published.

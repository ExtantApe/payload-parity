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
- Added `packages/provider-github` (kind source, private, 0.0.0). It reads branches, the latest commit, open pull requests and Actions CI state through an injected `fetch`. For core it offers `ci` (CiInfo) and `compare` (commits on one branch that another lacks, WaitingInfo). It only reads. The token is a secret reference that goes in the request header and nowhere else.
- Added `packages/provider-vercel` (kind host, private, 0.0.0). It reads `status` (version and commit), `lastDeploy` and `health` in the shapes core expects. `health` takes its address as a secret reference in the call and sends no token to it. `deploy` is plan-first: it builds the latest deployment for the target again, and the real call happens only when `dryRun` is false. Project, token and team are secret references.
- Added `packages/provider-payload-cli` (kind payload, private, 0.0.0). It drives Payload's own CLI (`migrate`, `migrate:status`, `migrate:create`, `generate:types`, `generate:importmap`, `run`) and the project's package scripts through an injected command runner. `migrateStatus` reads the migration table as a reading. Every other action is plan-first, runs only when `dryRun` is false, is checked again at apply time, and package scripts must be on a list in the settings. The package ships no runner, so nothing runs unless the caller passes one. A failed command reports only its exit code, never its output.
- Each provider runs the provider-kit contract against recorded made-up fixtures, plus its own tests for parsing, failures giving `unknown` with a reason, and secret values staying out of every reading, plan and error.

Tested (providers): GitHub 31, Vercel 33 and Payload CLI 31 Vitest tests on made-up recorded fixtures, with the contract passing for each, plus lint, typecheck, build and the leak check, all green locally.

Not tested (providers): nothing was run against a live GitHub, Vercel or Payload project, so the real response and output formats are assumed from the public documentation. The `migrate:status` parser is written against a made-up table and may need changes for a real Payload version. The Vercel redeploy call has not been sent to Vercel. No real command runner exists yet, so no Payload command has been spawned. CI has not run on this branch yet.

Tested: 41 Vitest tests on made-up data (a fake provider that passes the contract and ten bad providers the contract rejects), plus lint, typecheck, build and the leak check, all green locally.

Not tested: CI has not run yet on this change. No real provider exists, so the contract has only run against the fake. The `keychain:` source takes a lookup function and no operating system keychain is wired in. The package has not been installed from npm because nothing is published.

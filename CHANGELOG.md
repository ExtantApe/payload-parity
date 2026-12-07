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

Tested: 41 Vitest tests on made-up data (a fake provider that passes the contract and ten bad providers the contract rejects), plus lint, typecheck, build and the leak check, all green locally.

Not tested: CI has not run yet on this change. No real provider exists, so the contract has only run against the fake. The `keychain:` source takes a lookup function and no operating system keychain is wired in. The package has not been installed from npm because nothing is published.

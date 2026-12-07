import { describe, it } from 'vitest'
import { contractChecks, type ContractOptions } from './checks.js'

export { contractChecks } from './checks.js'
export type { ContractCheck, ContractMode, ContractOptions } from './checks.js'

// Call this from a provider package's own test file. It registers one Vitest test per contract check.
// The provider is exercised through recorded fixtures, so no live account is needed.
export function runProviderContract<S>(options: ContractOptions<S>): void {
  const name = options.makeProvider('recorded').name
  describe(`provider contract: ${name}`, () => {
    for (const check of contractChecks(options)) it(check.name, check.run)
  })
}

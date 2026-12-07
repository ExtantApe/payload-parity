import { SecretError } from './errors.js'
import type { SecretAccess, SecretRef, SecretSources } from './types.js'

const REF = /^(env|keychain):([A-Za-z_][A-Za-z0-9_.-]*)$/

export const isSecretRef = (value: unknown): value is SecretRef => typeof value === 'string' && REF.test(value)

// The error never repeats the text it was given, because that text may be the secret itself.
export function parseSecretRef(ref: unknown): { source: 'env' | 'keychain'; name: string } {
  const m = typeof ref === 'string' ? REF.exec(ref) : null
  if (!m) throw new SecretError('A secret must be a reference such as env:NAME or keychain:NAME, never the value itself')
  return { source: m[1] as 'env' | 'keychain', name: m[2] as string }
}

export interface TrackedSecrets extends SecretAccess {
  // Every value handed out, so output can be scrubbed. Lives only as long as the call.
  readonly seen: Set<string>
}

// Resolves on demand. Nothing is cached between calls.
export function createSecretAccess(sources: SecretSources = {}): TrackedSecrets {
  const seen = new Set<string>()
  return {
    seen,
    async resolve(ref: string): Promise<string> {
      const { source, name } = parseSecretRef(ref)
      const value = source === 'env' ? (sources.env ?? process.env)[name] : await sources.keychain?.(name)
      if (value === undefined || value === '') throw new SecretError(`Secret ${source}:${name} is not available`)
      seen.add(value)
      return value
    },
  }
}

// Replaces each secret value found in the text.
export function redact(text: string, values: Iterable<string>): string {
  let out = text
  for (const v of values) if (v !== '') out = out.split(v).join('[secret]')
  return out
}

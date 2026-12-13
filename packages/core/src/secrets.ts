import { AsyncLocalStorage } from 'node:async_hooks'
import { createSecretAccess, isSecretRef, redact, redactDeep, type SecretSources } from '@extantape/parity-provider-kit'

const activeSecrets = new AsyncLocalStorage<Set<string>>()

// Scope the secret values to one read so data can be scrubbed before it is published.
export async function withRedactedSecrets<T>(read: () => T | Promise<T>): Promise<T> {
  const seen = new Set<string>()
  try {
    const value = await activeSecrets.run(seen, read)
    return seen.size === 0 ? value : redactDeep(value, seen) as T
  } finally {
    seen.clear()
  }
}

// Fetches one secret at the moment it is needed. Callers must not store the result.
export async function resolveSecret(ref: string, sources?: SecretSources): Promise<string> {
  const value = await createSecretAccess(sources).resolve(ref)
  activeSecrets.getStore()?.add(value)
  return value
}

// Every secret reference found in a value, so output can be scrubbed of them.
export function referencesIn(value: unknown, found: Set<string> = new Set()): Set<string> {
  if (typeof value === 'string') {
    if (isSecretRef(value)) found.add(value)
  } else if (Array.isArray(value)) value.forEach((v) => referencesIn(v, found))
  else if (typeof value === 'object' && value !== null) Object.values(value).forEach((v) => referencesIn(v, found))
  return found
}

export const scrub = (text: string, refs: Iterable<string>): string => redact(text, refs)

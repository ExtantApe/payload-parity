import { createSecretAccess, isSecretRef, redact, redactDeep, secretRedactionValues, withSecretResolveListener, type SecretSources } from '@extantape/parity-provider-kit'

// Scope the secret values to one read so data can be scrubbed before it is published.
export async function withRedactedSecrets<T>(read: () => T | Promise<T>): Promise<T> {
  const seen = new Set<string>()
  let collecting = true
  try {
    const value = await withSecretResolveListener((secret) => {
      if (collecting) seen.add(secret)
    }, read)
    const values = secretRedactionValues(seen)
    return values.size === 0 ? value : redactDeep(value, values) as T
  } finally {
    collecting = false
    seen.clear()
  }
}

// Fetches one secret at the moment it is needed. Callers must not store the result.
export function resolveSecret(ref: string, sources?: SecretSources): Promise<string> {
  return createSecretAccess(sources).resolve(ref)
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

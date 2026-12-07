import { createSecretAccess, isSecretRef, redact, type SecretSources } from '@extantape/parity-provider-kit'

// Fetches one secret at the moment it is needed. Nothing is kept, so callers must not store the result.
export async function resolveSecret(ref: string, sources?: SecretSources): Promise<string> {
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

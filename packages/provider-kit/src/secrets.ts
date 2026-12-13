import { AsyncLocalStorage } from 'node:async_hooks'
import { SecretError } from './errors.js'
import type { SecretAccess, SecretRef, SecretSources } from './types.js'

const REF = /^(env|keychain):([A-Za-z_][A-Za-z0-9_.-]*)$/
const resolveListener = new AsyncLocalStorage<(value: string) => void>()
export const MIN_REDACTABLE_SECRET_LENGTH = 4

export function withSecretResolveListener<T>(listener: (value: string) => void, run: () => T): T {
  return resolveListener.run(listener, run)
}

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
      resolveListener.getStore()?.(value)
      return value
    },
  }
}

export function secretRedactionValues(secrets: Iterable<string>): Set<string> {
  const values = new Set<string>()
  for (const secret of secrets) {
    if (secret.length < MIN_REDACTABLE_SECRET_LENGTH) continue
    values.add(secret)
    if (secret.length < 8) continue
    try {
      values.add(encodeURIComponent(secret))
    } catch (error) {
      // A string with an unpaired surrogate has no URI encoding.
      if (!(error instanceof URIError)) throw error
    }
    values.add(Buffer.from(secret).toString('base64'))
    if (URL.canParse(secret)) {
      const url = new URL(secret)
      if (url.host) values.add(url.host)
      if (url.hostname) values.add(url.hostname)
    }
  }
  return values
}

// Replaces each secret value found in the text. Longest first, so a secret that contains another goes whole.
export function redact(text: string, values: Iterable<string>): string {
  let out = text
  for (const v of [...values].sort((a, b) => b.length - a.length)) if (v !== '') out = out.split(v).join('[secret]')
  return out
}

function walk(value: unknown, values: Set<string>): unknown {
  if (typeof value === 'string') return redact(value, values)
  if (typeof value === 'number') return values.has(String(value)) ? '[secret]' : value
  if (Array.isArray(value)) return value.map((v) => walk(v, values))
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k, values), walk(v, values)]))
  return value
}

// Redacts every string and key in an answer. The answer is first turned into plain JSON data, which is
// what leaves the program. Something that cannot be turned into JSON throws, so it is never passed on.
export function redactDeep(value: unknown, values: Set<string>): unknown {
  const json = JSON.stringify(value)
  return json === undefined ? undefined : walk(JSON.parse(json), values)
}

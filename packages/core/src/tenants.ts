import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { checkTenantList } from './config.js'
import { ConfigError } from './errors.js'
import type { SiteConfig, TenantEntry } from './types.js'

export interface TenantIo {
  // Folder that local: paths are relative to.
  baseDir: string
  readText?(path: string): Promise<string>
}

// Reads the tenant list of one site. A site with no tenants gives an empty list.
export async function loadTenants(site: SiteConfig, io: TenantIo): Promise<TenantEntry[]> {
  const t = site.tenants
  if (!t) return []
  if ('list' in t) return t.list
  const rel = t.from.slice('local:'.length)
  const path = isAbsolute(rel) ? rel : resolve(io.baseDir, rel)
  let text: string
  try {
    text = await (io.readText ?? ((p) => readFile(p, 'utf8')))(path)
  } catch {
    throw new ConfigError([`site ${site.name}: the tenant file ${rel} could not be read`])
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ConfigError([`site ${site.name}: the tenant file ${rel} is not valid JSON`])
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { tenants?: unknown } | null)?.tenants
  if (!Array.isArray(list)) throw new ConfigError([`site ${site.name}: the tenant file ${rel} must hold a list, or an object with a tenants list`])
  const problems: string[] = []
  checkTenantList(list, `site ${site.name} tenant file`, problems)
  if (problems.length > 0) throw new ConfigError(problems)
  return list as TenantEntry[]
}

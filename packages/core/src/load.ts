import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateConfig } from './config.js'
import { ConfigError } from './errors.js'
import type { ResolvedConfig } from './types.js'

// Loads a config from a file path (parity.config.ts or .js) or takes a plain object, as tests do.
// Reading a .ts file needs a Node that can run TypeScript, which Node 22.18 and later can.
export async function loadConfig(source: string | object): Promise<ResolvedConfig> {
  if (typeof source !== 'string') return validateConfig(source)
  let mod: { default?: unknown }
  try {
    mod = (await import(pathToFileURL(resolve(source)).href)) as { default?: unknown }
  } catch {
    throw new ConfigError([`the config file ${source} could not be loaded. Check that it exists and has no errors`])
  }
  if (mod.default === undefined) throw new ConfigError([`the config file ${source} must export the config as its default`])
  return validateConfig(mod.default)
}

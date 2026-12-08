import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { API, type FetchInit, type FetchLike, type LookupLike } from '../src/index.js'

export const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}.json`, import.meta.url)), 'utf8'))

export const TOKEN = 'vcp_madeUpTokenValue1234567890'
export const PROJECT_ID = 'prj_madeUpProjectId0001'
export const TEAM_ID = 'team_madeUpTeamId0001'

export const latestUrl = (target = 'production', team = false, filter: { branch?: string; ready?: boolean } = {}): string =>
  `${API}/v7/deployments?projectId=${PROJECT_ID}&target=${target}${filter.branch ? `&branch=${filter.branch}` : ''}${filter.ready ? '&state=READY' : ''}&limit=20${team ? `&teamId=${TEAM_ID}` : ''}`
export const oneUrl = `${API}/v13/deployments/dpl_madeUp001`
export const redeployUrl = `${API}/v13/deployments?forceNew=1`
export const HEALTH_BASE = 'https://example-site.example.app'
export const HEALTH = `${HEALTH_BASE}/`

type Route = { status?: number; body?: unknown; unreadable?: boolean }

export interface Recorded {
  fetch: FetchLike
  calls: { url: string; init: FetchInit }[]
  /** Calls that change something at the service. */
  writes(): number
}

// Answers from made-up fixtures, keyed by method and address. An address not listed gets a 404.
export function recordedFetch(routes: Record<string, Route>): Recorded {
  const calls: Recorded['calls'] = []
  return {
    calls,
    writes: () => calls.filter((c) => c.init.method !== 'GET').length,
    fetch: async (url, init) => {
      calls.push({ url, init })
      const route = routes[`${init.method} ${url}`]
      const status = route?.status ?? (route ? 200 : 404)
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => {
          if (route?.unreadable) throw new SyntaxError('Unexpected token < in JSON')
          return route?.body ?? {}
        },
      }
    },
  }
}

export const standardRoutes = (latest = 'deployments-ready'): Record<string, Route> => ({
  [`GET ${latestUrl()}`]: { body: fixture(latest) },
  [`GET ${latestUrl('production', true)}`]: { body: fixture(latest) },
  [`GET ${latestUrl('production', false, { ready: true })}`]: { body: fixture(latest) },
  [`GET ${latestUrl('production', true, { ready: true })}`]: { body: fixture(latest) },
  [`GET ${latestUrl('production', false, { branch: 'main' })}`]: { body: fixture(latest) },
  [`GET ${latestUrl('production', true, { branch: 'main' })}`]: { body: fixture(latest) },
  [`GET ${oneUrl}`]: { body: fixture('deployment-one') },
  [`POST ${redeployUrl}`]: { body: fixture('redeploy-created') },
  [`GET ${HEALTH}`]: { body: 'ok' },
})

// Every made-up host name resolves to one public documentation address, so no test asks a real name server.
export const publicLookup: LookupLike = async () => [{ address: '203.0.113.10' }]

export const failingFetch: FetchLike = async () => {
  throw new Error('connect ECONNREFUSED 127.0.0.1:443')
}

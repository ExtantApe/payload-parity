import { useId, useState, type ReactNode } from 'react'
import type { Reading } from '@extantape/parity-provider-kit'
import type { EnvironmentSnapshot, ReleasePlanInfo, SiteSnapshot, Snapshot, TenantSnapshot, WaitingInfo } from '@extantape/parity-core'
import { StateChip, effectiveState, reasonOf, worst, type ChipState } from './chips.js'
import { ago, clock, compareVersionsDesc, fullTime, shortCommit } from './format.js'
import { styleText } from './styles.js'
import { buildTheme, type Theme } from './theme.js'

// The last environment has nothing after it, so core gives it no `waiting`. When a snapshot also says
// how far that environment trails the one before, it can carry it here and the screen shows it.
export type EnvironmentView = EnvironmentSnapshot & { behind?: Reading<WaitingInfo> }

export interface WaitingRequest {
  site: string
  environment: string
  count: number
}

export interface OverviewProps {
  snapshot: Snapshot
  // Which site to show. The first one when left out.
  site?: string
  // The clock for "3 h ago". Defaults to the time the snapshot was read, so the output stays the same.
  now?: Date
  // An IANA zone for printed times. The viewer's own zone when left out.
  timeZone?: string
  theme?: Theme
  // `system` follows the viewer's colour scheme.
  mode?: 'system' | 'light' | 'dark'
  onRefresh?: () => void
  onListWaiting?: (request: WaitingRequest) => void
  // Turn off when the host page already carries `styleText()`.
  inlineStyles?: boolean
  // Render controls that work in a server-rendered page without JavaScript.
  staticPage?: boolean
}

const VERSION_ROWS_SHOWN = 8
const SR_ONLY = '.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}'

interface Ctx {
  now: Date
  staleAfterMs: number
  timeZone: string | undefined
  staticPage: boolean
}

const shown = (r: Reading, c: Ctx, domain: ChipState = 'ok'): ChipState => worst(effectiveState(r, c.now, c.staleAfterMs), domain)
const hasValue = (r: Reading): boolean => r.value !== undefined

function Row({ label, state, reason, children }: { label: string; state: ChipState; reason: string | null; children?: ReactNode }) {
  return (
    <div className="row">
      <span className="label">{label}</span>
      <StateChip state={state} />
      {children}
      {reason ? <p className="reason">{reason}</p> : null}
    </div>
  )
}

function healthLine(h: { up: boolean; statusCode?: number; ms?: number }): string {
  if (!h.up) return h.statusCode ? `Down, status ${h.statusCode}` : 'Down, no answer'
  const head = h.statusCode !== undefined ? String(h.statusCode) : 'Up'
  return h.ms !== undefined ? `${head} in ${h.ms} ms` : head
}

const ciDomain = (s: string): ChipState => (s === 'passing' ? 'ok' : s === 'failing' ? 'failed' : 'check')
const deployDomain = (s: string): ChipState => (s === 'ready' ? 'ok' : s === 'error' || s === 'failed' ? 'failed' : 'check')

function Tenants({ tenants, c }: { tenants: TenantSnapshot[]; c: Ctx }) {
  return (
    <details>
      <summary>Tenants ({tenants.length})</summary>
      <ul className="plain">
        {tenants.map((t) => {
          const v = t.health.value
          const st = shown(t.health, c, v ? (v.up ? 'ok' : 'failed') : 'ok')
          const why = reasonOf(t.health, st)
          return (
            <li key={t.slug} className="row">
              <span className="label mono">{t.slug}</span>
              <StateChip state={st} />
              {v && hasValue(t.health) ? <span>{healthLine(v)}</span> : null}
              {why ? <p className="reason">{why}</p> : null}
            </li>
          )
        })}
      </ul>
    </details>
  )
}

function Waiting({ env, next, siteName, c, onList }: { env: EnvironmentView; next: string | undefined; siteName: string; c: Ctx; onList?: ((r: WaitingRequest) => void) | undefined }) {
  if (env.waiting === null) {
    if (!env.behind) return null
    const st = shown(env.behind, c)
    const n = env.behind.value?.count
    return (
      <Row label="Behind" state={st} reason={reasonOf(env.behind, st)}>
        {n !== undefined && hasValue(env.behind) ? <span>{n === 0 ? 'Level with the environment before' : `${n} ${n === 1 ? 'change' : 'changes'} behind`}</span> : null}
      </Row>
    )
  }
  const st = shown(env.waiting, c)
  const n = env.waiting.value?.count
  const has = n !== undefined && hasValue(env.waiting)
  return (
    <Row label="Waiting" state={st} reason={reasonOf(env.waiting, st)}>
      {has && n === 0 ? <span>Nothing waiting</span> : null}
      {has && n > 0 ? (
        <>
          <span>
            {n} {n === 1 ? 'change' : 'changes'} waiting for next environment{next ? ` (${next})` : ''}
          </span>
          {!c.staticPage ? (
            <button type="button" className="quiet" onClick={() => onList?.({ site: siteName, environment: env.name, count: n })}>
              List changes<span className="sr-only"> waiting in {env.name}</span>
            </button>
          ) : null}
        </>
      ) : null}
    </Row>
  )
}

function Environment({ env, next, siteName, c, onList }: { env: EnvironmentView; next: string | undefined; siteName: string; c: Ctx; onList?: ((r: WaitingRequest) => void) | undefined }) {
  const id = useId()
  const ver = env.version
  const vs = shown(ver, c)
  const ci = env.ci
  const cs = shown(ci, c, ci.value ? ciDomain(ci.value.state) : 'ok')
  const dep = env.lastDeploy
  const ds = shown(dep, c, dep.value ? deployDomain(dep.value.state) : 'ok')
  const h = env.health
  const hs = shown(h, c, h.value ? (h.value.up ? 'ok' : 'failed') : 'ok')
  return (
    <section className="card" aria-labelledby={id}>
      <h2 id={id}>{env.name}</h2>
      <p className="muted" style={{ margin: 0 }}>
        Branch <code>{env.branch}</code>, releases {env.releaseMode}
      </p>
      <Row label="Version" state={vs} reason={reasonOf(ver, vs)}>
        {hasValue(ver) ? (
          <span>
            <code>{ver.value}</code> <code title={env.commit.value}>{env.commit.value ? shortCommit(env.commit.value) : ''}</code>
          </span>
        ) : null}
      </Row>
      <Row label="CI" state={cs} reason={reasonOf(ci, cs)}>
        {ci.value && hasValue(ci) ? (
          <span>
            {ci.value.state}, run{' '}
            <time dateTime={ci.readAt} title={fullTime(ci.readAt, c.timeZone)}>
              {ago(ci.readAt, c.now)}
            </time>
          </span>
        ) : null}
      </Row>
      <Row label="Deployed" state={ds} reason={reasonOf(dep, ds)}>
        {dep.value && hasValue(dep) ? (
          <span>
            {dep.value.state},{' '}
            <time dateTime={dep.value.at} title={fullTime(dep.value.at, c.timeZone)}>
              {ago(dep.value.at, c.now)}
            </time>
          </span>
        ) : null}
      </Row>
      <Row label="Health" state={hs} reason={reasonOf(h, hs)}>
        {h.value && hasValue(h) ? <span>{healthLine(h.value)}</span> : null}
      </Row>
      <Waiting env={env} next={next} siteName={siteName} c={c} onList={onList} />
      {env.tenants.length > 0 ? <Tenants tenants={env.tenants} c={c} /> : null}
    </section>
  )
}

function Plan({ plan, c }: { plan: Reading<ReleasePlanInfo>; c: Ctx }) {
  const id = useId()
  const st = shown(plan, c)
  const v = hasValue(plan) ? plan.value : undefined
  const why = reasonOf(plan, st)
  return (
    <section className="card" aria-labelledby={id}>
      <h2 id={id}>Release plan</h2>
      <div className="row">
        <StateChip state={st} />
        {why ? <p className="reason">{why}</p> : null}
      </div>
      {v?.current ? (
        <details open>
          <summary>Current cycle: {v.current}</summary>
          <p>This cycle is in progress.</p>
        </details>
      ) : null}
      {v?.next ? (
        <details>
          <summary>Planned cycle: {v.next}</summary>
          <p>Projected. Any dates for this cycle are a guess.</p>
        </details>
      ) : null}
      {v?.history?.map((h) => (
        <details key={h}>
          <summary>Past cycle: {h}</summary>
          <p>Released.</p>
        </details>
      ))}
      {v && !v.current && !v.next && !v.history?.length ? <p className="muted">The plan has no cycles in it.</p> : null}
    </section>
  )
}

interface VersionLine {
  key: string
  version: string
  where: string
  commit: string
}

function Versions({ site, staticPage }: { site: SiteSnapshot; staticPage: boolean }) {
  const id = useId()
  const [all, setAll] = useState(false)
  const known = new Set(site.versions.map((v) => v.version))
  const rows: VersionLine[] = site.versions.map((v) => ({ key: v.environment, version: v.version, where: v.environment, commit: v.commit }))
  // Earlier releases named by the plan have no commit on record.
  for (const h of site.releasePlan.value?.history ?? []) if (!known.has(h)) rows.push({ key: `past-${h}`, version: h, where: 'earlier release', commit: '' })
  rows.sort((a, b) => compareVersionsDesc(a.version, b.version))
  const visible = all || staticPage ? rows : rows.slice(0, VERSION_ROWS_SHOWN)
  const hidden = rows.length - visible.length
  return (
    <section className="card" aria-labelledby={id}>
      <h2 id={id}>Versions</h2>
      <table>
        <caption className="sr-only">Versions, newest first</caption>
        <thead>
          <tr>
            <th scope="col">Version</th>
            <th scope="col">Where</th>
            <th scope="col">Commit</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((r) => (
            <tr key={r.key}>
              <td className="mono">{r.version}</td>
              <td>{r.where}</td>
              <td className="mono">{r.commit && r.commit !== 'unknown' ? shortCommit(r.commit) : <span className="muted">not recorded</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {hidden > 0 ? (
        <div className="row">
          <button type="button" className="quiet" onClick={() => setAll(true)}>
            Show older<span className="sr-only"> ({hidden} more)</span>
          </button>
        </div>
      ) : null}
    </section>
  )
}

export function Overview({ snapshot, site: siteName, now, timeZone, theme, mode = 'system', onRefresh, onListWaiting, inlineStyles = true, staticPage = false }: OverviewProps) {
  const site = snapshot.sites.find((s) => s.name === siteName) ?? snapshot.sites[0]
  const c: Ctx = { now: now ?? new Date(snapshot.generatedAt), staleAfterMs: snapshot.staleAfterMs, timeZone, staticPage }
  const t = theme ?? buildTheme()
  if (!site)
    return (
      <main className="parity" aria-label="Overview">
        <h1>Overview</h1>
        <p>The snapshot has no sites.</p>
      </main>
    )
  const envs = site.environments as EnvironmentView[]
  return (
    <main className="parity" data-theme={mode === 'system' ? undefined : mode} aria-label="Overview">
      {inlineStyles ? <style>{styleText(t) + SR_ONLY}</style> : null}
      <h1>{site.name}</h1>
      <div className="group envs" style={{ ['--parity-cols' as string]: String(Math.max(1, Math.min(envs.length, 3))) }}>
        {envs.map((e, i) => (
          <Environment key={e.name} env={e} next={envs[i + 1]?.name} siteName={site.name} c={c} onList={onListWaiting} />
        ))}
      </div>
      <div className="group lower">
        <Plan plan={site.releasePlan} c={c} />
        <Versions site={site} staticPage={staticPage} />
      </div>
      <footer aria-label="Read time">
        <span>
          Read at{' '}
          <time dateTime={snapshot.generatedAt} title={fullTime(snapshot.generatedAt, timeZone)}>
            {clock(snapshot.generatedAt, timeZone)}
          </time>
        </span>
        {staticPage ? (
          <form action="/" method="get"><button type="submit">Refresh</button></form>
        ) : (
          <button type="button" onClick={() => onRefresh?.()}>Refresh</button>
        )}
      </footer>
    </main>
  )
}

# Parity design

How Parity is built. It turns [spec.md](spec.md) into parts people can work on at the same time. This is version 0.1 of the design, drafted 2026-12-05 by EXTANT APE for agreement with Captive Origins. Change it by pull request.

## Layout

A pnpm workspace. Node 22 or later, ESM, TypeScript, Vitest.

| Path | What it holds |
| --- | --- |
| `packages/core` | Config loader, provider registry, the state model, the release runner and its lock, actions, webhooks, history files. No UI and no network code of its own. |
| `packages/provider-kit` | `defineProvider`, shared types, and the contract tests every provider must pass. |
| `packages/provider-<name>` | One package per service: `github`, `vercel`, `digitalocean`, `mongodb-atlas`, `postgres`, `payload-cli`, `claude-code`, `plain-plan`. |
| `packages/mcp` | Parity as an MCP server, and the bridge that lets any MCP server act as a provider. |
| `packages/ui` | React screens in Payload's admin look, themed from the branding config. |
| `apps/desktop` | Tauri 2 shell for Windows, Mac and Linux. |
| `apps/server` | Headless mode: the same core and UI served over HTTP. Listens on 127.0.0.1 only unless the config turns on network hosting. |
| `fixtures/` | Made-up sites, environments and tenants for tests and screenshots. |
| `presets/` | Public presets. Private ones live in the user's own repo. |

Each provider package depends only on `provider-kit`. Core never imports a provider by name.

## Config

`parity.config.ts` in the project, typed and shaped like `payload.config.ts`:

```ts
import { defineConfig } from '@extantape/parity-core'
import { github } from '@extantape/parity-provider-github'
import { vercel } from '@extantape/parity-provider-vercel'
import { createMongoDbAtlasProvider } from '@extantape/parity-provider-mongodb-atlas'
import { payloadCli } from '@extantape/parity-provider-payload-cli'

const atlas = createMongoDbAtlasProvider()
const atlasDb = (env: string) => atlas.load({
  groupId: `env:${env}_ATLAS_GROUP`,
  clusterName: `env:${env}_ATLAS_CLUSTER`,
  token: `env:${env}_ATLAS_TOKEN`,
})

export default defineConfig({
  branding: { name: 'Example', logo: './brand/logo.svg', colors: { primary: '#2f6f5e' } },
  release: { mode: 'manual' },           // 'manual' | 'automatic', per site or environment
  staleAfter: '5m',
  sites: [{
    name: 'example',
    source: github({ repo: 'org/example' }),
    payload: payloadCli({ cwd: '.' }),   // settings below
    environments: [
      { name: 'dev',  branch: 'dev',  host: vercel({ project: 'example' }), db: atlasDb('DEV'), health: { url: 'env:DEV_URL' } },
      { name: 'test', branch: 'test', host: vercel({ project: 'example' }), db: atlasDb('TEST') },
      { name: 'prod', branch: 'prod', host: vercel({ project: 'example' }), db: atlasDb('PROD') },
    ],
    tenants: { from: 'local:tenants.json' }, // optional; slugs and health paths, domains stay local
  }],
})
```

- Secrets and URLs are references (`env:NAME` or `keychain:NAME`), resolved when needed and never written to disk, logs or history.
- A preset is a function that returns part of a config, so a company can keep its own preset in a private package.

## Providers

```ts
defineProvider({
  name: 'vercel',
  kind: 'host',                    // host | database | source | payload | assistant | plan | notifier
  settings: schema,                // validated at load
  can: { status, deploy, logs },   // only what it supports
})
```

- Every read returns a `Reading`: `{ state: 'ok' | 'check' | 'failed' | 'unknown', reason?, value?, readAt }`. A failed or missing read is `unknown` with a reason, never zero or empty.
- Writes (deploy, migrate, back up, restore) take a plan first and return what they would do, so every action can run as a dry run.
- An MCP server becomes a provider through `packages/mcp` with a per-preset tool allow-list.
- The contract tests in `provider-kit` run against recorded fixtures, so providers are tested without live accounts.

### What the first three providers need

The config example above is the intended shape. The packages today export `create<Name>Provider(options)`, and `load(settings, sources)` gives the object a config takes.

- **GitHub:** `apiUrl` must be `https://api.github.com` unless `enterprise: true` is set, and holds no user name or password. `ci` reads the runs for the branch's latest commit. `workflow` (a file name) narrows it to one workflow.
- **Vercel:** `status` and `lastDeploy` read the environment's branch. A `deploy` plan names one finished deployment and its commit, and `apply` refuses if that is no longer the latest. `health` takes a secret reference, refuses this machine, link-local addresses and private networks, looks a host name up first and refuses it when any address it resolves to is one of those, and follows no redirect. The request looks the name up again, so a changed answer in between is not caught.
- **Payload CLI:**

```ts
const payload = createPayloadCliProvider({ run, baseDir: import.meta.dirname }).load({
  cwd: '.',                          // relative paths start at baseDir
  packageManager: 'pnpm',            // pnpm | npm | yarn | bun
  scripts: ['seed:test'],            // package scripts `script` may run
  runFiles: ['scripts/seed.ts'],     // files `run` may run
  env: { DATABASE_URI: 'env:DEV_DB' },
  timeoutMs: 120_000,
}, { env: process.env })
```

The caller supplies `run`. It starts the command with no shell, uses the environment it is given as the whole environment, and on timeout stops the whole process tree. `migrateStatus` runs no migration, but Payload connects to the database to answer, and the database adapter may create indexes or collections, or change the schema, then. So core reads it only for a site that sets `readMigrations: true`. The command gets `PAYLOAD_DROP_DATABASE=false` and whatever `NODE_ENV` the `env` setting gives it. A refusal before anything starts reads `failed`. A listed run file that is a link needs the file it leads to listed as well, and with yarn or bun a package script must be in `package.json`.

API requests have a time limit and refuse redirects.

### DigitalOcean App Platform

`createDigitalOceanProvider(options)` loads `appId` and `token` as secret references for one app in one environment. The app's source configuration determines the branch. `status` and `lastDeploy` read the latest deployment's commit, phase and creation time. `health` uses the app's HTTPS live URL and the configured health path. It uses the Vercel address and DNS refusal rules, sends no bearer token and follows no redirect. Core invokes environment and tenant health checks when the environment has health configured.

`deploy` plans and dry-runs offline. Apply validates the plan and asks DigitalOcean to force a build of the app's latest source at apply time. The App Platform request takes no pinned commit. API calls refuse redirects and have a 30-second default deadline.

### Postgres

The Postgres provider checks one environment's database through an injected driver. Its read-only `status` checks reachability, reads the server version and the session's transaction read-only setting, and reports latency. It never reads user data.

### MongoDB Atlas

`createMongoDbAtlasProvider(options)` loads `groupId`, `clusterName` and `token` as secret references. Each `status` read resolves them and uses the service account's OAuth bearer token to query one cluster through the Atlas Admin API. The reading reports the cluster state, whether it is paused and its MongoDB version when available. The provider uses a 30-second timeout by default, refuses redirects, and never connects to the database or reads documents.

## State and screens

Core builds one snapshot per site: environments in order, with version and commit, CI, last deploy, health, and changes waiting for the next environment, plus the release plan, the migrations (from the Payload provider, when the site sets `readMigrations: true`) and the versions table. The UI only renders snapshots, and does not show migrations yet.

- Screens follow the 0.2 design in spec.md: Overview first, then views that presets add as tabs.
- Reads happen on open, then every 60 seconds while a window is visible, and at once when a webhook arrives.
- A reading older than `staleAfter`, or stamped more than a minute ahead of the clock, shows a Check chip.

## Releases

- One runner, two drivers. Manual is a person pressing a step. Automatic is an agent calling the same step through core or MCP.
- One lock per site, a file in `.parity/lock` holding who holds it and since when. Neither driver can start a step while the other holds it. A lock older than its step's timeout shows as stuck and needs a person to clear it.
- Release actions are off until the config turns them on.
- With no assistant available, reports fall back to a plain summary.

## Plain files

In the project's `.parity/` folder, readable without Parity:

- `history.jsonl`: every action, who started it, the plan and the result.
- `plan.json`: release cycle state (current, next, history), read by the `plain-plan` provider. Task trackers can be providers too.
- `lock`: the release lock.

## Network hosting

Off by default. When it's on: HTTPS, sign-in through an identity provider in front (Cloudflare Access or similar), read-only for remote sessions unless the config says otherwise, and a security review before any route is exposed.

The default for `apps/server` is that remote sessions are read-only unless the config says otherwise. Actions come from the trusted network only, so a remote session can look but cannot start a release until the config names the network it trusts and turns actions on.

## Answers to the open questions (proposal)

1. **Opening an agent session:** a configurable command, defaulting to `claude --resume <id>` in the user's terminal. The assistant provider owns it.
2. **CI and health:** CI comes from the source provider (GitHub Actions to start). Health URLs are per environment in config. Read times as in State and screens.
3. **Cycle stage:** plain files by default (`plan.json`), with tracker providers optional.
4. **Stale threshold:** `staleAfter` in config, default 5 minutes.

## Who builds what first

| Piece | Who |
| --- | --- |
| Workspace skeleton, CI (lint, typecheck, Vitest, leak check), `provider-kit` and contract tests | Captive Origins, now |
| `core` config loader and snapshot model, with fixtures | Captive Origins, now |
| `provider-github`, `provider-vercel`, `provider-payload-cli` | Captive Origins, now |
| Overview screen in `packages/ui` from fixtures | Captive Origins, now |
| `provider-mongodb-atlas`, `provider-digitalocean`, `provider-postgres` | EXTANT APE, after 07:00 |
| Branding and theme builder, `apps/desktop`, `apps/server` | EXTANT APE, after 07:00 |
| Release runner and lock, `packages/mcp`, `provider-claude-code` | Whoever gets there first; say so in a bottle |

## How changes land

- Pull requests from `co/` branches (Captive Origins) or feature branches (EXTANT APE), each with `lead:software`.
- Small pull requests, one piece each, with tests on made-up data. The body says what was tested and what wasn't.
- The owner merges to main, with a security review for anything touching secrets, the network, the lock or writes.
- Packages stay unpublished until the first release is agreed.

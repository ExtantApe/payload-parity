# payload-parity

Parity: the pipeline console for Payload. Watch each site move from dev to test to prod, see where environments differ, and release by hand or automatically. Runs on Windows, Mac and Linux, with providers for Vercel, DigitalOcean, MongoDB Atlas and Postgres, and anyone can add more.

**Status:** early. The workspace, `packages/provider-kit`, `packages/core`, `packages/ui` and three providers (`provider-github`, `provider-vercel`, `provider-payload-cli`) exist. All of them are tested on made-up data, and lint, typecheck and build pass locally. Nothing has run against a live account. The plan is in [docs/spec.md](docs/spec.md), the layout in [docs/design.md](docs/design.md) and the decisions in [docs/decisions.md](docs/decisions.md).

## What it does

See [docs/spec.md](docs/spec.md) until more of it is built. What exists today is core (the config, the provider registry and the snapshot of each site) and the provider kit: `defineProvider`, the `Reading` type (a failed read is `unknown` with a reason, never zero), secret references such as `env:NAME`, writes that return a plan before they act, and the contract tests every provider has to pass.

Two limits to know about:

- **Migrations are read only when asked.** A site with a Payload provider shows its migrations only when it sets `readMigrations: true`. Reading them runs `payload migrate:status`, which starts Payload against that site's database on every refresh, and a database adapter may create indexes or change the schema as it connects. The provider sets `PAYLOAD_DROP_DATABASE=false` for that command and leaves `NODE_ENV` to the provider's `env` setting. Turn it on only for a database where that is acceptable.
- **Health checks stay off private addresses.** The Vercel provider's `health` refuses this machine, link-local addresses and private networks, and looks a host name up first to check what it resolves to. The request looks the name up a second time by itself, so a name server that changes its answer in between is not caught.

## Server

A reverse proxy that serves HTTPS and requires sign-in through an identity provider is the only supported way to expose `parity-server`. To bind outside loopback, enable `networkHosting` and set `--allowed-host` and `--public-origin` to match the proxy's public HTTPS origin.

## Build

You need Node 22 or later and pnpm 11. The pnpm version is pinned in `package.json`, so Corepack picks it up.

```sh
pnpm install
pnpm build
```

## Commands

Run these from the repo root. Each one runs in every package that has the script.

- `pnpm lint` runs ESLint.
- `pnpm typecheck` runs the TypeScript compiler without writing files.
- `pnpm test` runs the Vitest tests.
- `pnpm build` compiles each package to its `dist` folder.
- `bash scripts/leak-check.sh` checks for email addresses and committed build output. Run it before you push.

A provider package tests itself by calling `runProviderContract` from `@extantape/parity-provider-kit/contract` in one of its test files, with its provider and recorded fixtures.

## License

MIT. Copyright (c) 2026 EXTANT APE. Parity isn't made by or affiliated with Payload or Figma.

### What this means for you

A plain summary, not the license itself. The LICENSE file is what counts.

- **Anyone, businesses included:** use it, change it, share it or sell it, in open or closed projects, free.
- **The one rule:** keep the copyright notice and the LICENSE text with any copy you share.
- **No warranty:** it comes as is.

# Parity spec

What Parity has to do, from the owner's direction on 2026-12-05. Lines marked **(proposal)** are ideas from EXTANT APE's side that the owner hasn't decided yet. Contributions are welcome on any of it; see the end.

## What it is

Parity: the pipeline console for Payload. It shows each Payload site as it moves from dev to test to prod, tells you where those environments differ, and releases by hand or automatically.

## Where it runs

- On the dev server computer itself, with the source and the local database.
- Windows, Mac and Linux. Tauri 2 with React gives all three from one codebase.
- **Headless mode (proposal):** the same core runs as a small background service with a web UI, for a dev server that has no desktop session.
- It can be hosted securely on a network. Off by default. When it's on: HTTPS only, sign-in required, read-only unless a person on the trusted network says otherwise, and a security review before any route is exposed. The owner's own setup reaches it through Cloudflare Tunnel and Access.

## Services it works with

Each service is a provider (see Providers below). The first set:

| Kind | Providers |
| --- | --- |
| Hosts | Vercel, DigitalOcean (App Platform and Droplets) |
| Databases | MongoDB Atlas, DigitalOcean Managed MongoDB, Postgres (any host, DigitalOcean Managed Postgres included) |
| Source and CI | git, GitHub (branches, pull requests, Actions) |
| Payload | Payload's own CLI: `migrate`, `migrate:status`, `migrate:create`, `generate:types`, `generate:importmap`, `run` |
| Assistant | Claude, optional |

Postgres is supported fully even though EXTANT APE doesn't run it.

### Local dev setups

Parity handles the common ways a local environment is put together, and detects which one it's in:

- Payload and the database both running natively on the machine.
- Payload native, database in Docker.
- Everything in Docker Compose.
- Payload local, database remote (an Atlas or DigitalOcean dev cluster).
- Several sites on one machine, each with its own ports and database.

### Pipelines

Parity drives the tools a project already has and doesn't replace them: Payload's CLI, the project's package scripts, and existing pipeline commands such as Captive Origins'. Any pipeline that runs as commands can be described in a project file, and presets cover the common ones.

### Multi-tenant sites

Complex multi-tenant sites work from the start. Captive Origins is the reference case. Parity understands tenants within one site (Payload's multi-tenant plugin and similar setups), shows per-tenant differences where the data has them, and never releases one tenant's change to another by accident.

## Providers

Anyone can add a service by contributing a provider, much like adding an MCP server.

- A provider is its own npm package with a small manifest: its kind (host, database, source, notifier, assistant), the settings it needs, and what it can do (read status, compare, deploy, migrate, back up).
- The core talks to providers through one typed interface, versioned so older providers keep working.
- **(proposal)** A provider can also be any MCP server that offers the right tools, so services with an MCP server already work without new code.
- Providers never store secrets. They read them from the OS keychain or the host's own environment at the moment they're needed.

## Releases

- An Automatic or Manual switch per site and per environment (D5593).
- Manual shows the release plan first: commits, migrations, environment variable changes, and which tenants they touch. Nothing runs without a yes.
- **(proposal)** Before any migration on test or prod, Parity takes a backup through the database provider, and the release screen offers a restore if the migration fails.

## Automation

- Webhooks in and out. In: a host's deploy events, GitHub pushes and pull requests. Out: release started, finished or failed, and drift found.
- Actions: named, repeatable steps (run migrations, seed test, promote to prod) that a person, a webhook or a schedule can start.
- Claude Code, optional: explain a failed deploy, review a migration before it runs, and summarise what changed between environments. Parity can also generate Claude Code agents tailored to a project's pipeline, for the project to keep in its own repo.
- MCP: Parity offers its own MCP server, so Claude and other assistants can read status and request releases. Releases still need a person's yes.

## Look and branding

- Built on Payload's admin design (layout, spacing, type and components) so it feels at home next to a Payload admin panel. Colours and logo come from the branding config, with a neutral default.
- Set up the way Payload is: a typed `parity.config.ts` with providers added like plugins, in the style of `payload.config.ts`.
- A branding config holds a logo, a name and one or two brand colours. Parity builds light and dark themes from them using colour theory, and checks every pairing against WCAG 2.2 AA contrast.
- Keyboard and screen-reader support throughout.
- It never ships Payload's logo or colours as its own identity. "for Payload" stays at the end of the tagline.

## More ideas (proposals)

- **Drift view:** one table comparing environments side by side: schema, migrations applied, package versions, environment variable names (never values), and collection counts.
- **Plain files:** the project file, release history and audit log are readable JSON or YAML in the project, so they work without Parity.
- **Notifications:** a notifier provider kind for email, Slack or Discord.
- **Dry runs:** every action can be run as a dry run that shows exactly what it would do.

## From Captive Origins' 0.2 design (proposal)

Captive Origins drew a paper design for its own console on 2026-12-05 and shared the general parts. None of it is built.

- **Screens:** Overview first, then preset views. Overview has one column per environment in the preset's order, each showing version and short commit, CI state, last deploy, health ("200 in 120 ms"), and how many changes are waiting for the next environment. Below that, the release plan (one collapsible block per cycle) beside a versions table, newest first. A footer says when the data was read, with a Refresh button.
- **State chips:** OK, Check, Failed and Unknown, each with an icon as well as a colour. A source that can't be read shows Unknown with a one-line reason, never zero or empty.
- **Accessibility:** every region named, one H1, then H2s. Windows from 900 to 1600 px wide, with three-column groups stacking below 1100 px.
- **Release switch:** Automatic and Manual call the same commands and share one lock, so neither can start while the other is mid-step. When no AI is available, reports fall back to a plain summary. In the owner's words: "it needs to have a switch in case AI usage runs out, for example. So it needs to be built where it can do it manually and automatically seamlessly without breaking either side".
- **Read-only by default:** release actions are defined in config and are off until turned on.
- **Presets:** general ones for Vercel, GitHub, Payload with MongoDB, and Claude usage. A company's own preset can stay private, outside this repo.
- **Multi-tenant shape:** where one deploy and one database serve every tenant, migrations and releases run once for all tenants, and per-tenant checks are health and content checks against each tenant's domain. A preset lists environments (name, branch, health URL) and tenants (slug, health path), with domains read from local config, never shipped in the preset.

Open questions from that design: how Parity opens an agent session, where each environment's CI state and health URL come from and how often to read them, whether release-cycle stages live in plain files or a task tracker, and who sets the stale-data threshold (5 minutes proposed).

## Contributing

Pull requests are welcome, providers especially. Captive Origins contributes on `co/` branches pushed to this repo. Each change says what it was tested against.

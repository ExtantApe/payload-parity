# Decisions

Dated decisions for this repo, newest last.

- 2026-12-05: created from the ops starter kit, area `theseus`.
- 2026-12-05: Garfunkel's Console becomes an EXTANT APE app, built fresh in a new repo with no history from Captive Origins. Owner (via Garfunkel D5595): "I think it needs to be an EXTANT APE project, since it's not a plugin." and "The console could be public once we scrub the history of the repo and we can just make it so anyone can use it for their agnostic setup with a few presets, maybe MCP support." Picked "Fresh repo, no history (Recommended)" and "Both" for MCP.
- 2026-12-05: Stack is Tauri + React, with web access through Cloudflare Tunnel and Access, letting in only the owner, read-only away from home, after a security review before the route goes live. Owner (D5596): "Tauri + React, web via Access (Recommended)".
- 2026-12-05: Releases have an Automatic/Manual switch (D5593).
- 2026-12-05: Head of Software leads. Owner, Simon chat: "Head of Software (Recommended)".
- 2026-12-05: Name is Parity, repo `payload-parity`. Owner, Simon chat: "Parity it is" and "payload-parity (Recommended)". Later Payload apps that aren't plugins follow `payload-<name>`. Plugins stay `payload-plugin-<thing>`.
- 2026-12-05: Private until the first-public-push audit and the owner's go. MIT, EXTANT APE, when public. The tagline is still open: the owner asked Head of Brand for a view. Working description: "Parity for Payload: an open source pipeline console for Payload CMS..."
- 2026-12-05: Compatibility. Parity works with Payload's own CLI and with Captive Origins' pipeline tools, and drives them without replacing them. It supports most pipelines agnostically, complex multi-tenant sites like Captive Origins included. Owner, Simon chat: "Need to make sure it's fully compatible with their CLI and also with multi tenant sites that are complex like Captive Origins", then for both CLIs: "Recommended but consider that it needs to agnostically support most pipelines, which includes Captive Origins".
- 2026-12-05: Tagline is "Parity: the pipeline console for Payload". Owner picked Head of Brand's option: "Pipeline console (Recommended)". Keep "for Payload" at the end, and never use Payload's logo or colours.

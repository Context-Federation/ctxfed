# Open core: what is open, what is not

Context Federation is built in three layers.

| Layer | What it covers | Licence |
|---|---|---|
| **The spec** | Data model, MCP surface, brief, conformance fixtures | [CC BY 4.0](https://github.com/Context-Federation/specs/blob/main/LICENSE): implement it anywhere, under any licence |
| **The open core** | This server: storage, spaces, the brief, search, `remember` / `forget`, local mode, self-hosting with OAuth, export and import, client SDKs and CLI | [Apache-2.0](./LICENSE): free for any use, including commercial use, white-labelling and redistribution |
| **The commercial side** | The managed service at contextfederation.dev, plus business features: organisations, SSO / SCIM, admin and audit consoles, policy controls for shared spaces (OQ-12, OQ-13), billing | Proprietary, and kept out of this repository |

The web app has a few generic extension points a product can fill, such as a plan page that appears only when the
server provides `/api/v1/plan`. Core contains no billing logic, plans or limits of its own.

## Why this split

- **Adoption and white-labelling.** A permissive licence lets other products embed the server, rebrand it and ship it. Anyone can self-host it for themselves or their team.
- **What companies pay for** is what they can't easily get from the open core: running it for them (the managed service), and the controls an organisation needs to roll it out (SSO, admin, policy, audit, support).
- **Rule for contributors and for us:** a feature that a single person or a small team needs to use Context Federation well belongs in the open core. A feature that only an organisation's administrators need belongs in the commercial side. When in doubt, it's open.

## White-labelling and trademarks

The Apache licence covers the code, not the name. You may ship this software under your own name and branding. You may not call your product "Context Federation" or use its logo in a way that suggests it is ours or endorsed by us. Saying "built on Context Federation" or "compatible with the Context Federation spec" is fine.

## Contributions

Contributions to the open core are accepted under Apache-2.0 (inbound = outbound), with a Developer Certificate of Origin sign-off on each commit. No copyright assignment.

## Hosted service

Using the managed service is governed by its [Terms of Service](https://contextfederation.dev/terms), not by this licence.

## Contact

Business plans, support and partnership: **hello@contextfederation.dev**.

# Context Federation (ctxfed)

Open-core server for the Context Federation spec (curated context in spaces, for every AI tool, over MCP). Apache-2.0.

## Dev

```bash
npm ci
npm test              # unit, MCP end-to-end, stdio and conformance tests
npm run conformance   # fixture table only
npm run typecheck
```

## Rules

- Clean room: written from the spec only. Never copy code from other implementations.
- `conformance/` is copied from the specs repo (CC BY 4.0); change fixtures there first, then copy.
- No commercial/organisation-only features here (see OPEN-CORE.md).
- No `Co-Authored-By` lines on commits.

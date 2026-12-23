# ctxfed

[![CI](https://github.com/Context-Federation/ctxfed/actions/workflows/ci.yml/badge.svg)](https://github.com/Context-Federation/ctxfed/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/ctxfed)](https://www.npmjs.com/package/ctxfed)
![License](https://img.shields.io/badge/license-Apache--2.0-blue)

**Your AI tools have the memory of a goldfish. Several goldfish, actually, and they don't talk to each other.**

ctxfed gives them one shared memory you own. Tell Claude you hate long answers on Monday; ChatGPT already knows on
Tuesday. Rules, preferences, people, projects, decisions, where things stand: kept in *spaces* (yours, your
family's, your team's) and served to every [MCP](https://modelcontextprotocol.io) tool. Claude, ChatGPT, Claude
Code, Codex and friends.

- 🧠 **One brief, every tool.** A short summary at the start of each conversation, plus search when it needs more.
- ✋ **You're the boss.** Rules an AI wants to add wait for your OK. Secrets get bounced at the door.
- 💬 **A chat library.** Your sessions from Claude Code, Codex, Gemini CLI, ChatGPT and Claude, searchable and
  resumable anywhere. (Secrets scrubbed before they leave your laptop.)
- 🧩 **Shared skills.** Keep `SKILL.md` skills in a space, review every change as a diff, and sync the confirmed ones
  into Claude Code, Codex, Gemini CLI, Copilot, Cursor and OpenCode with `ctxfed skills sync`. Your own local skills
  are never overwritten, and nothing is ever run.
- 📚 **A knowledge library.** Runbooks, READMEs, PDFs, and documents from GitHub, Linear or Twenty CRM, per space:
  searched and cited when needed, never stuffed into the brief.
- 📦 **No lock-in.** It's an [open spec](https://github.com/Context-Federation/specs) and an open file format.
  Download everything you can read, with documents, skills and chats, as one ZIP of plain files. Import your memories,
  people, projects and links anywhere, including into a server you run in a cupboard.

## Try it (30 seconds, Claude Code)

```bash
npm install -g ctxfed
ctxfed connect claude-code --name "Your name"
```

That's it. Claude Code now gets your brief at the start of every session, and remembers what you tell it.
Everything stays in `~/.context-federation` on your machine. `ctxfed doctor` checks the plumbing, `ctxfed help` lists
the everyday commands, and `--help` after any command explains it without running it.

## Want it in claude.ai, ChatGPT, your phone, with your team?

- **Easy mode:** [contextfederation.dev](https://contextfederation.dev): we run it for you. Open beta, with a free plan.
- **Hard-ish mode:** [run your own](./docs/SELF-HOSTING.md) with Docker, about 10 minutes and one domain name.

## Docs

[The guide](./docs/GUIDE.md) (local, hosted, sign-in, chat library) ·
[Self-hosting](./docs/SELF-HOSTING.md) · [Testing](./docs/TESTING.md) · [Database](./docs/DATABASE.md) ·
[Retrieval](./docs/RETRIEVAL.md) · [Changelog](./CHANGELOG.md)

## Hacking on it

```bash
npm ci && npm test     # unit and end-to-end tests, plus the spec's conformance fixtures
```

Pull requests welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) first; it's short, we promise. Found a security hole?
Please tell us quietly: [SECURITY.md](./SECURITY.md).

## License

[Apache-2.0](./LICENSE). Do what you like with the code. The name and logo are ours, though:
[OPEN-CORE.md](./OPEN-CORE.md).

Made with too much coffee and an unreasonable fondness for well-organised context. 🐟

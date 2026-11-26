# Tempo: an AI-native copilot for Google Calendar

Tempo changes how you use your calendar. Instead of dragging blocks around yourself, you tell an AI agent what you need. The agent reads your calendar and your teammates' free/busy, works out a plan, and **proposes** changes. Each proposal shows up on the week grid as a dashed "ghost" block, and nothing changes until you click **Apply**.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the problem framing, design principles, system and sequence diagrams, and the agent tool surface.

## What you need

| Item | Needed for | Where to get it |
|---|---|---|
| **Node.js 22 or newer** | Everything | [nodejs.org](https://nodejs.org). Check with `node -v` |
| **Anthropic API key** (`ANTHROPIC_API_KEY`) | The AI copilot (chat, Fix with AI, event actions) | [console.anthropic.com](https://console.anthropic.com) → API Keys |
| **API credits** on that key's organization | The AI copilot | console.anthropic.com → Plans & Billing. A Claude.ai Pro or Max subscription doesn't include API usage. Without credits, every chat fails with *"Your credit balance is too low"* |
| Google OAuth client ID and secret | Optional: your real Google Calendar instead of demo data | See [Connecting Google Calendar](#connecting-google-calendar) |

You don't need any of the keys to run `npm test` or to look around the demo calendar and its insights panel. Only the AI features need the Anthropic key and credits.

To use fewer credits, add `CLAUDE_MODEL=claude-sonnet-5-5` to `.env`. The default model is `claude-opus-5-5`.

Keep `.env` private: it holds your key. It's listed in `.gitignore`, but if you share this project as a zip or a folder copy, delete `.env` from the copy first.

## Quick start

```bash
cd tempo-ai-calendar
npm install
cp .env.example .env        # then set ANTHROPIC_API_KEY
npm start                   # http://localhost:3000
```

- **Demo mode (default):** a realistic two-week calendar for a Head of Product, with teammates, a customer and an APAC partner, all seeded around today's date. It includes double-bookings, back-to-back chains, meetings with no agenda and a focus-time shortfall to fix. **Reset demo** restores it.
- **Google mode:** connects your real calendar (setup below). The agent, UI and engine stay the same; only the data provider changes.

## Things to try

| Prompt / action | What it shows |
|---|---|
| ☀️ *Brief me on today* | Daily briefing: priorities, prep, conflicts, what to skip |
| *Fix with AI* on a conflict in the insights panel | Moves the right meeting, checking attendees' availability first |
| *Find 45 min with Priya and Rahul next week, afternoons* | Free/busy intersection, then a ranked slot, then a ghost preview, then Apply |
| 🤒 *I'm out tomorrow* | A batch of move and decline proposals with drafted notes, then **Apply all** |
| 🎯 *Protect focus time* | Focus blocks placed in the best gaps to reach the weekly goal |
| *I never take meetings before 10am* | Saved as a preference and respected in later plans |
| Click any event: ✨ Prep me / 🔁 Reschedule / 🤔 Should I go? | AI actions on that one event |

## Connecting Google Calendar

1. In Google Cloud Console, enable the **Google Calendar API**.
2. Create an **OAuth client ID** of type *Web application*, and add `http://localhost:3000/auth/google/callback` as an authorised redirect URI.
3. Configure the OAuth consent screen and add your account as a test user.
4. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`, restart, and click **Connect Google Calendar**.

When you apply a proposal in Google mode, Google sends real invites and updates to attendees (`sendUpdates=all`). Teammate availability comes from Google's `freeBusy` API. The people directory is built from the people you actually meet with.

## Project layout

```
server.js                 Express API, SSE chat endpoint, OAuth routes
src/agent.js              Claude tool-use loop, tools, system prompt
src/engine.js             Deterministic free-slot search and calendar insights
src/state.js              Proposal store (pending → applied/dismissed), preferences, conversation
src/providers/demo.js     Seeded in-memory calendar and teammates' free/busy
src/providers/google.js   Google Calendar REST v3 and OAuth 2.0 with refresh
public/                   Vanilla JS single-page app (no build step)
test/engine.test.js       node:test suite covering the engine and the proposal flow
```

`npm test` runs `test/engine.test.js`, which covers both the engine and the proposal flow. It doesn't need an API key.

## Notes

- Model: `claude-opus-5-5` with adaptive thinking at `medium` effort. You can override it with `CLAUDE_MODEL`. Server-side refusal fallbacks (`fallbacks: "default"`) are turned on, and the server retries without them if the account doesn't support them.
- Single-user local prototype: state lives in memory and times use the server's local timezone.

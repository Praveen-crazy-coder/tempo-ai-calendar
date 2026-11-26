# Tempo — AI-native Calendar Copilot for Google Calendar

> Case: *Reimagine Google Calendar for the business user. Build an AI-native app that manages the user's Google Calendar.*

## 1. Problem framing

A business user's calendar today is a **passive grid**. The user does all the thinking:
finding slots across 4 people's calendars, noticing double-bookings, protecting focus time,
preparing for meetings, rescheduling a whole day when plans change. The calendar *stores*
time; it doesn't *manage* it.

**AI-native shift:** the calendar becomes an **agent that manages time on the user's behalf**,
and the grid becomes the place where the user *reviews and approves* what the agent proposes.

| Today (user does the work)                         | Tempo (agent does the work, user approves)                 |
|----------------------------------------------------|------------------------------------------------------------|
| Open 4 calendars, eyeball free slots               | "30 min with Priya & Rahul next week, not Monday"          |
| Notice conflicts by accident                       | Conflicts, back-to-backs, no-agenda meetings auto-flagged  |
| Rebuild the day manually when sick / travelling    | "I'm out tomorrow" → one batch of move/cancel proposals    |
| Focus time gets eaten by meetings                  | Agent defends focus blocks based on remembered preferences |
| Walk into meetings cold                            | Daily briefing: what matters, what to prep, what to skip   |

### Design principles
1. **Language is the primary interface; the grid is the review surface.**
2. **Human-in-the-loop for every write.** The agent never edits the calendar directly — it
   stages *proposals* that render as ghost blocks on the grid. One click to apply. Trust is the
   adoption bottleneck for calendar AI, because a wrong edit emails other people.
3. **Deterministic where it must be correct, LLM where judgment is needed.** Slot-finding,
   conflict detection and analytics are plain code (exact, testable). The LLM decides *what*
   to do and *why*, and explains it.
4. **Memory of preferences.** "No meetings before 10", "Fridays are for deep work" are stored and
   applied to every future decision.
5. **Works without setup.** Demo mode ships a realistic seeded calendar + teammates; connecting a
   real Google account swaps the data provider, nothing else.

## 2. System architecture

```mermaid
flowchart LR
  subgraph Browser["Browser — single-page app"]
    Grid["Week grid<br/>events + ghost proposals"]
    Chat["Copilot panel<br/>chat · prompt chips"]
    Ins["Insights strip<br/>meeting load · focus · conflicts"]
  end

  subgraph Server["Node.js server (Express)"]
    API["REST + SSE API"]
    Agent["Agent loop<br/>(Claude tool use)"]
    Tools["Tool layer"]
    Engine["Scheduling engine<br/>slots · conflicts · insights"]
    Props["Proposal store<br/>pending → applied / dismissed"]
    Prefs["Preference memory"]
    Prov{{"CalendarProvider interface"}}
    Mock["DemoProvider<br/>seeded week + teammates"]
    GProv["GoogleProvider<br/>Calendar REST API"]
  end

  Claude[("Claude API<br/>claude-opus-5-5")]
  GCal[("Google Calendar API<br/>events · freeBusy")]
  OAuth[("Google OAuth 2.0")]

  Grid & Chat & Ins <--> API
  API --> Agent
  Agent <--> Claude
  Agent --> Tools
  Tools --> Engine & Props & Prefs
  Engine --> Prov
  API -- apply proposal --> Prov
  Prov --> Mock
  Prov --> GProv
  GProv <--> GCal
  API -. connect .-> OAuth
```

### Components

| Component | Responsibility |
|---|---|
| **Week grid** | Renders events, overlaps side-by-side, all-day strip, conflicts in red, **pending proposals as dashed ghost blocks** (create = green ghost, move = ghost at new time + faded original, cancel = struck-through). |
| **Copilot panel** | Chat with the agent, live "what the agent is doing" steps (SSE), proposal cards with Apply / Dismiss / Apply all, one-tap prompt chips. |
| **Insights strip** | Deterministic weekly metrics + flagged issues; each issue has a "Fix with AI" button that sends a pre-written prompt to the agent. |
| **Agent loop** | Manual Claude tool-use loop (adaptive thinking). Streams tool steps to the UI. Keeps conversation per session. |
| **Tool layer** | Read tools (events, free slots, insights, people) run immediately. Write tools only **stage proposals**. |
| **Scheduling engine** | Free-slot search across the user + attendees' free/busy, honoring working hours, lunch, preferences; ranks slots (avoid back-to-back, protect focus). Conflict & load analytics. |
| **Proposal store** | Holds staged changes with before/after snapshots and the agent's reason. Applying calls the provider. Outcomes are reported back to the agent on the next turn. |
| **CalendarProvider** | One interface (`listEvents`, `createEvent`, `updateEvent`, `deleteEvent`, `freeBusy`, `people`). DemoProvider (in-memory) and GoogleProvider (REST + OAuth refresh). |

## 3. Core flow — natural-language scheduling with approval

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant UI as Web app
  participant S as Server / Agent loop
  participant C as Claude
  participant E as Scheduling engine
  participant P as Calendar provider

  U->>UI: "30 min with Priya & Rahul next week, avoid mornings"
  UI->>S: POST /api/chat (SSE)
  S->>C: system + context (now, timezone, prefs) + message + tools
  C-->>S: tool_use: find_people("Priya","Rahul")
  S-->>UI: step: "Looking up Priya, Rahul"
  C-->>S: tool_use: find_free_slots(next week, 30m, attendees, after 12:00)
  S->>E: compute slots
  E->>P: listEvents + freeBusy(attendees)
  P-->>E: busy blocks
  E-->>S: ranked slots
  C-->>S: tool_use: propose_create_event(Tue 14:00–14:30, …, reason)
  S->>S: stage proposal p1 (pending)
  C-->>S: end_turn: "I suggest Tue 2pm — both free, keeps your morning focus."
  S-->>UI: reply + proposals
  UI->>U: ghost block on grid + proposal card
  U->>UI: Apply
  UI->>S: POST /api/proposals/p1/apply
  S->>P: createEvent (Google: invites sent)
  S-->>UI: refreshed events
  Note over S,C: Next turn tells Claude "p1 applied" so it stays in sync
```

## 4. Agent tool surface

| Tool | Kind | What it does |
|---|---|---|
| `get_events(start, end)` | read | Events in range, with ids, attendees, type, agenda present? |
| `find_free_slots(start, end, duration, attendees?, earliest_hour?, latest_hour?, max_results?)` | read | Engine-computed, ranked common free slots |
| `get_insights(start, end)` | read | Meeting hours, focus hours, conflicts, back-to-back chains, no-agenda & after-hours meetings |
| `find_people(query)` | read | Resolve names → emails from the directory / frequent collaborators |
| `get_preferences()` / `remember_preference(text)` | memory | Durable user preferences applied to every plan |
| `propose_create_event(...)` | write → proposal | New meeting / focus block |
| `propose_update_event(event_id, changes, reason)` | write → proposal | Move / rename / edit |
| `propose_cancel_event(event_id, reason, note_to_attendees?)` | write → proposal | Cancel or decline, with a drafted note |

## 5. Key flows the prototype demonstrates

1. **Schedule across people** — natural language → free/busy intersection → ranked slot → ghost preview → apply.
2. **Daily briefing** — today's agenda, what needs prep, conflicts, suggested cuts, focus windows.
3. **Resolve conflicts** — agent reads insights, proposes moves for double-bookings.
4. **"I'm out tomorrow"** — batch of move/cancel proposals with drafted notes; Apply all.
5. **Defend focus time** — "Protect 2h of deep work every day this week" → focus-block proposals in the best gaps.
6. **Meeting hygiene** — flags recurring no-agenda / large meetings and proposes to shorten or decline.
7. **Preference memory** — "I never take meetings before 10" is stored and respected by future plans.

## 6. Tech choices

| Area | Choice | Why |
|---|---|---|
| Frontend | Vanilla JS + CSS, no build step | Fast to run for reviewers: `npm install && npm start` |
| Backend | Node 22 + Express | Small surface; same language as frontend |
| LLM | Claude (`claude-opus-5-5`) via `@anthropic-ai/sdk`, adaptive thinking, tool use | Strong multi-step tool use and planning |
| Calendar | Google Calendar REST v3 + OAuth 2.0 (offline refresh) | Real integration; `freeBusy` for teammates |
| Streaming | Server-Sent Events over `fetch` | Shows agent steps live, so it doesn't feel like a black box |
| Time | Server-local wall-clock times (`YYYY-MM-DDTHH:mm`) + IANA timezone sent to Google | Avoids timezone drift in a single-user local prototype |

## 7. Safety, trust & failure handling
- No silent writes: every mutation is a proposal; Google invites are sent only on Apply.
- Proposals carry the agent's **reason** and a before/after diff.
- Stale proposals: apply re-validates the event still exists; failures are surfaced, not swallowed.
- Agent loop capped (max iterations); tool errors returned to the model as `is_error` results so it can recover.
- OAuth tokens stored locally (`.tokens.json`, git-ignored); minimal scope (`calendar`).

## 8. What's next (beyond the prototype)
- Email/Docs context for meeting prep (pull the linked doc, last thread with attendees).
- Auto-negotiation with external invitees (agent-to-agent scheduling links).
- Team-level analytics for managers (meeting cost, focus-time health).
- Learned preferences from accept/dismiss history instead of only explicit statements.
- Eval suite: scripted calendar scenarios with graded proposals, to tune prompts safely.

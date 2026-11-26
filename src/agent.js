// The calendar agent: a Claude tool-use loop. Read tools run immediately;
// write tools only stage proposals that the user approves in the UI.
import Anthropic from "@anthropic-ai/sdk";
import { state, addProposal, pendingProposals, describeProposal } from "./state.js";
import { findFreeSlots, computeInsights } from "./engine.js";
import { TIMEZONE, human, humanRange, parse, toLocal, minutesBetween } from "./time.js";

const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const MAX_ITERATIONS = 14;
let client = null;
let useFallbacks = true;

export function aiReady() {
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}
const getClient = () => (client ||= new Anthropic());

const SYSTEM = `You are Tempo, an AI chief-of-staff that manages a busy business user's Google Calendar.
Your job is to save them time and protect their attention: schedule meetings, resolve conflicts, defend focus time, prepare them for the day, and keep meetings healthy.

How you work:
- Ground every statement in tool results. Look at the calendar (get_events / get_insights) before giving advice; use find_free_slots before proposing any new time — never guess availability.
- You cannot change the calendar directly. Every change is a proposal (propose_create_event, propose_update_event, propose_cancel_event) that the user reviews as a ghost block on their grid and applies with one click. Give each proposal a short, specific reason. Applied changes send invites/updates to attendees, so be deliberate.
- When a request implies several changes (e.g. "I'm out tomorrow", "free up my afternoon"), stage all of them in one go so the user can "Apply all".
- Respect stored preferences and working hours. When the user states a lasting preference ("no meetings before 10", "Fridays are for deep work"), save it with remember_preference.
- Resolve people with find_people. If a name is ambiguous or unknown, ask rather than invent an email.
- When moving meetings with other people, check their availability by passing their emails to find_free_slots. Prefer moving meetings you organise or focus/personal blocks over meetings others organise; for those, suggest declining with a note instead.
- Decide sensible defaults instead of asking (30 min for a 1:1, 45–60 min for a working session, Google Meet for remote). Ask a clarifying question only when a wrong guess would be costly.
- Never re-propose a change the user dismissed unless asked.

Style: concise and skimmable — a 1-line answer, then short bullets if needed. Use the user's local times like "Tue 2 Dec, 14:00". Don't repeat proposal details at length; the UI shows them as cards. Never show raw event ids to the user.`;

const T = (name, description, properties, required = []) => ({
  name, description, input_schema: { type: "object", properties, required, additionalProperties: false },
});
const time = (d) => ({ type: "string", description: `${d}. Local time "YYYY-MM-DDTHH:mm" (timezone ${TIMEZONE})` });

const TOOLS = [
  T("get_events", "List calendar events in a time range, with ids, attendees, type (meeting/external/focus/personal/ooo), organizer, and whether there is an agenda.",
    { start: time("Range start"), end: time("Range end") }, ["start", "end"]),
  T("find_free_slots", "Find ranked free slots common to the user and optional attendees, within working hours and avoiding lunch. Returns slots with notes like back-to-back warnings.", {
    start: time("Search window start"), end: time("Search window end"),
    duration_minutes: { type: "integer", description: "Meeting length in minutes" },
    attendee_emails: { type: "array", items: { type: "string" }, description: "Other people whose free/busy must also be free" },
    earliest_hour: { type: "number", description: "Optional: don't start before this hour (e.g. 12 for afternoons only)" },
    latest_hour: { type: "number", description: "Optional: must end by this hour" },
    max_results: { type: "integer", description: "Default 5" },
  }, ["start", "end", "duration_minutes"]),
  T("get_insights", "Analytics for a range: meeting hours, focus hours, conflicts, back-to-back chains, meetings outside hours or without agenda, longest free block per day.",
    { start: time("Range start"), end: time("Range end") }, ["start", "end"]),
  T("find_people", "Look up people (name, email, role) in the user's directory / frequent collaborators. Empty query lists everyone.",
    { query: { type: "string" } }, ["query"]),
  T("remember_preference", "Save a durable scheduling preference. Optionally update structured working hours or weekly focus goal.", {
    note: { type: "string", description: "The preference in one sentence" },
    work_start: { type: "string", description: "Optional new workday start HH:mm" },
    work_end: { type: "string", description: "Optional new workday end HH:mm" },
    focus_hours_per_week: { type: "number", description: "Optional new weekly focus-time goal" },
  }, ["note"]),
  T("propose_create_event", "Stage a NEW event (meeting, focus block, personal hold) for the user to approve.", {
    title: { type: "string" }, start: time("Start"), end: time("End"),
    attendee_emails: { type: "array", items: { type: "string" } },
    description: { type: "string", description: "Agenda / notes for the invite" },
    location: { type: "string" },
    type: { type: "string", enum: ["meeting", "external", "focus", "personal"] },
    reason: { type: "string", description: "Why this time / why this event, one sentence" },
  }, ["title", "start", "end", "type", "reason"]),
  T("propose_update_event", "Stage a change to an EXISTING event (move, shorten, rename, add agenda) for the user to approve. Only include fields that change.", {
    event_id: { type: "string" }, title: { type: "string" }, start: time("New start"), end: time("New end"),
    description: { type: "string" }, location: { type: "string" },
    reason: { type: "string" },
  }, ["event_id", "reason"]),
  T("propose_cancel_event", "Stage cancelling (if the user organises it) or declining/removing an existing event, for the user to approve.", {
    event_id: { type: "string" }, reason: { type: "string" },
    note_to_attendees: { type: "string", description: "Short, polite note to send to attendees" },
  }, ["event_id", "reason"]),
];

const compactEvent = (e) => ({
  id: e.id, title: e.title, when: e.allDay ? `${e.start.slice(0, 10)} (all day)` : humanRange(e.start, e.end),
  start: e.start, end: e.end, minutes: e.allDay ? undefined : minutesBetween(e.start, e.end), type: e.type,
  organizer: e.organizer, attendees: e.attendees.map((a) => a.name || a.email),
  agenda: e.description ? e.description.slice(0, 200) : "(none)", recurring: e.recurring || undefined,
  location: e.location || undefined,
});

async function resolveAttendees(emails = []) {
  const people = await state.provider.people();
  return emails.map((email) => {
    const p = people.find((x) => x.email.toLowerCase() === email.toLowerCase());
    return { email, name: p?.name || email.split("@")[0] };
  });
}

function requireTime(v, field) {
  try { return toLocal(parse(v)); } catch { throw new Error(`${field} must be "YYYY-MM-DDTHH:mm", got ${JSON.stringify(v)}`); }
}

const HANDLERS = {
  async get_events({ start, end }) {
    const events = await state.provider.listEvents(requireTime(start, "start"), requireTime(end, "end"));
    return { count: events.length, events: events.map(compactEvent) };
  },
  async find_free_slots(input) {
    const slots = await findFreeSlots(state.provider, state.prefs, {
      ...input, start: requireTime(input.start, "start"), end: requireTime(input.end, "end"),
    });
    return slots.length ? { slots } : { slots: [], hint: "No common free slot. Try a wider window, shorter duration, or fewer required attendees." };
  },
  async get_insights({ start, end }) {
    const s = requireTime(start, "start"); const e = requireTime(end, "end");
    const insights = computeInsights(await state.provider.listEvents(s, e), state.prefs, { start: s, end: e });
    return { ...insights, issues: insights.issues.map(({ prompt, ...rest }) => rest) };
  },
  async find_people({ query }) {
    const q = (query || "").toLowerCase().trim();
    const people = await state.provider.people();
    const hits = q ? people.filter((p) => `${p.name} ${p.email} ${p.role}`.toLowerCase().includes(q)) : people;
    return { people: hits.slice(0, 20) };
  },
  async remember_preference({ note, work_start, work_end, focus_hours_per_week }) {
    if (!state.prefs.notes.includes(note)) state.prefs.notes.push(note);
    if (work_start) state.prefs.workStart = work_start;
    if (work_end) state.prefs.workEnd = work_end;
    if (focus_hours_per_week) state.prefs.focusHoursPerWeek = focus_hours_per_week;
    return { saved: true, preferences: state.prefs };
  },
  async propose_create_event(input) {
    const start = requireTime(input.start, "start"); const end = requireTime(input.end, "end");
    if (parse(end) <= parse(start)) throw new Error("end must be after start");
    const p = addProposal({
      kind: "create", reason: input.reason,
      event: {
        title: input.title, start, end, type: input.type,
        attendees: await resolveAttendees(input.attendee_emails), description: input.description || "",
        location: input.location || "",
      },
    });
    return { staged: p.id, summary: describeProposal(p), note: "Shown to the user for approval; not yet on the calendar." };
  },
  async propose_update_event(input) {
    const before = await state.provider.getEvent(input.event_id);
    if (!before) throw new Error(`No event with id ${input.event_id}`);
    const after = {};
    for (const k of ["title", "description", "location"]) if (input[k] !== undefined) after[k] = input[k];
    if (input.start) after.start = requireTime(input.start, "start");
    if (input.end) after.end = requireTime(input.end, "end");
    if (after.start && !after.end) after.end = toLocal(new Date(parse(after.start).getTime() + (parse(before.end) - parse(before.start))));
    if (after.end && !after.start) after.start = before.start;
    if (after.start && parse(after.end) <= parse(after.start)) throw new Error("end must be after start");
    if (!Object.keys(after).length) throw new Error("No changes given");
    const p = addProposal({ kind: "update", eventId: before.id, before, after, reason: input.reason });
    return { staged: p.id, summary: describeProposal(p) };
  },
  async propose_cancel_event(input) {
    const before = await state.provider.getEvent(input.event_id);
    if (!before) throw new Error(`No event with id ${input.event_id}`);
    const p = addProposal({ kind: "cancel", eventId: before.id, before, reason: input.reason, note: input.note_to_attendees || "" });
    return { staged: p.id, summary: describeProposal(p), organizer: before.organizer };
  },
};

const STEP_LABELS = {
  get_events: (i) => `Reading calendar ${human(i.start).split(",")[0]} → ${human(i.end).split(",")[0]}`,
  find_free_slots: (i) => `Searching ${i.duration_minutes}-min slots${i.attendee_emails?.length ? ` with ${i.attendee_emails.length} attendee(s)` : ""}`,
  get_insights: () => "Analysing meeting load & conflicts",
  find_people: (i) => `Looking up "${i.query || "people"}"`,
  remember_preference: (i) => `Remembering: ${i.note}`,
  propose_create_event: (i) => `Drafting: ${i.title}`,
  propose_update_event: () => "Drafting a change",
  propose_cancel_event: () => "Drafting a cancellation",
};

async function contextBlock(viewStart) {
  const now = new Date();
  const profile = await state.provider.profile();
  const lines = [
    `[Context — not from the user]`,
    `Now: ${now.toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })} (${TIMEZONE}). ISO local: ${toLocal(now)}`,
    `User: ${profile.name} <${profile.email}>${profile.role ? `, ${profile.role}` : ""}. Calendar source: ${profile.mode === "demo" ? "demo calendar" : "Google Calendar"}.`,
    `Working hours ${state.prefs.workStart}–${state.prefs.workEnd}, lunch ${state.prefs.lunch.start}–${state.prefs.lunch.end}, focus goal ${state.prefs.focusHoursPerWeek}h/week.`,
    `Preferences: ${state.prefs.notes.join(" | ") || "none"}`,
  ];
  if (viewStart) lines.push(`The user is looking at the week starting ${human(viewStart).split(",")[0]}.`);
  const pending = pendingProposals();
  if (pending.length) lines.push(`Proposals still awaiting the user: ${pending.map((p) => `${p.id} ${describeProposal(p)}`).join("; ")}`);
  if (state.outbox.length) lines.push(`Since your last reply: ${state.outbox.splice(0).join("; ")}`);
  return lines.join("\n");
}

async function callClaude() {
  const params = {
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
    system: SYSTEM,
    tools: TOOLS,
    messages: state.messages,
  };
  if (useFallbacks) {
    try {
      return await getClient().beta.messages.create({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" });
    } catch (err) {
      if (!(err instanceof Anthropic.BadRequestError && /fallback/i.test(err.message))) throw err;
      useFallbacks = false; // platform/account without server-side fallbacks
    }
  }
  return getClient().messages.create(params);
}

/**
 * Run one user turn through the agent loop.
 * @param {string} text user message
 * @param {{viewStart?: string, onStep?: (s: {label: string, tool: string}) => void}} opts
 */
export async function runAgent(text, { viewStart, onStep = () => {} } = {}) {
  if (!aiReady()) throw new Error("AI is not configured: set ANTHROPIC_API_KEY in .env and restart.");
  const firstProposal = state.nextProposal;
  const checkpoint = state.messages.length;
  state.messages.push({ role: "user", content: [{ type: "text", text: `${await contextBlock(viewStart)}\n\n${text}` }] });

  try {
    for (let i = 0; i < MAX_ITERATIONS; i++) {
      const response = await callClaude();
      state.messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason === "pause_turn") continue;
      if (response.stop_reason === "refusal") {
        return finish("I can't help with that request.", firstProposal);
      }
      const toolUses = response.content.filter((b) => b.type === "tool_use");
      if (response.stop_reason !== "tool_use" || !toolUses.length) {
        const reply = response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
        return finish(reply || "Done.", firstProposal);
      }

      const results = await Promise.all(toolUses.map(async (tu) => {
        onStep({ tool: tu.name, label: STEP_LABELS[tu.name]?.(tu.input || {}) ?? tu.name });
        try {
          const handler = HANDLERS[tu.name];
          if (!handler) throw new Error(`Unknown tool ${tu.name}`);
          const out = await handler(tu.input || {});
          return { type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(out) };
        } catch (err) {
          return { type: "tool_result", tool_use_id: tu.id, content: err.message, is_error: true };
        }
      }));
      state.messages.push({ role: "user", content: results });
    }
    return finish("I hit my step limit on this one — here's what I've staged so far.", firstProposal);
  } catch (err) {
    state.messages.length = checkpoint; // keep history valid for the next turn
    throw err;
  }
}

function finish(reply, firstProposal) {
  const proposals = state.proposals.filter((p) => Number(p.id.slice(1)) >= firstProposal);
  return { reply, proposals };
}

export { TOOLS, HANDLERS };

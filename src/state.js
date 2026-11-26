// App state: active calendar provider, preference memory, proposal store, and conversation.
import { DemoProvider } from "./providers/demo.js";
import { humanRange } from "./time.js";

export const state = {
  provider: new DemoProvider(),
  prefs: {
    workStart: "09:00",
    workEnd: "18:00",
    lunch: { start: "12:30", end: "13:30" },
    focusHoursPerWeek: 8,
    notes: ["Prefers meetings in the afternoon; mornings are best for deep work."],
  },
  proposals: [],
  outbox: [], // proposal outcomes to report to the agent on its next turn
  messages: [], // Claude conversation history
  nextProposal: 1,
};

export function resetConversation() {
  state.messages = [];
  state.outbox = [];
  state.proposals = state.proposals.filter((p) => p.status !== "pending");
}

export function setProvider(provider) {
  state.provider = provider;
  state.proposals = [];
  resetConversation();
}

export function addProposal(p) {
  const proposal = { id: `p${state.nextProposal++}`, status: "pending", createdAt: Date.now(), ...p };
  state.proposals.push(proposal);
  return proposal;
}

export const pendingProposals = () => state.proposals.filter((p) => p.status === "pending");

export function describeProposal(p) {
  if (p.kind === "create") return `create "${p.event.title}" ${humanRange(p.event.start, p.event.end)}`;
  if (p.kind === "update") {
    const t = p.after.start ? ` → ${humanRange(p.after.start, p.after.end || p.before.end)}` : "";
    return `update "${p.before.title}"${t}`;
  }
  return `cancel "${p.before.title}" (${humanRange(p.before.start, p.before.end)})`;
}

export async function applyProposal(id) {
  const p = state.proposals.find((x) => x.id === id);
  if (!p) throw new Error(`Unknown proposal ${id}`);
  if (p.status !== "pending") throw new Error(`Proposal ${id} is already ${p.status}`);
  const { provider } = state;
  try {
    if (p.kind === "create") {
      p.result = await provider.createEvent(p.event);
    } else {
      const current = await provider.getEvent(p.eventId);
      if (!current) throw new Error(`"${p.before.title}" no longer exists`);
      if (p.kind === "update") p.result = await provider.updateEvent(p.eventId, p.after);
      else await provider.deleteEvent(p.eventId);
    }
    p.status = "applied";
    state.outbox.push(`${p.id} APPLIED by user: ${describeProposal(p)}${p.result?.id ? ` (event id ${p.result.id})` : ""}`);
  } catch (err) {
    p.status = "failed";
    p.error = err.message;
    state.outbox.push(`${p.id} FAILED to apply: ${describeProposal(p)} — ${err.message}`);
    throw err;
  }
  return p;
}

export function dismissProposal(id) {
  const p = state.proposals.find((x) => x.id === id);
  if (!p || p.status !== "pending") return null;
  p.status = "dismissed";
  state.outbox.push(`${p.id} DISMISSED by user: ${describeProposal(p)}`);
  return p;
}

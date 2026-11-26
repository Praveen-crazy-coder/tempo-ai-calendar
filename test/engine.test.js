import { test } from "node:test";
import assert from "node:assert/strict";
import { DemoProvider } from "../src/providers/demo.js";
import { findFreeSlots, computeInsights } from "../src/engine.js";
import { HANDLERS } from "../src/agent.js";
import { state, applyProposal, dismissProposal, setProvider } from "../src/state.js";
import { addDays, overlaps, startOfWeek, toLocal } from "../src/time.js";

const prefs = { workStart: "09:00", workEnd: "18:00", lunch: { start: "12:30", end: "13:30" }, focusHoursPerWeek: 8, notes: [] };
const monday = startOfWeek(new Date());
const nextMon = addDays(monday, 7);

test("free slots avoid the user's and attendees' busy time, lunch and off-hours", async () => {
  const p = new DemoProvider();
  const attendees = ["priya@northwind.io", "rahul@northwind.io"];
  const slots = await findFreeSlots(p, prefs, {
    start: toLocal(nextMon), end: toLocal(addDays(nextMon, 5)), duration_minutes: 45, attendee_emails: attendees, max_results: 8, now: monday,
  });
  assert.ok(slots.length > 0);
  const mine = await p.listEvents(toLocal(nextMon), toLocal(addDays(nextMon, 5)));
  const theirs = await p.freeBusy(attendees, toLocal(nextMon), toLocal(addDays(nextMon, 5)));
  for (const s of slots) {
    assert.ok(!mine.some((e) => overlaps(s.start, s.end, e.start, e.end)), `clashes with own event at ${s.label}`);
    for (const blocks of Object.values(theirs)) assert.ok(!blocks.some((b) => overlaps(s.start, s.end, b.start, b.end)));
    const h = new Date(s.start).getHours();
    assert.ok(h >= 9 && new Date(s.end).getHours() * 60 + new Date(s.end).getMinutes() <= 18 * 60);
    assert.ok(!overlaps(s.start, s.end, `${s.start.slice(0, 10)}T12:30`, `${s.start.slice(0, 10)}T13:30`));
  }
});

test("earliest_hour restricts to afternoons", async () => {
  const slots = await findFreeSlots(new DemoProvider(), prefs, {
    start: toLocal(nextMon), end: toLocal(addDays(nextMon, 5)), duration_minutes: 30, earliest_hour: 14, now: monday,
  });
  assert.ok(slots.every((s) => new Date(s.start).getHours() >= 14));
});

test("insights flag seeded conflicts, back-to-backs and missing agendas", async () => {
  const p = new DemoProvider();
  const range = { start: toLocal(monday), end: toLocal(addDays(monday, 7)) };
  const ins = computeInsights(await p.listEvents(range.start, range.end), prefs, range);
  assert.ok(ins.totals.conflicts >= 2);
  const kinds = new Set(ins.issues.map((i) => i.kind));
  for (const k of ["conflict", "back_to_back", "no_agenda"]) assert.ok(kinds.has(k), `missing ${k}`);
  assert.ok(ins.issues.every((i) => i.prompt));
});

test("write tools only stage proposals; applying changes the calendar", async () => {
  setProvider(new DemoProvider());
  const start = toLocal(new Date(nextMon.getTime() + 15 * 3600000));
  const end = toLocal(new Date(nextMon.getTime() + 15.5 * 3600000));
  const before = (await state.provider.listEvents(toLocal(nextMon), toLocal(addDays(nextMon, 1)))).length;

  const r = await HANDLERS.propose_create_event({ title: "SSO sync", start, end, type: "meeting", attendee_emails: ["priya@northwind.io"], reason: "test" });
  assert.equal((await state.provider.listEvents(toLocal(nextMon), toLocal(addDays(nextMon, 1)))).length, before, "nothing written before approval");
  const prop = state.proposals.find((x) => x.id === r.staged);
  assert.equal(prop.event.attendees[0].name, "Priya Shah");

  await applyProposal(r.staged);
  assert.equal((await state.provider.listEvents(toLocal(nextMon), toLocal(addDays(nextMon, 1)))).length, before + 1);
  assert.match(state.outbox.at(-1), /APPLIED/);
});

test("update keeps duration when only start is given; cancel + dismiss flow", async () => {
  setProvider(new DemoProvider());
  const [ev] = await state.provider.listEvents(toLocal(nextMon), toLocal(addDays(nextMon, 1)));
  const dur = new Date(ev.end) - new Date(ev.start);
  const newStart = toLocal(new Date(nextMon.getTime() + 16 * 3600000));
  const u = await HANDLERS.propose_update_event({ event_id: ev.id, start: newStart, reason: "test" });
  const up = state.proposals.find((x) => x.id === u.staged);
  assert.equal(new Date(up.after.end) - new Date(up.after.start), dur);

  const c = await HANDLERS.propose_cancel_event({ event_id: ev.id, reason: "test" });
  dismissProposal(c.staged);
  assert.equal(state.proposals.find((x) => x.id === c.staged).status, "dismissed");
  await applyProposal(u.staged);
  assert.equal((await state.provider.getEvent(ev.id)).start, newStart);
});

test("tool input validation errors are thrown (returned to the model as is_error)", async () => {
  await assert.rejects(HANDLERS.propose_create_event({ title: "x", start: "tomorrow", end: "later", type: "focus", reason: "r" }), /YYYY-MM-DD/);
  await assert.rejects(HANDLERS.propose_update_event({ event_id: "nope", reason: "r", title: "y" }), /No event/);
});

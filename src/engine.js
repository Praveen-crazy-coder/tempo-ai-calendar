// Deterministic scheduling engine: free-slot search and calendar analytics.
// Kept out of the LLM on purpose — these answers must be exact.
import {
  addDays, addMinutes, hhmm, human, isWeekend, minutesBetween, ms, overlaps, parse, startOfDay, toDateKey, toLocal,
} from "./time.js";

const isMeeting = (e) => !e.allDay && e.attendees?.length > 0 && e.type !== "focus" && e.type !== "personal";
const atHour = (day, hour) => {
  const d = startOfDay(day);
  d.setHours(Math.floor(hour), Math.round((hour % 1) * 60), 0, 0);
  return d;
};
const hoursOf = (time) => {
  const [h, m] = time.split(":").map(Number);
  return h + m / 60;
};

/**
 * Find common free slots for the user + attendees, ranked.
 * @returns {Promise<Array<{start,end,label,notes:string[]}>>}
 */
export async function findFreeSlots(provider, prefs, {
  start, end, duration_minutes, attendee_emails = [], earliest_hour, latest_hour,
  max_results = 5, include_weekends = false, now = new Date(),
}) {
  const duration = Math.max(5, Math.round(duration_minutes || 30));
  let from = parse(start);
  const until = parse(end);
  const nowRounded = new Date(Math.ceil(now.getTime() / (15 * 60000)) * 15 * 60000);
  if (from < nowRounded) from = nowRounded;
  if (from >= until) return [];

  const myEvents = (await provider.listEvents(toLocal(addDays(from, -1)), toLocal(addDays(until, 1)))).filter((e) => !e.allDay);
  const others = attendee_emails.length ? await provider.freeBusy(attendee_emails, toLocal(from), toLocal(until)) : {};
  const busy = [
    ...myEvents.map((e) => ({ start: e.start, end: e.end, who: "you", title: e.title, meeting: isMeeting(e) })),
    ...Object.entries(others).flatMap(([email, blocks]) => blocks.map((b) => ({ ...b, who: email }))),
  ];

  const workStart = Math.max(hoursOf(prefs.workStart), earliest_hour ?? 0);
  const workEnd = Math.min(hoursOf(prefs.workEnd), latest_hour ?? 24);
  const candidates = [];

  for (let day = startOfDay(from); day < until; day = addDays(day, 1)) {
    if (!include_weekends && isWeekend(day)) continue;
    const dayBusy = [...busy];
    if (prefs.lunch) dayBusy.push({ start: toLocal(atHour(day, hoursOf(prefs.lunch.start))), end: toLocal(atHour(day, hoursOf(prefs.lunch.end))), who: "lunch" });
    const windowStart = atHour(day, workStart);
    const windowEnd = atHour(day, workEnd);

    for (let s = windowStart; addMinutes(s, duration) <= windowEnd; s = addMinutes(s, 15)) {
      const e = addMinutes(s, duration);
      if (s < from || e > until) continue;
      if (dayBusy.some((b) => overlaps(s, e, b.start, b.end))) continue;

      const notes = [];
      let score = 100;
      const before = myEvents.find((x) => isMeeting(x) && ms(x.end) === s.getTime());
      const after = myEvents.find((x) => isMeeting(x) && ms(x.start) === e.getTime());
      if (before) { score -= 12; notes.push(`back-to-back after "${before.title}"`); }
      if (after) { score -= 12; notes.push(`back-to-back before "${after.title}"`); }
      if (s.getMinutes() % 30 === 0) score += 4;
      const dayMeetingMin = myEvents.filter((x) => isMeeting(x) && toDateKey(x.start) === toDateKey(day))
        .reduce((sum, x) => sum + minutesBetween(x.start, x.end), 0);
      if (dayMeetingMin >= 300) { score -= 10; notes.push(`day already has ${(dayMeetingMin / 60).toFixed(1)}h of meetings`); }
      score -= Math.floor((day - startOfDay(from)) / 86400000) * 1.5; // mild preference for sooner
      candidates.push({ start: toLocal(s), end: toLocal(e), score, notes, day: toDateKey(day) });
    }
  }

  // Diversity: at most 2 slots per day, not overlapping each other.
  candidates.sort((a, b) => b.score - a.score || ms(a.start) - ms(b.start));
  const picked = [];
  const perDay = {};
  for (const c of candidates) {
    if ((perDay[c.day] || 0) >= 2) continue;
    if (picked.some((p) => overlaps(p.start, p.end, c.start, c.end))) continue;
    picked.push(c);
    perDay[c.day] = (perDay[c.day] || 0) + 1;
    if (picked.length >= max_results) break;
  }
  return picked
    .sort((a, b) => ms(a.start) - ms(b.start))
    .map(({ start: s, end: e, notes }) => ({ start: s, end: e, label: `${human(s)}–${hhmm(e)}`, notes }));
}

/** Weekly analytics + actionable issues (each issue carries a prompt the copilot can act on). */
export function computeInsights(events, prefs, { start, end }) {
  const timed = events.filter((e) => !e.allDay && overlaps(e.start, e.end, start, end));
  const meetings = timed.filter(isMeeting);
  const sumH = (list) => list.reduce((s, e) => s + minutesBetween(e.start, e.end), 0) / 60;
  const workStart = hoursOf(prefs.workStart);
  const workEnd = hoursOf(prefs.workEnd);

  // Conflicts
  const conflicts = [];
  const sorted = [...timed].sort((a, b) => ms(a.start) - ms(b.start));
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length && ms(sorted[j].start) < ms(sorted[i].end); j++) {
      if (sorted[i].type === "personal" && sorted[j].type === "personal") continue;
      conflicts.push([sorted[i], sorted[j]]);
    }
  }

  // Per-day stats, back-to-back chains, longest free block
  const days = [];
  const backToBack = [];
  for (let day = startOfDay(start); day < parse(end); day = addDays(day, 1)) {
    if (isWeekend(day)) continue;
    const key = toDateKey(day);
    const dayEvents = sorted.filter((e) => toDateKey(e.start) === key);
    const dayMeetings = dayEvents.filter(isMeeting);

    let chain = [];
    const flush = () => { if (chain.length >= 3) backToBack.push(chain); chain = []; };
    for (const m of dayMeetings) {
      const last = chain[chain.length - 1];
      if (last && ms(m.start) - ms(last.end) <= 5 * 60000) chain.push(m);
      else { flush(); chain = [m]; }
    }
    flush();

    let cursor = atHour(day, workStart).getTime();
    const dayEnd = atHour(day, workEnd).getTime();
    let longest = 0;
    for (const e of dayEvents) {
      const s = Math.max(ms(e.start), cursor);
      if (s > cursor && s <= dayEnd) longest = Math.max(longest, s - cursor);
      cursor = Math.max(cursor, Math.min(ms(e.end), dayEnd));
    }
    if (dayEnd > cursor) longest = Math.max(longest, dayEnd - cursor);
    days.push({
      date: key,
      meetingHours: +sumH(dayMeetings).toFixed(1),
      focusHours: +sumH(dayEvents.filter((e) => e.type === "focus")).toFixed(1),
      longestFreeBlockMin: Math.round(longest / 60000),
    });
  }

  const uniqueBy = (list, keyFn) => [...new Map(list.map((x) => [keyFn(x), x])).values()];
  const noAgenda = uniqueBy(meetings.filter((m) => !m.description?.trim()), (m) => m.title);
  const large = uniqueBy(meetings.filter((m) => m.attendees.length >= 5), (m) => m.title);
  const afterHours = meetings.filter((m) => {
    const s = parse(m.start); const e = parse(m.end);
    return s.getHours() + s.getMinutes() / 60 < workStart || e.getHours() + e.getMinutes() / 60 > workEnd;
  });

  const issues = [];
  for (const [a, b] of conflicts) {
    issues.push({
      kind: "conflict", severity: "high",
      title: `Double-booked: ${a.title} × ${b.title}`,
      detail: `${human(b.start)} — overlaps "${a.title}" (${hhmm(a.start)}–${hhmm(a.end)})`,
      eventIds: [a.id, b.id],
      prompt: `Resolve the conflict between "${a.title}" and "${b.title}" on ${human(a.start)}. Check attendees' availability and propose the least disruptive fix.`,
    });
  }
  for (const chain of backToBack) {
    issues.push({
      kind: "back_to_back", severity: "medium",
      title: `${chain.length} back-to-back meetings`,
      detail: `${human(chain[0].start)}–${hhmm(chain[chain.length - 1].end)}: ${chain.map((c) => c.title).join(" → ")}`,
      eventIds: chain.map((c) => c.id),
      prompt: `On ${human(chain[0].start).split(",")[0]} I have ${chain.length} meetings back-to-back (${chain.map((c) => c.title).join(", ")}). Propose changes to create breathing room without hurting anything important.`,
    });
  }
  for (const m of afterHours) {
    issues.push({
      kind: "after_hours", severity: "medium",
      title: `Outside working hours: ${m.title}`,
      detail: `${human(m.start)}–${hhmm(m.end)}`,
      eventIds: [m.id],
      prompt: `"${m.title}" on ${human(m.start)} is outside my working hours. Can it move into working hours for all attendees? Propose the best option.`,
    });
  }
  if (noAgenda.length) {
    issues.push({
      kind: "no_agenda", severity: "low",
      title: `${noAgenda.length} meeting${noAgenda.length > 1 ? "s" : ""} with no agenda`,
      detail: noAgenda.map((m) => m.title).join(", "),
      eventIds: noAgenda.map((m) => m.id),
      prompt: `These meetings have no agenda: ${noAgenda.map((m) => `"${m.title}"`).join(", ")}. For each, recommend keep / shorten / decline, and propose agenda text for the ones I keep.`,
    });
  }
  const totalFocus = sumH(timed.filter((e) => e.type === "focus"));
  if (totalFocus < prefs.focusHoursPerWeek) {
    issues.push({
      kind: "low_focus", severity: "medium",
      title: `Only ${totalFocus.toFixed(1)}h focus time (goal ${prefs.focusHoursPerWeek}h)`,
      detail: `Longest free block per day: ${days.map((d) => `${parse(d.date).toLocaleDateString("en-GB", { weekday: "short" })} ${Math.floor(d.longestFreeBlockMin / 60)}h${String(d.longestFreeBlockMin % 60).padStart(2, "0")}`).join(", ")}`,
      eventIds: [],
      prompt: `I'm short of my ${prefs.focusHoursPerWeek}h focus-time goal this week. Find the best remaining gaps and propose focus blocks to close the gap.`,
    });
  }

  return {
    range: { start, end },
    totals: {
      meetingHours: +sumH(meetings).toFixed(1),
      meetings: meetings.length,
      focusHours: +totalFocus.toFixed(1),
      conflicts: conflicts.length,
      largeMeetings: large.map((m) => m.title),
    },
    days,
    issues,
  };
}

export { isMeeting };

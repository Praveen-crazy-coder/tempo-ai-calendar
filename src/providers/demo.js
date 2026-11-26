// In-memory calendar with a realistic, seeded two-week schedule for a business user,
// plus teammates whose free/busy the scheduling engine can query.
import { randomUUID } from "node:crypto";
import { addDays, addMinutes, overlaps, startOfWeek, toLocal, parse, ms } from "../time.js";

const DOMAIN = "northwind.io";
export const DEMO_PEOPLE = [
  { name: "Priya Shah", email: `priya@${DOMAIN}`, role: "Senior PM" },
  { name: "Rahul Mehta", email: `rahul@${DOMAIN}`, role: "Engineering Lead" },
  { name: "Ananya Iyer", email: `ananya@${DOMAIN}`, role: "Design Lead" },
  { name: "Sara Lopez", email: `sara@${DOMAIN}`, role: "CEO" },
  { name: "Vikram Rao", email: `vikram@${DOMAIN}`, role: "Head of Sales" },
  { name: "Daniel Kim", email: "daniel@acmecorp.com", role: "VP Ops, Acme Corp (customer)" },
  { name: "Mei Tan", email: "mei@globex.sg", role: "Partner, Globex APAC" },
];
const P = Object.fromEntries(DEMO_PEOPLE.map((p) => [p.name.split(" ")[0].toLowerCase(), p]));
const ME = { name: "Alex Morgan", email: `alex@${DOMAIN}`, role: "Head of Product" };

function at(monday, dayOffset, time) {
  const [h, m] = time.split(":").map(Number);
  const d = addDays(monday, dayOffset);
  d.setHours(h, m, 0, 0);
  return d;
}

function seed(now) {
  const mon = startOfWeek(now);
  const events = [];
  const ev = (day, time, minutes, title, opts = {}) => {
    const start = at(mon, day, time);
    events.push({
      id: randomUUID().slice(0, 8),
      title,
      start: toLocal(start),
      end: toLocal(addMinutes(start, minutes)),
      attendees: (opts.with || []).map((k) => P[k]).map(({ name, email }) => ({ name, email })),
      description: opts.desc || "",
      location: opts.location || (opts.with?.length ? "Google Meet" : ""),
      type: opts.type || (opts.with?.length ? "meeting" : "personal"),
      recurring: !!opts.recurring,
      organizer: opts.organizer || "me",
      allDay: false,
    });
  };

  for (const week of [0, 7]) {
    for (let d = 0; d < 5; d++) {
      ev(week + d, "09:30", 15, "Daily stand-up", { with: ["priya", "rahul", "ananya"], recurring: true, desc: "Blockers only. 15 min hard stop." });
    }
    ev(week + 1, "11:00", 60, "Weekly product sync", { with: ["priya", "rahul", "ananya", "vikram", "sara"], recurring: true, organizer: "Vikram Rao" });
    ev(week + 0, "14:00", 30, "1:1 Priya / Alex", { with: ["priya"], recurring: true, desc: "Running doc: roadmap risks, hiring, career." });
    ev(week + 3, "17:00", 30, "1:1 Rahul / Alex", { with: ["rahul"], recurring: true });
    ev(week + 4, "16:30", 30, "Weekly planning (solo)", { type: "focus", recurring: true, desc: "Review next week, prep agendas." });
  }

  // This week
  ev(0, "10:00", 90, "Deep work: Q1 roadmap draft", { type: "focus" });
  ev(0, "16:00", 60, "Pricing experiment readout", { with: ["vikram", "priya"], desc: "Results of the 3-tier pricing A/B test. Pre-read in Drive." });
  ev(1, "14:00", 45, "Design critique: onboarding v2", { with: ["ananya", "priya"], desc: "Figma link in invite. Decide on empty-state copy." });
  ev(2, "10:00", 60, "Customer QBR: Acme Corp", { with: ["daniel", "vikram"], type: "external", desc: "Renewal due Jan. Daniel raised SSO and audit-log asks." });
  ev(2, "12:30", 60, "Lunch", { type: "personal" });
  ev(2, "15:00", 60, "Hiring sync", { with: ["sara", "rahul"] });
  ev(2, "15:30", 45, "Interview: Senior PM candidate", { with: ["priya"], desc: "Product sense round. Scorecard in Ashby." });
  ev(3, "10:00", 45, "Roadmap review with CEO", { with: ["sara"], desc: "Bring Q1 bets and resourcing ask." });
  ev(3, "10:45", 45, "Eng/Product prioritisation", { with: ["rahul", "priya"] });
  ev(3, "11:30", 60, "Sales pipeline review", { with: ["vikram"], organizer: "Vikram Rao" });
  ev(3, "12:30", 30, "Vendor demo: analytics tool", { with: [], type: "external", organizer: "Vendor", desc: "" });
  ev(3, "14:00", 60, "Design sprint planning", { with: ["ananya", "rahul"] });
  ev(3, "15:00", 60, "Board deck sync", { with: ["sara", "vikram"], desc: "Slides 4-9 owned by product." });
  ev(3, "15:30", 30, "Quick chat: pricing page copy", { with: ["vikram"] });
  ev(4, "09:00", 30, "Gym", { type: "personal" });
  ev(4, "10:00", 120, "Deep work: PRD for SSO", { type: "focus" });
  ev(4, "14:00", 60, "All-hands", { with: ["sara", "priya", "rahul", "ananya", "vikram"], organizer: "Sara Lopez", desc: "Company update + Q4 wins." });

  // Next week
  ev(7, "10:00", 180, "Q1 planning offsite", { with: ["sara", "priya", "rahul", "ananya", "vikram"], location: "Board room", desc: "Agenda: bets, metrics, staffing." });
  ev(8, "13:00", 60, "Acme SSO scoping", { with: ["daniel", "rahul"], type: "external" });
  ev(8, "13:30", 30, "Candidate debrief", { with: ["priya", "sara"] });
  ev(9, "09:00", 60, "Board prep", { with: ["sara"] });
  ev(9, "19:30", 45, "APAC partner call: Globex", { with: ["mei", "vikram"], type: "external", desc: "Distribution deal terms." });
  ev(10, "11:00", 60, "Monthly metrics review", { with: ["sara", "vikram", "priya"], recurring: true });
  ev(11, "10:00", 60, "Team retro", { with: ["priya", "rahul", "ananya"] });

  // Teammates' private busy blocks (only free/busy is visible to the user, like Google's freeBusy)
  const busy = {};
  const block = (who, day, time, minutes) => {
    const start = at(mon, day, time);
    (busy[P[who].email] ||= []).push({ start: toLocal(start), end: toLocal(addMinutes(start, minutes)) });
  };
  for (const week of [0, 7]) {
    for (let d = 0; d < 5; d++) {
      block("priya", week + d, "12:30", 60);
      block("rahul", week + d, "13:00", 45);
      block("sara", week + d, "08:30", 90);
      block("daniel", week + d, "09:00", 120); // Acme is busy most mornings
    }
    block("priya", week + 1, "15:00", 120);
    block("rahul", week + 2, "10:00", 120);
    block("rahul", week + 4, "15:00", 120);
    block("ananya", week + 3, "13:00", 180);
    block("sara", week + 2, "13:00", 240);
    block("vikram", week + 1, "09:00", 120);
    block("mei", week + 0, "06:00", 600); // Mei is in Singapore: busy most of the IST working day
    block("mei", week + 1, "06:00", 600);
    block("mei", week + 2, "06:00", 600);
    block("mei", week + 3, "06:00", 600);
    block("mei", week + 4, "06:00", 600);
  }
  return { events, busy };
}

export class DemoProvider {
  constructor(now = new Date()) {
    this.mode = "demo";
    const { events, busy } = seed(now);
    this.events = events;
    this.busy = busy;
  }

  async profile() {
    return { ...ME, mode: this.mode };
  }

  async listEvents(start, end) {
    return this.events
      .filter((e) => overlaps(e.start, e.end, start, end))
      .sort((a, b) => ms(a.start) - ms(b.start))
      .map((e) => structuredClone(e));
  }

  async getEvent(id) {
    const e = this.events.find((x) => x.id === id);
    return e ? structuredClone(e) : null;
  }

  async createEvent(input) {
    const event = {
      id: randomUUID().slice(0, 8),
      title: input.title,
      start: toLocal(parse(input.start)),
      end: toLocal(parse(input.end)),
      attendees: input.attendees || [],
      description: input.description || "",
      location: input.location || (input.attendees?.length ? "Google Meet" : ""),
      type: input.type || (input.attendees?.length ? "meeting" : "focus"),
      recurring: false,
      organizer: "me",
      allDay: false,
    };
    this.events.push(event);
    return structuredClone(event);
  }

  async updateEvent(id, changes) {
    const e = this.events.find((x) => x.id === id);
    if (!e) throw new Error(`Event ${id} no longer exists`);
    for (const k of ["title", "description", "location", "attendees", "type"]) if (changes[k] !== undefined) e[k] = changes[k];
    if (changes.start) e.start = toLocal(parse(changes.start));
    if (changes.end) e.end = toLocal(parse(changes.end));
    return structuredClone(e);
  }

  async deleteEvent(id) {
    const i = this.events.findIndex((x) => x.id === id);
    if (i === -1) throw new Error(`Event ${id} no longer exists`);
    this.events.splice(i, 1);
  }

  /** Busy blocks per email (teammates only; the user's own busy comes from listEvents). */
  async freeBusy(emails, start, end) {
    const out = {};
    for (const email of emails) {
      out[email] = (this.busy[email] || []).filter((b) => overlaps(b.start, b.end, start, end));
    }
    return out;
  }

  async people() {
    return DEMO_PEOPLE;
  }
}

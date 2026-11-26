// Google Calendar provider: OAuth 2.0 (offline access + refresh) and Calendar REST v3.
import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { TIMEZONE, addDays, parse, toLocal } from "../time.js";

const TOKEN_FILE = new URL("../../.tokens.json", import.meta.url);
const SCOPES = ["openid", "email", "profile", "https://www.googleapis.com/auth/calendar"];
const API = "https://www.googleapis.com/calendar/v3";

export const googleConfigured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const redirectUri = () => `${process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`}/auth/google/callback`;

export function authUrl(state) {
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

async function tokenRequest(params) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, ...params }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Google token error: ${body.error_description || body.error}`);
  return { ...body, expires_at: Date.now() + (body.expires_in - 60) * 1000 };
}

export async function exchangeCode(code) {
  const tokens = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri() });
  writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  return tokens;
}

export function loadTokens() {
  try { return existsSync(TOKEN_FILE) ? JSON.parse(readFileSync(TOKEN_FILE, "utf8")) : null; } catch { return null; }
}

export function clearTokens() {
  rmSync(TOKEN_FILE, { force: true });
}

function classify(item, myEmail) {
  if (item.eventType === "focusTime" || /focus|deep work/i.test(item.summary || "")) return "focus";
  if (item.eventType === "outOfOffice") return "ooo";
  const others = (item.attendees || []).filter((a) => !a.self);
  if (!others.length) return "personal";
  const domain = myEmail.split("@")[1];
  return others.some((a) => a.email && !a.email.endsWith(`@${domain}`) && !a.resource) ? "external" : "meeting";
}

export class GoogleProvider {
  constructor(tokens) {
    this.mode = "google";
    this.tokens = tokens;
    this.me = null;
  }

  async token() {
    if (Date.now() >= this.tokens.expires_at) {
      const fresh = await tokenRequest({ refresh_token: this.tokens.refresh_token, grant_type: "refresh_token" });
      this.tokens = { ...this.tokens, ...fresh };
      writeFileSync(TOKEN_FILE, JSON.stringify(this.tokens, null, 2), { mode: 0o600 });
    }
    return this.tokens.access_token;
  }

  async call(path, { method = "GET", body, base = API } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${await this.token()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Google Calendar ${method} ${path.split("?")[0]} failed: ${json.error?.message || res.status}`);
    return json;
  }

  async profile() {
    if (!this.me) {
      const u = await this.call("", { base: "https://www.googleapis.com/oauth2/v3/userinfo" });
      this.me = { name: u.name || u.email, email: u.email, role: "", mode: this.mode };
    }
    return this.me;
  }

  map(item) {
    const allDay = !!item.start?.date;
    return {
      id: item.id,
      title: item.summary || "(no title)",
      start: allDay ? `${item.start.date}T00:00` : toLocal(item.start.dateTime),
      end: allDay ? `${item.end.date}T00:00` : toLocal(item.end.dateTime),
      attendees: (item.attendees || []).filter((a) => !a.self && !a.resource)
        .map((a) => ({ name: a.displayName || a.email.split("@")[0], email: a.email, response: a.responseStatus })),
      description: (item.description || "").replace(/<[^>]+>/g, " ").slice(0, 600),
      location: item.location || (item.hangoutLink ? "Google Meet" : ""),
      type: classify(item, this.me?.email || ""),
      recurring: !!item.recurringEventId,
      organizer: item.organizer?.self ? "me" : (item.organizer?.displayName || item.organizer?.email || ""),
      myResponse: (item.attendees || []).find((a) => a.self)?.responseStatus,
      allDay,
      link: item.htmlLink,
    };
  }

  async listEvents(start, end) {
    await this.profile();
    const q = new URLSearchParams({
      timeMin: parse(start).toISOString(), timeMax: parse(end).toISOString(),
      singleEvents: "true", orderBy: "startTime", maxResults: "250",
    });
    const data = await this.call(`/calendars/primary/events?${q}`);
    return (data.items || []).filter((i) => i.status !== "cancelled").map((i) => this.map(i))
      .filter((e) => !(e.myResponse === "declined"));
  }

  async getEvent(id) {
    await this.profile();
    try { return this.map(await this.call(`/calendars/primary/events/${encodeURIComponent(id)}`)); } catch { return null; }
  }

  body(input) {
    const b = {};
    if (input.title !== undefined) b.summary = input.title;
    if (input.description !== undefined) b.description = input.description;
    if (input.location !== undefined) b.location = input.location;
    if (input.start) b.start = { dateTime: `${toLocal(parse(input.start))}:00`, timeZone: TIMEZONE };
    if (input.end) b.end = { dateTime: `${toLocal(parse(input.end))}:00`, timeZone: TIMEZONE };
    if (input.attendees) b.attendees = input.attendees.map((a) => ({ email: a.email, displayName: a.name }));
    if (input.type === "focus") b.colorId = "9";
    return b;
  }

  async createEvent(input) {
    const body = this.body(input);
    if (input.attendees?.length) body.conferenceData = { createRequest: { requestId: randomUUID() } };
    const item = await this.call(`/calendars/primary/events?sendUpdates=all&conferenceDataVersion=1`, { method: "POST", body });
    return this.map(item);
  }

  async updateEvent(id, changes) {
    const item = await this.call(`/calendars/primary/events/${encodeURIComponent(id)}?sendUpdates=all`, { method: "PATCH", body: this.body(changes) });
    return this.map(item);
  }

  async deleteEvent(id) {
    await this.call(`/calendars/primary/events/${encodeURIComponent(id)}?sendUpdates=all`, { method: "DELETE" });
  }

  async freeBusy(emails, start, end) {
    if (!emails.length) return {};
    const data = await this.call("/freeBusy", {
      method: "POST",
      body: { timeMin: parse(start).toISOString(), timeMax: parse(end).toISOString(), timeZone: TIMEZONE, items: emails.map((id) => ({ id })) },
    });
    const out = {};
    for (const [email, cal] of Object.entries(data.calendars || {})) {
      out[email] = (cal.busy || []).map((b) => ({ start: toLocal(b.start), end: toLocal(b.end) }));
    }
    return out;
  }

  /** "Directory" = people the user actually meets with (last 30 days → next 14), ranked by frequency. */
  async people() {
    const events = await this.listEvents(toLocal(addDays(new Date(), -30)), toLocal(addDays(new Date(), 14)));
    const count = new Map();
    for (const e of events) for (const a of e.attendees) {
      const cur = count.get(a.email) || { name: a.name, email: a.email, role: "", meetings: 0 };
      cur.meetings++;
      count.set(a.email, cur);
    }
    return [...count.values()].sort((a, b) => b.meetings - a.meetings).slice(0, 60);
  }
}

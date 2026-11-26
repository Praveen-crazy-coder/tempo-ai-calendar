const START_HOUR = 7;
const END_HOUR = 22;
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
const toLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dateKey = (d) => toLocal(d).slice(0, 10);
const hhmm = (s) => s.slice(11, 16);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtDay = (s) => new Date(s).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
const fmtRange = (s, e) => `${fmtDay(s)}, ${hhmm(s)}–${hhmm(e)}`;

function mondayOf(d) {
  const x = new Date(d); x.setHours(0, 0, 0, 0);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

const app = {
  weekStart: mondayOf(new Date()),
  events: [],
  proposals: [],
  insights: null,
  state: null,
  busy: false,
};

const CHIPS = [
  ["☀️ Brief me on today", "Give me my briefing for today: what matters, what I should prep, conflicts, and anything I should skip or shorten."],
  ["🧩 Fix my conflicts", "Find every conflict this week and propose the least disruptive fix for each."],
  ["🎯 Protect focus time", "Protect at least 2 hours of deep work each remaining workday this week in the best gaps."],
  ["📅 Meet Priya & Rahul", "Set up a 45-min working session with Priya and Rahul next week to scope the SSO launch. Afternoons preferred."],
  ["🤒 I'm out tomorrow", "I'm unwell and out tomorrow. Clear my day: move what can move to later this week or next, decline the rest with a polite note."],
  ["🧹 Meeting hygiene", "Review my recurring and large meetings this week. Which should I shorten, decline, or turn async? Propose changes."],
  ["📊 Plan next week", "Look at next week and tell me where it's overloaded, then propose changes so I have balanced days and focus time."],
];

/* ---------------- API ---------------- */
async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

async function loadState() {
  app.state = await api("/api/state");
  const { profile, googleConfigured } = app.state;
  const badge = $("sourceBadge");
  badge.textContent = profile.mode === "google" ? `Google · ${profile.email}` : "Demo calendar";
  badge.classList.toggle("google", profile.mode === "google");
  $("connect").textContent = profile.mode === "google" ? "Disconnect" : "Connect Google Calendar";
  $("connect").title = !googleConfigured && profile.mode !== "google" ? "Add GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET to .env to enable" : "";
  $("resetDemo").classList.toggle("hidden", profile.mode !== "demo");
}

async function loadWeek() {
  const start = toLocal(app.weekStart);
  const end = toLocal(addDays(app.weekStart, 7));
  const q = `start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;
  const [ev, ins] = await Promise.all([api(`/api/events?${q}`), api(`/api/insights?${q}`)]);
  app.events = ev.events;
  app.proposals = ev.proposals;
  app.insights = ins;
  render();
}

/* ---------------- Calendar ---------------- */
function render() {
  renderHeader();
  renderGrid();
  renderInsights();
  renderPendingBar();
}

function renderHeader() {
  const end = addDays(app.weekStart, 6);
  const sameMonth = app.weekStart.getMonth() === end.getMonth();
  $("weekLabel").textContent = sameMonth
    ? `${app.weekStart.getDate()} – ${end.getDate()} ${end.toLocaleDateString("en-GB", { month: "long", year: "numeric" })}`
    : `${app.weekStart.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} – ${end.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`;

  const today = dateKey(new Date());
  const loads = Object.fromEntries((app.insights?.days || []).map((d) => [d.date, d]));
  let head = "<div></div>";
  let allDay = "<div></div>";
  for (let i = 0; i < 7; i++) {
    const d = addDays(app.weekStart, i);
    const key = dateKey(d);
    const load = loads[key];
    head += `<div class="${key === today ? "today" : ""}">
      <div class="dow">${d.toLocaleDateString("en-GB", { weekday: "short" })}</div>
      <div class="dom">${d.getDate()}</div>
      <div class="load ${load?.meetingHours >= 5 ? "heavy" : ""}">${load ? `${load.meetingHours}h mtgs` : "&nbsp;"}</div>
    </div>`;
    const chips = app.events.filter((e) => e.allDay && e.start.slice(0, 10) <= key && e.end.slice(0, 10) > key)
      .map((e) => `<div class="allday-chip" title="${esc(e.title)}">${esc(e.title)}</div>`).join("");
    allDay += `<div>${chips}</div>`;
  }
  $("calHead").innerHTML = head;
  $("calAllDay").innerHTML = allDay;
}

function layoutColumns(items) {
  // Assign side-by-side columns to overlapping items within clusters.
  const sorted = [...items].sort((a, b) => a.s - b.s || b.e - a.e);
  let cluster = []; let clusterEnd = -1;
  const flush = () => {
    const cols = [];
    for (const it of cluster) {
      let c = cols.findIndex((end) => end <= it.s);
      if (c === -1) { c = cols.length; cols.push(0); }
      cols[c] = it.e; it.col = c;
    }
    for (const it of cluster) it.cols = cols.length;
  };
  for (const it of sorted) {
    if (it.s >= clusterEnd && cluster.length) { flush(); cluster = []; }
    cluster.push(it); clusterEnd = Math.max(clusterEnd, it.e);
  }
  if (cluster.length) flush();
  return sorted;
}

function renderGrid() {
  const hourPx = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--hour"));
  $("hours").innerHTML = Array.from({ length: END_HOUR - START_HOUR }, (_, i) => `<div>${i ? `${pad(START_HOUR + i)}:00` : ""}</div>`).join("");

  const conflictIds = new Set((app.insights?.issues || []).filter((i) => i.kind === "conflict").flatMap((i) => i.eventIds));
  const pending = app.proposals.filter((p) => p.status === "pending");
  const moving = new Set(pending.filter((p) => p.kind === "update" && p.after.start).map((p) => p.eventId));
  const cancelling = new Set(pending.filter((p) => p.kind === "cancel").map((p) => p.eventId));
  const workStart = parseInt(app.state.prefs.workStart, 10);
  const workEnd = parseInt(app.state.prefs.workEnd, 10);
  const minutesFromTop = (s) => { const d = new Date(s); return (d.getHours() - START_HOUR) * 60 + d.getMinutes(); };

  const daysEl = $("days");
  daysEl.innerHTML = "";
  for (let i = 0; i < 7; i++) {
    const d = addDays(app.weekStart, i);
    const key = dateKey(d);
    const col = document.createElement("div");
    col.className = `day${i >= 5 ? " weekend" : ""}`;
    col.style.height = `${(END_HOUR - START_HOUR) * hourPx}px`;
    col.innerHTML = `<div class="offhours" style="top:0;height:${(workStart - START_HOUR) * hourPx}px"></div>
      <div class="offhours" style="top:${(workEnd - START_HOUR) * hourPx}px;bottom:0"></div>`;

    const items = [];
    for (const e of app.events) {
      if (e.allDay || e.start.slice(0, 10) !== key) continue;
      const cls = [e.type, conflictIds.has(e.id) && "conflict", moving.has(e.id) && "moving", cancelling.has(e.id) && "cancelling"].filter(Boolean).join(" ");
      items.push({ s: minutesFromTop(e.start), e: minutesFromTop(e.end), cls, event: e });
    }
    for (const p of pending) {
      const ghost = p.kind === "create" ? p.event : p.kind === "update" && p.after.start ? { ...p.before, ...p.after } : null;
      if (!ghost || ghost.start.slice(0, 10) !== key) continue;
      items.push({ s: minutesFromTop(ghost.start), e: minutesFromTop(ghost.end), cls: `${ghost.type || "meeting"} ghost`, event: ghost, proposal: p });
    }

    for (const it of layoutColumns(items)) {
      const top = Math.max(0, it.s) / 60 * hourPx;
      const height = Math.max(18, (Math.min(it.e, (END_HOUR - START_HOUR) * 60) - Math.max(0, it.s)) / 60 * hourPx - 2);
      const el = document.createElement("div");
      el.className = `event ${it.cls}`;
      el.style.top = `${top}px`;
      el.style.height = `${height}px`;
      el.style.left = `calc(${(it.col / it.cols) * 100}% + 2px)`;
      el.style.width = `calc(${100 / it.cols}% - 5px)`;
      const ev = it.event;
      el.innerHTML = `<div class="t">${esc(ev.title)}</div>${height > 30 ? `<div class="m">${hhmm(ev.start)}–${hhmm(ev.end)}${ev.attendees?.length ? ` · ${ev.attendees.length + 1} people` : ""}</div>` : ""}`;
      el.title = `${ev.title}\n${fmtRange(ev.start, ev.end)}`;
      el.addEventListener("click", (evt) => {
        evt.stopPropagation();
        if (it.proposal) focusProposal(it.proposal.id); else openPopover(ev, el);
      });
      col.appendChild(el);
    }

    if (key === dateKey(new Date())) {
      const now = new Date();
      const top = ((now.getHours() - START_HOUR) * 60 + now.getMinutes()) / 60 * hourPx;
      if (top > 0) col.insertAdjacentHTML("beforeend", `<div class="now-line" style="top:${top}px"></div>`);
    }
    daysEl.appendChild(col);
  }
}

function openPopover(ev, anchor) {
  const pop = $("popover");
  const people = ev.attendees?.length ? ev.attendees.map((a) => esc(a.name)).join(", ") : "Just you";
  pop.innerHTML = `
    <h4>${esc(ev.title)}</h4>
    <div class="when">${fmtRange(ev.start, ev.end)}${ev.recurring ? " · recurring" : ""}</div>
    <div class="row">👥 ${people}</div>
    ${ev.organizer && ev.organizer !== "me" ? `<div class="row">Organiser: ${esc(ev.organizer)}</div>` : ""}
    ${ev.location ? `<div class="row">📍 ${esc(ev.location)}</div>` : ""}
    <div class="desc">${ev.description ? esc(ev.description) : "<i>No agenda</i>"}</div>
    <div class="ai-actions">
      <button class="chip" data-q="Prep me for &quot;${esc(ev.title)}&quot; on ${fmtRange(ev.start, ev.end)}: context, what to decide, and 3 questions I should ask.">✨ Prep me</button>
      <button class="chip" data-q="Find a better time for &quot;${esc(ev.title)}&quot; (currently ${fmtRange(ev.start, ev.end)}) that works for all attendees and propose it.">🔁 Reschedule</button>
      <button class="chip" data-q="Should I attend &quot;${esc(ev.title)}&quot; on ${fmtRange(ev.start, ev.end)}? Weigh it against my week; if not, propose declining with a note.">🤔 Should I go?</button>
      ${ev.description ? "" : `<button class="chip" data-q="Write a crisp agenda for &quot;${esc(ev.title)}&quot; on ${fmtRange(ev.start, ev.end)} and propose adding it to the invite.">📝 Add agenda</button>`}
    </div>`;
  pop.classList.remove("hidden");
  const r = anchor.getBoundingClientRect();
  const left = r.right + 330 < innerWidth ? r.right + 8 : Math.max(8, r.left - 328);
  pop.style.left = `${left}px`;
  pop.style.top = `${Math.min(r.top, innerHeight - pop.offsetHeight - 12)}px`;
  pop.querySelectorAll("[data-q]").forEach((b) => b.addEventListener("click", () => { pop.classList.add("hidden"); ask(b.dataset.q); }));
}
document.addEventListener("click", (e) => { if (!$("popover").contains(e.target)) $("popover").classList.add("hidden"); });

/* ---------------- Insights ---------------- */
function renderInsights() {
  const ins = app.insights;
  if (!ins) return;
  const t = ins.totals;
  const goal = app.state.prefs.focusHoursPerWeek;
  $("tiles").innerHTML = [
    [t.meetingHours + "h", "in meetings", t.meetingHours > 20 ? "bad" : ""],
    [t.meetings, "meetings", ""],
    [`${t.focusHours}/${goal}h`, "focus time", t.focusHours >= goal ? "ok" : "bad"],
    [t.conflicts, "conflicts", t.conflicts ? "bad" : "ok"],
  ].map(([v, l, c]) => `<div class="tile ${c}"><div class="v">${v}</div><div class="l">${l}</div></div>`).join("");

  $("issues").innerHTML = ins.issues.length
    ? ins.issues.map((i, idx) => `<li class="issue ${i.severity}"><span class="dot"></span>
        <div class="body"><div class="title">${esc(i.title)}</div><div class="detail">${esc(i.detail)}</div></div>
        <button class="fix" data-idx="${idx}">Fix with AI</button></li>`).join("")
    : `<li class="issue low"><span class="dot"></span><div class="body"><div class="title">Your week looks healthy 🎉</div></div></li>`;
  $("issues").querySelectorAll(".fix").forEach((b) => b.addEventListener("click", () => ask(ins.issues[b.dataset.idx].prompt)));
}

/* ---------------- Chat ---------------- */
function md(text) {
  const lines = esc(text).split("\n");
  let html = ""; let inList = false;
  for (const raw of lines) {
    const line = raw.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`(.+?)`/g, "<code>$1</code>");
    const li = line.match(/^\s*(?:[-*•]|\d+\.)\s+(.*)/);
    if (li) { if (!inList) { html += "<ul>"; inList = true; } html += `<li>${li[1]}</li>`; continue; }
    if (inList) { html += "</ul>"; inList = false; }
    if (line.trim()) html += `<p>${line.replace(/^#+\s*/, "")}</p>`;
  }
  return html + (inList ? "</ul>" : "");
}

function addMsg(cls, html) {
  const el = document.createElement("div");
  el.className = `msg ${cls}`;
  el.innerHTML = html;
  $("messages").appendChild(el);
  $("messages").scrollTop = $("messages").scrollHeight;
  return el;
}

function proposalCard(p) {
  const el = document.createElement("div");
  el.className = `proposal ${p.kind} ${p.status}`;
  el.dataset.id = p.id;
  let kind; let title; let when; let extra = "";
  if (p.kind === "create") {
    kind = p.event.type === "focus" ? "New focus block" : "New event";
    title = p.event.title;
    when = fmtRange(p.event.start, p.event.end);
    if (p.event.attendees?.length) extra += `<div class="people">👥 ${p.event.attendees.map((a) => esc(a.name)).join(", ")} · invites sent on apply</div>`;
    if (p.event.description) extra += `<div class="note">${esc(p.event.description)}</div>`;
  } else if (p.kind === "update") {
    kind = p.after.start ? "Move" : "Edit";
    title = p.before.title + (p.after.title ? ` → ${p.after.title}` : "");
    when = p.after.start ? `<s>${fmtRange(p.before.start, p.before.end)}</s> → <b>${fmtRange(p.after.start, p.after.end)}</b>` : fmtRange(p.before.start, p.before.end);
    if (p.after.description) extra += `<div class="note">📝 ${esc(p.after.description)}</div>`;
  } else {
    kind = p.before.organizer === "me" ? "Cancel" : "Decline";
    title = p.before.title;
    when = fmtRange(p.before.start, p.before.end);
    if (p.note) extra += `<div class="note">✉️ “${esc(p.note)}”</div>`;
  }
  const status = { applied: "✓ Applied", dismissed: "Dismissed", failed: `Failed: ${esc(p.error || "")}` }[p.status];
  el.innerHTML = `<div class="kind">${kind}</div><div class="ptitle">${esc(title)}</div><div class="when">${when}</div>
    ${extra}<div class="why">${esc(p.reason)}</div>
    <div class="actions">${p.status === "pending"
      ? `<button class="btn primary small" data-act="apply">Apply</button><button class="btn ghost small" data-act="dismiss">Dismiss</button>`
      : `<span class="status">${status}</span>`}</div>`;
  el.querySelector('[data-act="apply"]')?.addEventListener("click", () => act(p.id, "apply"));
  el.querySelector('[data-act="dismiss"]')?.addEventListener("click", () => act(p.id, "dismiss"));
  return el;
}

function refreshCards() {
  document.querySelectorAll(".proposal").forEach((el) => {
    const p = app.proposals.find((x) => x.id === el.dataset.id);
    if (p) el.replaceWith(proposalCard(p));
  });
}

function focusProposal(id) {
  const el = document.querySelector(`.proposal[data-id="${id}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.add("event", "flash"); setTimeout(() => el.classList.remove("event", "flash"), 1200);
}

function renderPendingBar() {
  const n = app.proposals.filter((p) => p.status === "pending").length;
  $("pendingBar").classList.toggle("hidden", n < 2);
  $("pendingCount").textContent = `${n} proposed changes awaiting review`;
}

async function act(id, action) {
  try {
    await api(`/api/proposals/${id}/${action}`, { method: "POST" });
    if (action === "apply") toast("Applied to your calendar");
  } catch (err) { toast(err.message); }
  await loadWeek(); refreshCards();
}

async function ask(text) {
  if (app.busy) return toast("Tempo is still working…");
  if (!app.state.aiReady) {
    addMsg("user", esc(text));
    addMsg("bot error", "AI isn't configured yet. Add <b>ANTHROPIC_API_KEY</b> to <code>.env</code> and restart the server.");
    return;
  }
  app.busy = true; $("composer").querySelector(".send").disabled = true;
  addMsg("user", esc(text));
  const steps = document.createElement("div");
  steps.className = "steps";
  steps.innerHTML = `<div class="s live">Thinking…</div>`;
  $("messages").appendChild(steps);
  const setStep = (label) => {
    steps.querySelector(".live")?.classList.remove("live");
    steps.insertAdjacentHTML("beforeend", `<div class="s live">${esc(label)}</div>`);
    $("messages").scrollTop = $("messages").scrollHeight;
  };

  try {
    const res = await fetch("/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text, viewStart: toLocal(app.weekStart) }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const event = chunk.match(/^event: (.*)$/m)?.[1];
        const data = JSON.parse(chunk.match(/^data: (.*)$/m)?.[1] || "{}");
        if (event === "step") setStep(data.label);
        else if (event === "error") throw new Error(data.error);
        else if (event === "reply") {
          steps.querySelector(".live")?.classList.remove("live");
          steps.firstElementChild?.remove(); // drop "Thinking…"
          addMsg("bot", md(data.reply));
          for (const p of data.proposals) $("messages").appendChild(proposalCard(p));
          $("messages").scrollTop = $("messages").scrollHeight;
          if (data.proposals.length) jumpToProposalWeek(data.proposals);
        }
      }
    }
  } catch (err) {
    steps.querySelector(".live")?.classList.remove("live");
    addMsg("bot error", esc(err.message));
  } finally {
    app.busy = false; $("composer").querySelector(".send").disabled = false;
    await loadState(); await loadWeek();
  }
}

function jumpToProposalWeek(proposals) {
  const first = proposals.map((p) => p.kind === "create" ? p.event.start : p.after?.start || p.before.start).sort()[0];
  if (!first) return;
  const wk = mondayOf(new Date(first));
  if (wk.getTime() !== app.weekStart.getTime()) app.weekStart = wk;
}

function toast(msg) {
  const t = $("toast");
  t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.add("hidden"), 2600);
}

function welcome() {
  const name = app.state.profile.name.split(" ")[0];
  addMsg("bot welcome", `<h3>Hi ${esc(name)} 👋 I'm Tempo.</h3>
    <p>Tell me what you need in plain English — I'll check everyone's availability and propose changes. Nothing touches your calendar until you hit <b>Apply</b>. Proposed changes show as <span style="color:var(--ghost);font-weight:600">dashed ghost blocks</span> on the grid.</p>`);
}

/* ---------------- Wiring ---------------- */
$("chips").innerHTML = CHIPS.map(([label], i) => `<button class="chip" data-i="${i}">${label}</button>`).join("");
$("chips").addEventListener("click", (e) => { const b = e.target.closest(".chip"); if (b) ask(CHIPS[b.dataset.i][1]); });
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("input").value.trim();
  if (!v) return;
  $("input").value = ""; $("input").style.height = "";
  ask(v);
});
$("input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("composer").requestSubmit(); } });
$("input").addEventListener("input", (e) => { e.target.style.height = "auto"; e.target.style.height = `${e.target.scrollHeight}px`; });
$("prev").onclick = () => { app.weekStart = addDays(app.weekStart, -7); loadWeek(); };
$("next").onclick = () => { app.weekStart = addDays(app.weekStart, 7); loadWeek(); };
$("today").onclick = () => { app.weekStart = mondayOf(new Date()); loadWeek(); };
$("toggleIssues").onclick = () => {
  const hidden = $("issues").classList.toggle("hidden");
  $("toggleIssues").textContent = hidden ? "Show" : "Hide";
};
$("resetChat").onclick = async () => { await api("/api/chat/reset", { method: "POST" }); $("messages").innerHTML = ""; welcome(); await loadWeek(); };
$("applyAll").onclick = async () => {
  const r = await api("/api/proposals/apply-all", { method: "POST" });
  const failed = r.results.filter((p) => p.status === "failed").length;
  toast(failed ? `${failed} change(s) failed` : `Applied ${r.results.length} changes`);
  await loadWeek(); refreshCards();
};
$("dismissAll").onclick = async () => {
  for (const p of app.proposals.filter((x) => x.status === "pending")) await api(`/api/proposals/${p.id}/dismiss`, { method: "POST" });
  await loadWeek(); refreshCards();
};
$("connect").onclick = async () => {
  if (app.state.profile.mode === "google") {
    await api("/auth/logout", { method: "POST" });
    location.reload();
  } else if (!app.state.googleConfigured) {
    toast("Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env (see README), then restart.");
  } else location.href = "/auth/google";
};
$("resetDemo").onclick = async () => { await api("/api/demo/reset", { method: "POST" }); $("messages").innerHTML = ""; welcome(); await loadWeek(); toast("Demo calendar restored"); };

(async () => {
  await loadState();
  await loadWeek();
  welcome();
  const now = new Date();
  $("calBody").scrollTop = Math.max(0, (Math.min(now.getHours(), 9) - START_HOUR - 0.5) * 52);
  setInterval(() => renderGrid(), 60_000);
})();

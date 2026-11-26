import express from "express";
import { randomBytes } from "node:crypto";
import { state, setProvider, resetConversation, applyProposal, dismissProposal, pendingProposals } from "./src/state.js";
import { runAgent, aiReady } from "./src/agent.js";
import { computeInsights } from "./src/engine.js";
import { DemoProvider } from "./src/providers/demo.js";
import { GoogleProvider, googleConfigured, authUrl, exchangeCode, loadTokens, clearTokens } from "./src/providers/google.js";
import { TIMEZONE, addDays, startOfWeek, toLocal } from "./src/time.js";

const app = express();
app.use(express.json());
app.use(express.static(new URL("./public", import.meta.url).pathname));

const saved = loadTokens();
if (saved && googleConfigured()) setProvider(new GoogleProvider(saved));

const wrap = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});
const weekRange = (q) => {
  const start = q.start || toLocal(startOfWeek(new Date()));
  return { start, end: q.end || toLocal(addDays(start, 7)) };
};

app.get("/api/state", wrap(async (_req, res) => {
  res.json({
    profile: await state.provider.profile(),
    timezone: TIMEZONE,
    prefs: state.prefs,
    aiReady: aiReady(),
    googleConfigured: googleConfigured(),
    proposals: state.proposals,
  });
}));

app.get("/api/events", wrap(async (req, res) => {
  const { start, end } = weekRange(req.query);
  res.json({ events: await state.provider.listEvents(start, end), proposals: state.proposals });
}));

app.get("/api/insights", wrap(async (req, res) => {
  const { start, end } = weekRange(req.query);
  res.json(computeInsights(await state.provider.listEvents(start, end), state.prefs, { start, end }));
}));

// Chat streams agent steps as Server-Sent Events, then the final reply.
let agentBusy = false;
app.post("/api/chat", async (req, res) => {
  const message = String(req.body?.message || "").trim();
  if (!message) return res.status(400).json({ error: "Empty message" });
  if (agentBusy) return res.status(409).json({ error: "Tempo is still working on your last request." });
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  agentBusy = true;
  try {
    const result = await runAgent(message, { viewStart: req.body.viewStart, onStep: (s) => send("step", s) });
    send("reply", result);
  } catch (err) {
    console.error(err);
    send("error", { error: err.message });
  } finally {
    agentBusy = false;
    res.end();
  }
});

app.post("/api/chat/reset", (_req, res) => {
  resetConversation();
  res.json({ ok: true });
});

app.post("/api/proposals/:id/apply", wrap(async (req, res) => {
  res.json({ proposal: await applyProposal(req.params.id) });
}));

app.post("/api/proposals/apply-all", wrap(async (_req, res) => {
  const results = [];
  for (const p of pendingProposals()) {
    try { results.push(await applyProposal(p.id)); } catch { results.push(p); }
  }
  res.json({ results });
}));

app.post("/api/proposals/:id/dismiss", (req, res) => {
  res.json({ proposal: dismissProposal(req.params.id) });
});

app.put("/api/prefs", (req, res) => {
  const { workStart, workEnd, focusHoursPerWeek, notes } = req.body || {};
  if (workStart) state.prefs.workStart = workStart;
  if (workEnd) state.prefs.workEnd = workEnd;
  if (focusHoursPerWeek) state.prefs.focusHoursPerWeek = Number(focusHoursPerWeek);
  if (Array.isArray(notes)) state.prefs.notes = notes.filter(Boolean);
  res.json({ prefs: state.prefs });
});

// Google OAuth
let oauthState = null;
app.get("/auth/google", (_req, res) => {
  if (!googleConfigured()) return res.status(400).send("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first (see README).");
  oauthState = randomBytes(16).toString("hex");
  res.redirect(authUrl(oauthState));
});

app.get("/auth/google/callback", wrap(async (req, res) => {
  if (!req.query.code || req.query.state !== oauthState) return res.status(400).send("OAuth state mismatch — please try connecting again.");
  oauthState = null;
  const provider = new GoogleProvider(await exchangeCode(req.query.code));
  await provider.profile();
  setProvider(provider);
  res.redirect("/");
}));

app.post("/auth/logout", (_req, res) => {
  clearTokens();
  setProvider(new DemoProvider());
  res.json({ ok: true });
});

app.post("/api/demo/reset", (_req, res) => {
  if (state.provider.mode === "demo") setProvider(new DemoProvider());
  res.json({ ok: true });
});

const port = Number(process.env.PORT || 3000);
// Listen on loopback only: the app has no login, so it must not be reachable from other machines.
app.listen(port, "127.0.0.1", () => {
  console.log(`Tempo running at http://localhost:${port}  (calendar: ${state.provider.mode}, AI: ${aiReady() ? "ready" : "set ANTHROPIC_API_KEY"})`);
});

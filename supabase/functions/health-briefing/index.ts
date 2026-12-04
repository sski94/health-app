// health-briefing: turns the Command page's daily digest into a short written briefing with Claude,
// and stores one per day in health_briefings. Needs the secret ANTHROPIC_API_KEY.
// Auth: the caller must send a valid Supabase session (checked below), so verify_jwt is off.
import { createClient } from "npm:@supabase/supabase-js@2";

const MODEL = "claude-sonnet-5-5";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const SYSTEM = `You are the analysis engine in Shogo's personal health dashboard. You get a JSON digest of his data: last night's numbers against his own 30-day normal, signals, patterns found in his own history, shifts over the last 4 weeks, training status and 4 weeks of daily figures.

His goals: long-term health. A Zone 2 aerobic base (Zone 2 is ${125} to ${145} bpm). Three lifting sessions a week on a push/pull/legs split, normally Saturday, Sunday and Monday, in sets of 4 to 6 reps, with an easy run after lifting. A moderate gym bike ride of about 50 minutes on Fridays. He tracks drinking (over a pint counts as a drinking day).

Write a briefing that is specific to his numbers. Rules:
- Ground every claim in the digest. Quote the actual figures. Never invent data.
- Prefer his own patterns and baselines over generic advice. Say plainly when there is not enough data.
- Be objective, analytical and calm. No hype, no drama, no praise padding. No em dashes.
- Do not diagnose. If something might be illness, say it is worth watching and when it would be worth seeing a doctor.
- Do not contradict the engine's suggestion without saying why from the data.
- Activity data can lag (see days_since_activity_sync); if it does, say what that means for load figures.
- Each bullet one or two sentences.

Reply with JSON only, no prose around it:
{"headline": string (max 90 characters), "today": [2 to 4 bullets: what to do today and why], "watch": [0 to 3 bullets: things to keep an eye on], "patterns": [1 to 3 bullets: the most useful patterns or trends in his data], "next": [1 to 3 bullets: concrete adjustments for the next two weeks]}`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "auth" }, 401);
  const { data: u, error: ue } = await admin.auth.getUser(token);
  if (ue || !u?.user) return json({ error: "auth" }, 401);

  let body: { date?: string; digest?: unknown };
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  const date = String(body.date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "bad date" }, 400);
  const digestText = JSON.stringify(body.digest ?? {});
  if (digestText.length > 80000) return json({ error: "digest too large" }, 413);

  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json({ error: "no_key" }, 200);

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 1200, system: SYSTEM, messages: [{ role: "user", content: "Digest:\n" + digestText }] }),
  });
  const out = await r.json().catch(() => null);
  if (!r.ok) return json({ error: "Claude API " + r.status + ": " + (out?.error?.message || "request failed") }, 200);
  const text = (out?.content || []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
  let content: Record<string, unknown>;
  try {
    const m = text.match(/\{[\s\S]*\}/);
    content = JSON.parse(m ? m[0] : text);
  } catch {
    content = { headline: "Briefing", today: [text.slice(0, 1500)] };
  }
  const clean = (v: unknown, n: number) => (Array.isArray(v) ? v.slice(0, n).map((x) => String(x).replace(/—/g, ",").slice(0, 400)) : []);
  const d = body.digest as Record<string, unknown> | undefined;
  const stored = {
    headline: String(content.headline || "").replace(/—/g, ",").slice(0, 140),
    today: clean(content.today, 4), watch: clean(content.watch, 3), patterns: clean(content.patterns, 3), next: clean(content.next, 3),
    based_on: d && typeof d.last_night === "string" ? d.last_night : null,
  };
  const row = { date, content: stored, model: out?.model || MODEL, created_at: new Date().toISOString() };
  const { error: we } = await admin.from("health_briefings").upsert(row);
  if (we) return json({ error: "save failed: " + we.message }, 200);
  return json(row);
});

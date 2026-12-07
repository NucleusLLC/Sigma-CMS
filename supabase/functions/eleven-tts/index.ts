// ─────────────────────────────────────────────────────────────────────────────
// eleven-tts — proxy for ElevenLabs text-to-speech (SIGMA Floorplan tutorial voice: "Laura")
//
// Same shape as fish-tts: the browser never sees the key. Holds ELEVENLABS_API_KEY as a
// Supabase secret, calls POST api.elevenlabs.io/v1/text-to-speech/{voice_id}, returns the
// mp3 with CORS for sigma-cms.com / localhost / pages.dev.
//
// Request (POST JSON): { text: string, voice_id?: string, model_id?: string }
//   voice_id defaults to Laura (FGY2WhTYpPnrIDTdsKH5, an ElevenLabs premade voice).
// Response: audio/mpeg, or JSON { error, detail } on failure (the app then falls back to
// the browser voice).
//
// Deploy with verify_jwt=false (the app calls it with only the anon apikey).
// §TTS-GUARD: same hourly volume cap as fish-tts, counted in the shared tts_usage table;
// fails OPEN if the counter errors.
// ─────────────────────────────────────────────────────────────────────────────

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const TTS_MAX_PER_HOUR = 400;
const DEFAULT_VOICE = "FGY2WhTYpPnrIDTdsKH5";        // Laura
const DEFAULT_MODEL = "eleven_multilingual_v2";
const ALLOW = /(^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$)|(\.pages\.dev$)|(sigma-cms\.com$)/i;

function corsHeaders(origin: string | null): Record<string, string> {
  const o = origin && ALLOW.test(origin) ? origin : "*";
  return {
    "Access-Control-Allow-Origin": o,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function jsonRes(obj: unknown, status: number, ch: Record<string, string>) {
  return new Response(JSON.stringify(obj), { status, headers: { ...ch, "Content-Type": "application/json" } });
}

Deno.serve(async (req: Request) => {
  const ch = corsHeaders(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: ch });
  if (req.method !== "POST") return jsonRes({ error: "POST only" }, 405, ch);

  let payload: Record<string, unknown>;
  try { payload = await req.json(); } catch { return jsonRes({ error: "invalid JSON body" }, 400, ch); }
  const text = String(payload?.text ?? "").trim();
  if (!text) return jsonRes({ error: "text is required" }, 400, ch);
  if (text.length > 2500) return jsonRes({ error: "text too long (max 2500 chars per request)" }, 413, ch);

  // a pasted key often carries a space, a line break or quotes: strip them
  // the key may sit under either name (the dashboard secret "eleven-labs-sigmafloorplan" or ELEVENLABS_API_KEY);
  // the first that looks like a real key wins — the "sk_paste…" example text never does
  const clean = (v: string | undefined) => (v || "").trim().replace(/^["']+|["']+$/g, "").trim();
  const key = ["eleven-labs-sigmafloorplan", "ELEVENLABS_API_KEY", "ELEVEN_LABS_API_KEY"]
    .map((n) => clean(Deno.env.get(n)))
    .find((v) => v.length > 20 && !/paste|your/i.test(v)) || "";
  if (!key) return jsonRes({ error: "ELEVENLABS_API_KEY not configured on the server" }, 500, ch);

  // deno-lint-ignore no-explicit-any
  let usageDb: any = null;
  try {
    usageDb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const { count } = await usageDb.from("tts_usage").select("id", { count: "exact", head: true }).gte("created_at", since);
    if (typeof count === "number" && count >= TTS_MAX_PER_HOUR) return jsonRes({ error: "voice limit reached — try again shortly" }, 429, ch);
  } catch { usageDb = null; }

  const voice = String(payload?.voice_id || DEFAULT_VOICE).replace(/[^A-Za-z0-9]/g, "");
  const model_id = String(payload?.model_id || DEFAULT_MODEL);
  let r: Response;
  try {
    r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "xi-api-key": key, "Content-Type": "application/json", "Accept": "audio/mpeg" },
      body: JSON.stringify({ text, model_id, voice_settings: { stability: 0.5, similarity_boost: 0.75 } }),
    });
  } catch (e) { return jsonRes({ error: "elevenlabs request failed", detail: String(e) }, 502, ch); }
  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    return jsonRes({ error: `elevenlabs error ${r.status}`, detail: detail.slice(0, 500) }, r.status, ch);
  }
  const buf = await r.arrayBuffer();
  if (usageDb) { try { usageDb.from("tts_usage").insert({ chars: text.length }).then(() => {}, () => {}); } catch { /* ignore */ } }
  return new Response(buf, { status: 200, headers: { ...ch, "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } });
});

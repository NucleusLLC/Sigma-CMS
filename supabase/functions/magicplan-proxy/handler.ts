// ───────────────────────────────────────────────────────────
// magicplan-proxy — read-only bridge from Sigma-CMS to the magicplan Cloud API v2
// (§FP-MAGICPLAN, Sigma v2.781). Used by the Floor Plan tab's "Import from Magicplan".
//
// Why a proxy: magicplan authenticates with two SECRET headers (`key`, `customer`).
// A browser call would publish the bureau's key in every page view. The secrets live
// here as Supabase secrets MAGICPLAN_API_KEY and MAGICPLAN_CUSTOMER_ID.
//
// Why it REQUIRES a signed-in Sigma user (unlike fish-tts): the data behind it is the
// bureau's client projects — addresses, floor plans, photos. A URL that anyone could
// call would leak them. The caller must send its Supabase session JWT; the function
// checks it with auth.getUser() and refuses otherwise.
//
// Request (POST JSON) — a closed set of READ-ONLY actions, nothing else is forwarded:
//   { action: 'projects', name?: string, page?: number }   → GET /projects
//   { action: 'plan', id: string }                          → GET /projects/{id} + /projects/{id}/plan
//   { action: 'files', id: string }                         → GET /projects/{id}/files (all pages, max 10)
//   { action: 'fetch', url: string }                        → the bytes of a plan image / photo / file
// `fetch` sends the magicplan headers ONLY to *.magicplan.app; any other https host is
// fetched without them (so the key never leaves for a third party), images/PDF/SVG only,
// max 25 MB.
// ───────────────────────────────────────────────────────────

export const API = "https://cloud.magicplan.app/api/v2";
const MAX_BYTES = 25 * 1024 * 1024;
const ALLOW = /(^https?:\/\/localhost(:\d+)?$)|(^https?:\/\/127\.0\.0\.1(:\d+)?$)|(\.pages\.dev$)|(sigma-cms\.com$)/i;
const ID_RX = /^[A-Za-z0-9_-]{1,80}$/;

export type Deps = {
  env: (k: string) => string | undefined;
  getUser: (jwt: string) => Promise<{ email?: string | null } | null>;
  fetch: typeof fetch;
};

function cors(origin: string | null): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin && ALLOW.test(origin) ? origin : "https://sigma-cms.com",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function json(obj: unknown, status: number, ch: Record<string, string>) {
  return new Response(JSON.stringify(obj), { status, headers: { ...ch, "Content-Type": "application/json" } });
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const ch = cors(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: ch });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, ch);

  // ── who is asking
  const auth = req.headers.get("authorization") || "";
  const jwt = auth.replace(/^Bearer\s+/i, "");
  const anon = deps.env("SUPABASE_ANON_KEY");
  if (!jwt || (anon && jwt === anon)) return json({ error: "sign_in_required" }, 401, ch);
  let user = null;
  try { user = await deps.getUser(jwt); } catch (_) { user = null; }
  if (!user) return json({ error: "sign_in_required" }, 401, ch);

  const key = deps.env("MAGICPLAN_API_KEY"), customer = deps.env("MAGICPLAN_CUSTOMER_ID");
  if (!key || !customer) return json({ error: "not_configured", detail: "Set MAGICPLAN_API_KEY and MAGICPLAN_CUSTOMER_ID secrets" }, 503, ch);
  const H = { key, customer, accept: "application/json" };

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch (_) { return json({ error: "bad_json" }, 400, ch); }
  const action = String(body.action || "");

  async function get(path: string) {
    const r = await deps.fetch(API + path, { headers: H });
    const txt = await r.text();
    let data: unknown = null; try { data = JSON.parse(txt); } catch (_) { data = { raw: txt.slice(0, 500) }; }
    if (!r.ok) throw Object.assign(new Error("magicplan " + r.status), { status: r.status, data });
    return data as Record<string, unknown>;
  }

  try {
    if (action === "projects") {
      const q = new URLSearchParams({ sort: "Projects.user_modified", direction: "desc", page_size: "50",
        page: String(Math.max(1, Math.min(200, Number(body.page) || 1))) });
      const name = String(body.name || "").trim().slice(0, 120);
      if (name) q.set("name", name);
      return json(await get("/projects?" + q.toString()), 200, ch);
    }
    if (action === "plan" || action === "files") {
      const id = String(body.id || "");
      if (!ID_RX.test(id)) return json({ error: "bad_id" }, 400, ch);
      if (action === "plan") {
        const [project, plan] = await Promise.all([
          get("/projects/" + id),
          get("/projects/" + id + "/plan?floor_svg_dimensions=detailed&room_svg_dimensions=none&floor_svg_show_annotations=false"),
        ]);
        return json({ project: project.data ?? project, plan: plan.data ?? plan }, 200, ch);
      }
      const all: unknown[] = [];
      for (let page = 1; page <= 10; page++) {
        const r = await get("/projects/" + id + "/files?page_size=50&page=" + page);
        const rows = (r.data as unknown[]) || [];
        all.push(...rows);
        const pi = r.page_info as Record<string, unknown> | undefined;
        if (!pi || !pi.next_page) break;
      }
      return json({ data: all }, 200, ch);
    }
    if (action === "fetch") {
      let u: URL;
      try { u = new URL(String(body.url || "")); } catch (_) { return json({ error: "bad_url" }, 400, ch); }
      if (u.protocol !== "https:") return json({ error: "bad_url" }, 400, ch);
      const ours = u.hostname === "magicplan.app" || u.hostname.endsWith(".magicplan.app");
      const r = await deps.fetch(u.toString(), { headers: ours ? { key, customer } : {}, redirect: "follow" });
      if (!r.ok) return json({ error: "fetch_failed", status: r.status }, 502, ch);
      const type = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!/^(image\/[a-z0-9.+-]+|application\/pdf)$/.test(type)) return json({ error: "unsupported_type", type }, 415, ch);
      const len = Number(r.headers.get("content-length") || 0);
      if (len > MAX_BYTES) return json({ error: "too_large" }, 413, ch);
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.byteLength > MAX_BYTES) return json({ error: "too_large" }, 413, ch);
      return new Response(buf, { status: 200, headers: { ...ch, "Content-Type": type, "Cache-Control": "private, max-age=300" } });
    }
    return json({ error: "unknown_action" }, 400, ch);
  } catch (e) {
    const err = e as { status?: number; data?: unknown; message?: string };
    const st = err.status === 401 || err.status === 403 ? 502 : (err.status === 404 ? 404 : 502);
    return json({ error: "magicplan_error", status: err.status ?? null, detail: err.data ?? err.message }, st, ch);
  }
}

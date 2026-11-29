// deno test supabase/functions/magicplan-proxy/handler.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { API, handle, type Deps } from "./handler.ts";

const ENV: Record<string, string> = { MAGICPLAN_API_KEY: "K", MAGICPLAN_CUSTOMER_ID: "C", SUPABASE_ANON_KEY: "ANON" };
type Call = { url: string; headers: Record<string, string> };

function deps(over: Partial<Deps> = {}, calls: Call[] = []): Deps {
  return {
    env: (k) => ENV[k],
    getUser: async (jwt) => (jwt === "good" ? { email: "a@b.c" } : null),
    fetch: (async (u: string | URL | Request, init?: RequestInit) => {
      const url = String(u), h = (init?.headers || {}) as Record<string, string>;
      calls.push({ url, headers: h });
      if (url.startsWith(API + "/projects?")) return new Response(JSON.stringify({ data: [{ id: "p1", name: "2026-185" }], page_info: { next_page: null } }), { status: 200 });
      if (url === API + "/projects/p1") return new Response(JSON.stringify({ data: { id: "p1", name: "2026-185" } }), { status: 200 });
      if (url.startsWith(API + "/projects/p1/plan")) return new Response(JSON.stringify({ data: { unit: "metric", plan_data: { floors: [] } } }), { status: 200 });
      if (url.startsWith(API + "/projects/p1/files")) return new Response(JSON.stringify({ data: [{ id: "f" + url.slice(-1) }], page_info: { next_page: url.endsWith("page=1") ? 2 : null } }), { status: 200 });
      if (url.startsWith("https://cloud.magicplan.app/api/v2/images")) return new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } });
      if (url.startsWith("https://cdn.example.com/photo.jpg")) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } });
      if (url.startsWith("https://cdn.example.com/page.html")) return new Response("<html>", { status: 200, headers: { "content-type": "text/html" } });
      return new Response("nf", { status: 404 });
    }) as typeof fetch,
    ...over,
  };
}
function post(body: unknown, jwt = "good") {
  return new Request("https://x/functions/v1/magicplan-proxy", {
    method: "POST", headers: { authorization: "Bearer " + jwt, "content-type": "application/json", origin: "https://sigma-cms.com" }, body: JSON.stringify(body),
  });
}

Deno.test("refuses without a signed-in user (no token, anon key, bad token)", async () => {
  for (const jwt of ["", "ANON", "bad"]) {
    const r = await handle(post({ action: "projects" }, jwt), deps());
    assertEquals(r.status, 401);
  }
});
Deno.test("503 when secrets are missing", async () => {
  const r = await handle(post({ action: "projects" }), deps({ env: (k) => (k === "SUPABASE_ANON_KEY" ? "ANON" : undefined) }));
  assertEquals(r.status, 503);
});
Deno.test("projects: sends key + customer headers, searches by name", async () => {
  const calls: Call[] = [];
  const r = await handle(post({ action: "projects", name: "2026-185" }), deps({}, calls));
  assertEquals(r.status, 200);
  assertEquals(calls[0].headers.key, "K"); assertEquals(calls[0].headers.customer, "C");
  assertEquals(new URL(calls[0].url).searchParams.get("name"), "2026-185");
  assertEquals((await r.json()).data[0].id, "p1");
});
Deno.test("plan returns project + plan; bad id refused", async () => {
  const r = await handle(post({ action: "plan", id: "p1" }), deps());
  const j = await r.json();
  assertEquals([r.status, j.project.id, j.plan.unit], [200, "p1", "metric"]);
  assertEquals((await handle(post({ action: "plan", id: "../workspace" }), deps())).status, 400);
});
Deno.test("files follows paging", async () => {
  const j = await (await handle(post({ action: "files", id: "p1" }), deps())).json();
  assertEquals(j.data.length, 2);
});
Deno.test("fetch: key only to magicplan hosts; images only; https only", async () => {
  const calls: Call[] = [];
  const a = await handle(post({ action: "fetch", url: "https://cloud.magicplan.app/api/v2/images/plan/x/svg/f.svg" }), deps({}, calls));
  assertEquals(a.status, 200); assertEquals(calls[0].headers.key, "K");
  const b = await handle(post({ action: "fetch", url: "https://cdn.example.com/photo.jpg" }), deps({}, calls));
  assertEquals(b.status, 200); assertEquals(calls[1].headers.key, undefined);
  assertEquals((await handle(post({ action: "fetch", url: "https://cdn.example.com/page.html" }), deps())).status, 415);
  assertEquals((await handle(post({ action: "fetch", url: "http://cloud.magicplan.app/x.png" }), deps())).status, 400);
});
Deno.test("unknown action refused; OPTIONS answers CORS", async () => {
  assertEquals((await handle(post({ action: "delete" }), deps())).status, 400);
  const o = await handle(new Request("https://x", { method: "OPTIONS", headers: { origin: "https://sigma-cms.com" } }), deps());
  assertEquals(o.headers.get("access-control-allow-origin"), "https://sigma-cms.com");
});

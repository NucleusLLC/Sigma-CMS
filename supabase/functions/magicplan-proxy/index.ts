// magicplan-proxy — entry point. All logic (and the reasons for it) is in handler.ts.
// Deploy:   supabase functions deploy magicplan-proxy --project-ref <ref>
//           (verify_jwt stays ON — the handler also checks the user itself)
// Secrets:  supabase secrets set MAGICPLAN_API_KEY=... MAGICPLAN_CUSTOMER_ID=... --project-ref <ref>
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { handle } from "./handler.ts";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { auth: { persistSession: false } });

Deno.serve((req: Request) =>
  handle(req, {
    env: (k) => Deno.env.get(k),
    getUser: async (jwt) => {
      const { data, error } = await sb.auth.getUser(jwt);
      return error || !data?.user ? null : { email: data.user.email };
    },
    fetch: (u, init) => fetch(u, init),
  })
);

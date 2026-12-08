// Edge Function: api-crm-bridge (deploy com --no-verify-jwt)
// API REST consumida pelo CRM de cada escritório, autenticada por x-org-api-key.
import { criarClienteServico, RepositorioSupabase } from "../_shared/repositorio-supabase.ts";
import { GRAPH_VERSION_PADRAO } from "../_shared/meta.ts";
import { processarBridge } from "./handler.ts";

const repo = new RepositorioSupabase(
  criarClienteServico(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!),
);

const origensPermitidas = (Deno.env.get("CRM_ALLOWED_ORIGINS") ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

Deno.serve((req) =>
  processarBridge(req, {
    repo,
    fetch,
    graphVersion: Deno.env.get("META_GRAPH_VERSION") ?? GRAPH_VERSION_PADRAO,
    origensPermitidas,
    log: (msg, dados) => console.error(JSON.stringify({ funcao: "api-crm-bridge", msg, ...dados })),
  })
);

// Edge Function: processar-fila-disparo (deploy com --no-verify-jwt)
// Chamada a cada minuto pelo pg_cron com o header x-cron-token.
import { criarClienteServico, RepositorioSupabase } from "../_shared/repositorio-supabase.ts";
import { GRAPH_VERSION_PADRAO } from "../_shared/meta.ts";
import { processarFila } from "./handler.ts";

const repo = new RepositorioSupabase(
  criarClienteServico(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!),
);

Deno.serve(async (req) => {
  try {
    return await processarFila(req, {
      repo,
      fetch,
      cronToken: Deno.env.get("CRON_TOKEN"),
      graphVersion: Deno.env.get("META_GRAPH_VERSION") ?? GRAPH_VERSION_PADRAO,
      loteMaximo: Number(Deno.env.get("FILA_LOTE_MAXIMO") ?? "60"),
      log: (msg, dados) => console.log(JSON.stringify({ funcao: "processar-fila-disparo", msg, ...dados })),
    });
  } catch (e) {
    console.error(JSON.stringify({ funcao: "processar-fila-disparo", erro: (e as Error).message }));
    return new Response(JSON.stringify({ erro: { codigo: "erro_interno", mensagem: "Erro interno" } }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

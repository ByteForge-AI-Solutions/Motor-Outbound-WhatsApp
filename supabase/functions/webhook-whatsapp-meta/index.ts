// Edge Function: webhook-whatsapp-meta (deploy com --no-verify-jwt)
// URL de callback configurada no app da Meta (WhatsApp > Configuration > Webhook).
import { criarClienteServico, RepositorioSupabase } from "../_shared/repositorio-supabase.ts";
import { processarWebhook } from "./handler.ts";

const repo = new RepositorioSupabase(
  criarClienteServico(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!),
);

Deno.serve(async (req) => {
  try {
    return await processarWebhook(req, {
      repo,
      fetch,
      verifyToken: Deno.env.get("META_WEBHOOK_VERIFY_TOKEN"),
      appSecret: Deno.env.get("META_APP_SECRET"),
      log: (msg, dados) => console.log(JSON.stringify({ funcao: "webhook-whatsapp-meta", msg, ...dados })),
    });
  } catch (e) {
    // 500 faz a Meta reenviar o evento; o processamento é idempotente por wamid.
    console.error(JSON.stringify({ funcao: "webhook-whatsapp-meta", erro: (e as Error).message }));
    return new Response(JSON.stringify({ erro: { codigo: "erro_interno", mensagem: "Erro interno" } }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

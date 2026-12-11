// Edge Function: webhook-whatsapp-meta (deploy com --no-verify-jwt)
// URL de callback configurada no app da Meta (WhatsApp > Configuration > Webhook).
import { criarClienteServico, RepositorioSupabase } from "../_shared/repositorio-supabase.ts";
import { MODELO_AGENTE_PADRAO } from "../_shared/agente-ia.ts";
import { GRAPH_VERSION_PADRAO } from "../_shared/meta.ts";
import { processarWebhook } from "./handler.ts";

const repo = new RepositorioSupabase(
  criarClienteServico(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!),
);

// Supabase Edge Runtime: mantém a função viva após a resposta, para que a Meta
// receba o 200 imediatamente enquanto o agente de IA conversa com a OpenAI.
const edgeRuntime = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
const log = (msg: string, dados?: Record<string, unknown>) =>
  console.log(JSON.stringify({ funcao: "webhook-whatsapp-meta", msg, ...dados }));

Deno.serve(async (req) => {
  try {
    return await processarWebhook(req, {
      repo,
      fetch,
      verifyToken: Deno.env.get("META_WEBHOOK_VERIFY_TOKEN"),
      appSecret: Deno.env.get("META_APP_SECRET"),
      openaiApiKey: Deno.env.get("OPENAI_API_KEY"),
      openaiModelo: Deno.env.get("OPENAI_MODEL") ?? MODELO_AGENTE_PADRAO,
      crmBaseUrl: Deno.env.get("CRM_BASE_URL"),
      graphVersion: Deno.env.get("META_GRAPH_VERSION") ?? GRAPH_VERSION_PADRAO,
      emSegundoPlano: edgeRuntime ? (tarefa) => edgeRuntime.waitUntil(tarefa) : undefined,
      log,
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

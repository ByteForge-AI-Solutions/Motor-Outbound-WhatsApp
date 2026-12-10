import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { processarWebhook } from "../supabase/functions/webhook-whatsapp-meta/handler.ts";
import { RepositorioMemoria } from "./helpers/repositorio-memoria";

const SECRET = "segredo-app-meta-teste-abcdef123456";
const VERIFY = "verify-token-de-teste";
const PNID = "1111111111";

function corpoMensagem(texto: string, id = "wamid.in.1", tipo = "text") {
  const msg =
    tipo === "button"
      ? { from: "5565999991234", id, timestamp: "1733600000", type: "button", button: { text: texto, payload: texto } }
      : { from: "5565999991234", id, timestamp: "1733600000", type: "text", text: { body: texto } };
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: PNID }, messages: [msg] } }] }],
  });
}

async function cenario(opcoes: { handoff?: boolean; crmOk?: boolean } = {}) {
  const repo = new RepositorioMemoria();
  const { org } = await repo.criarOrganizacao({
    whatsapp_phone_number_id: PNID,
    crm_webhook_url: "https://crm.exemplo.com/hook",
    crm_webhook_token: "crm-token",
  });
  const campanha = repo.adicionarCampanha(org.id, { nome: "Revisão INSS", handoff_automatico: opcoes.handoff ?? true });
  const lead = repo.adicionarLead(campanha, {
    nome: "Maria",
    telefone_e164: "5565999991234",
    empresa: "ACME",
    segmento: "previdenciario",
    dados_extras: { cidade: "Cuiabá" },
  });
  const fetchFn = vi.fn().mockResolvedValue(new Response("{}", { status: opcoes.crmOk === false ? 500 : 200 }));
  const enviar = (corpo: string, assinatura = `sha256=${createHmac("sha256", SECRET).update(corpo).digest("hex")}`) =>
    processarWebhook(
      new Request("https://x/webhook-whatsapp-meta", { method: "POST", body: corpo, headers: { "x-hub-signature-256": assinatura } }),
      { repo, fetch: fetchFn, verifyToken: VERIFY, appSecret: SECRET },
    );
  return { repo, org, lead, fetchFn, enviar };
}

describe("webhook-whatsapp-meta", () => {
  it("GET responde hub.challenge com verify token correto", async () => {
    const deps = { repo: new RepositorioMemoria(), fetch: vi.fn(), verifyToken: VERIFY, appSecret: SECRET };
    const ok = await processarWebhook(
      new Request(`https://x/w?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=12345`),
      deps,
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("12345");
    const negado = await processarWebhook(new Request("https://x/w?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1"), deps);
    expect(negado.status).toBe(403);
  });

  it("POST com assinatura inválida é rejeitado sem tocar no banco", async () => {
    const { enviar, repo } = await cenario();
    const r = await enviar(corpoMensagem("oi"), "sha256=" + "0".repeat(64));
    expect(r.status).toBe(401);
    expect(repo.mensagens).toHaveLength(0);
  });

  it("resposta do lead vai para o inbox e dispara handoff ao CRM com o payload esperado", async () => {
    const { enviar, repo, lead, fetchFn } = await cenario();
    expect((await enviar(corpoMensagem("Tenho interesse, me liguem"))).status).toBe(200);

    expect(lead.status).toBe("respondido");
    expect(lead.enviado_crm).toBe(true);
    expect(repo.mensagens[0]).toMatchObject({ direcao: "entrada", conteudo: "Tenho interesse, me liguem" });

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://crm.exemplo.com/hook");
    expect(init.headers["x-outbound-webhook-token"]).toBe("crm-token");
    expect(JSON.parse(init.body)).toEqual({
      lead_id: lead.id,
      nome: "Maria",
      telefone: "5565999991234",
      empresa: "ACME",
      segmento: "previdenciario",
      campanha_nome: "Revisão INSS",
      primeira_resposta: "Tenho interesse, me liguem",
      dados_extras: { cidade: "Cuiabá" },
      origem: "resposta_lead",
      resumo_qualificacao: null,
      historico: [
        {
          direcao: "entrada",
          autor: "lead",
          template_nome: null,
          conteudo: "Tenho interesse, me liguem",
          created_at: expect.any(String),
        },
      ],
    });
  });

  it("handoff acontece só uma vez e reentregas do mesmo wamid são ignoradas", async () => {
    const { enviar, repo, fetchFn } = await cenario();
    await enviar(corpoMensagem("Oi", "wamid.a"));
    await enviar(corpoMensagem("Oi", "wamid.a"));
    await enviar(corpoMensagem("Pode ligar amanhã", "wamid.b"));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(repo.mensagens).toHaveLength(2);
  });

  it("falha no CRM libera o lead para reenvio manual", async () => {
    const { enviar, lead } = await cenario({ crmOk: false });
    await enviar(corpoMensagem("Tenho interesse"));
    expect(lead.enviado_crm).toBe(false);
  });

  it("sem handoff automático não chama o CRM", async () => {
    const { enviar, fetchFn } = await cenario({ handoff: false });
    await enviar(corpoMensagem("Tenho interesse"));
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    ["parar", "text", "palavra_chave"],
    ["Não tenho interesse", "text", "palavra_chave"],
    ["Parar promoções", "button", "botao_meta"],
  ])("opt-out '%s' (%s) vai para a blacklist e não chama o CRM", async (texto, tipo, motivo) => {
    const { enviar, repo, lead, fetchFn } = await cenario();
    await enviar(corpoMensagem(texto, "wamid.x", tipo));
    expect(lead.status).toBe("bloqueado_optout");
    expect(repo.optouts).toEqual([{ organizacao_id: lead.organizacao_id, telefone_e164: lead.telefone_e164, motivo }]);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

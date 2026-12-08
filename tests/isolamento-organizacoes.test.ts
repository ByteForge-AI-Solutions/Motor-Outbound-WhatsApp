import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { processarBridge } from "../supabase/functions/api-crm-bridge/handler.ts";
import { processarWebhook } from "../supabase/functions/webhook-whatsapp-meta/handler.ts";
import type { Campanha, Lead, Organizacao } from "@shared/tipos.ts";
import { RepositorioMemoria } from "./helpers/repositorio-memoria";

const BASE = "https://projeto.supabase.co/functions/v1/api-crm-bridge";
const APP_SECRET = "segredo-do-app-meta-para-testes-123";

function chamar(repo: RepositorioMemoria, apiKey: string | null, metodo: string, rota: string, corpo?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey !== null) headers["x-org-api-key"] = apiKey;
  const req = new Request(`${BASE}${rota}`, {
    method: metodo,
    headers,
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return processarBridge(req, { repo, fetch: vi.fn(), graphVersion: "v21.0", origensPermitidas: [] });
}

describe("isolamento entre organizações — api-crm-bridge", () => {
  let repo: RepositorioMemoria;
  let orgA: Organizacao, orgB: Organizacao;
  let chaveA: string, chaveB: string;
  let campanhaA: Campanha, campanhaB: Campanha;
  let leadB: Lead;

  beforeEach(async () => {
    repo = new RepositorioMemoria();
    ({ org: orgA, apiKey: chaveA } = await repo.criarOrganizacao({
      nome: "Escritório A",
      whatsapp_phone_number_id: "1111111111",
      whatsapp_access_token: "token-a",
    }));
    ({ org: orgB, apiKey: chaveB } = await repo.criarOrganizacao({
      nome: "Escritório B",
      whatsapp_phone_number_id: "2222222222",
      whatsapp_access_token: "token-b",
    }));
    campanhaA = repo.adicionarCampanha(orgA.id, { nome: "Campanha A", enviados: 10 });
    campanhaB = repo.adicionarCampanha(orgB.id, { nome: "Campanha B", enviados: 99 });
    leadB = repo.adicionarLead(campanhaB, { respondido_em: new Date().toISOString(), status: "respondido" });
  });

  it("rejeita requisições sem chave, com chave inválida ou de organização inativa", async () => {
    expect((await chamar(repo, null, "GET", "/resumo")).status).toBe(401);
    expect((await chamar(repo, "mob_invalida", "GET", "/resumo")).status).toBe(401);
    orgA.ativo = false;
    expect((await chamar(repo, chaveA, "GET", "/resumo")).status).toBe(401);
  });

  it("rejeita o segredo de A combinado com o id de B (chave forjada)", async () => {
    const idB = orgB.id.replace(/-/g, "");
    const segredoA = chaveA.split("_")[2];
    const forjada = `mob_${idB}_${segredoA}`;
    expect((await chamar(repo, forjada, "GET", "/resumo")).status).toBe(401);
  });

  it("GET /resumo retorna apenas dados da própria organização", async () => {
    const r = await chamar(repo, chaveA, "GET", "/resumo");
    expect(r.status).toBe(200);
    const corpo = await r.json();
    expect(corpo.organizacao.id).toBe(orgA.id);
    expect(corpo.campanhas.map((c: Campanha) => c.id)).toEqual([campanhaA.id]);
    expect(corpo.metricas.enviados).toBe(10);
  });

  it("PATCH /campanhas não altera campanha de outra organização", async () => {
    const r = await chamar(repo, chaveA, "PATCH", "/campanhas", { id: campanhaB.id, acao: "iniciar" });
    expect(r.status).toBe(404);
    expect(campanhaB.status).toBe("rascunho");
  });

  it("POST /campanhas ignora organizacao_id enviado no corpo", async () => {
    const r = await chamar(repo, chaveA, "POST", "/campanhas", {
      nome: "Nova",
      template_nome: "prospeccao_v1",
      organizacao_id: orgB.id,
    });
    // O schema é estrito: campos desconhecidos (como organizacao_id) são recusados.
    expect(r.status).toBe(422);
    expect(repo.campanhas.filter((c) => c.organizacao_id === orgB.id)).toHaveLength(1);

    const ok = await chamar(repo, chaveA, "POST", "/campanhas", { nome: "Nova", template_nome: "prospeccao_v1" });
    expect(ok.status).toBe(201);
    expect((await ok.json()).campanha.organizacao_id).toBe(orgA.id);
  });

  it("POST /importar-lote não importa leads em campanha de outra organização", async () => {
    const r = await chamar(repo, chaveA, "POST", "/importar-lote", {
      campanha_id: campanhaB.id,
      leads: [{ nome: "João", telefone: "65999991111" }],
    });
    expect(r.status).toBe(404);
    expect(repo.leads.filter((l) => l.campanha_id === campanhaB.id)).toHaveLength(1);
  });

  it("blacklist de uma organização não afeta a importação de outra", async () => {
    await repo.registrarOptout(orgB.id, "5565999991111", "manual");
    const r = await chamar(repo, chaveA, "POST", "/importar-lote", {
      campanha_id: campanhaA.id,
      leads: [{ nome: "João", telefone: "65999991111" }],
    });
    const corpo = await r.json();
    expect(corpo.importados).toBe(1);
    expect(corpo.detalhes_ignorados.optout).toBe(0);
  });

  it("GET /inbox não expõe conversas nem leads de outra organização", async () => {
    const lista = await (await chamar(repo, chaveA, "GET", "/inbox")).json();
    expect(lista.itens).toEqual([]);
    const conversa = await chamar(repo, chaveA, "GET", `/inbox?lead_id=${leadB.id}`);
    expect(conversa.status).toBe(404);
  });

  it("POST /responder não age sobre lead de outra organização", async () => {
    for (const acao of ["bloquear_optout", "reenviar_crm", "marcar_lida"]) {
      const r = await chamar(repo, chaveA, "POST", "/responder", { acao, lead_id: leadB.id });
      expect(r.status).toBe(404);
    }
    const msg = await chamar(repo, chaveA, "POST", "/responder", { acao: "mensagem", lead_id: leadB.id, texto: "oi" });
    expect(msg.status).toBe(404);
    expect(repo.optouts).toHaveLength(0);
    expect(leadB.status).toBe("respondido");
  });

  it("a própria organização consegue agir sobre seu lead", async () => {
    const r = await chamar(repo, chaveB, "POST", "/responder", { acao: "bloquear_optout", lead_id: leadB.id });
    expect(r.status).toBe(200);
    expect(repo.optouts).toEqual([{ organizacao_id: orgB.id, telefone_e164: leadB.telefone_e164, motivo: "manual" }]);
  });
});

describe("isolamento entre organizações — webhook", () => {
  const assinar = (b: string) => `sha256=${createHmac("sha256", APP_SECRET).update(b).digest("hex")}`;

  function evento(phoneNumberId: string, valor: Record<string, unknown>) {
    return JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba",
          changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: phoneNumberId }, ...valor } }],
        },
      ],
    });
  }

  it("resposta recebida no número de B nunca é atribuída a lead de A com o mesmo telefone", async () => {
    const repo = new RepositorioMemoria();
    const { org: orgA } = await repo.criarOrganizacao({ whatsapp_phone_number_id: "1111111111" });
    const { org: orgB } = await repo.criarOrganizacao({ whatsapp_phone_number_id: "2222222222" });
    const leadA = repo.adicionarLead(repo.adicionarCampanha(orgA.id), { telefone_e164: "5565999991234", wamid: "wamid.A" });
    const leadB = repo.adicionarLead(repo.adicionarCampanha(orgB.id, { handoff_automatico: false }), {
      telefone_e164: "5565999991234",
      wamid: "wamid.B",
    });

    const corpo = evento("2222222222", {
      messages: [{ from: "556599991234", id: "wamid.in.1", timestamp: "1733600000", type: "text", text: { body: "Tenho interesse" } }],
    });
    const r = await processarWebhook(
      new Request("https://x/webhook", { method: "POST", body: corpo, headers: { "x-hub-signature-256": assinar(corpo) } }),
      { repo, fetch: vi.fn(), verifyToken: "v", appSecret: APP_SECRET },
    );
    expect(r.status).toBe(200);
    expect(repo.mensagens).toHaveLength(1);
    expect(repo.mensagens[0].lead_id).toBe(leadB.id);
    expect(repo.mensagens[0].organizacao_id).toBe(orgB.id);
    expect(leadA.status).toBe("enviado");
  });

  it("status com wamid de A recebido pelo número de B é ignorado", async () => {
    const repo = new RepositorioMemoria();
    const { org: orgA } = await repo.criarOrganizacao({ whatsapp_phone_number_id: "1111111111" });
    await repo.criarOrganizacao({ whatsapp_phone_number_id: "2222222222" });
    const leadA = repo.adicionarLead(repo.adicionarCampanha(orgA.id), { wamid: "wamid.A" });

    const corpo = evento("2222222222", { statuses: [{ id: "wamid.A", status: "read", timestamp: "1733600000", recipient_id: "5565999990000" }] });
    const r = await processarWebhook(
      new Request("https://x/webhook", { method: "POST", body: corpo, headers: { "x-hub-signature-256": assinar(corpo) } }),
      { repo, fetch: vi.fn(), verifyToken: "v", appSecret: APP_SECRET },
    );
    expect((await r.json()).ignorados).toBe(1);
    expect(leadA.status).toBe("enviado");
  });
});

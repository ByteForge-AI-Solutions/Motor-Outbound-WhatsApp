// Suspensão da prospecção ativa (migração 005): o processador não reserva nem envia, a API recusa
// campanhas, importação e template avulso com 423 antes de autenticar, gravar ou chamar a Meta, e o
// atendimento receptivo, o opt-out e as leituras continuam. Dados fictícios.
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { processarBridge } from "../supabase/functions/api-crm-bridge/handler.ts";
import { processarFila } from "../supabase/functions/processar-fila-disparo/handler.ts";
import { processarWebhook } from "../supabase/functions/webhook-whatsapp-meta/handler.ts";
import { EXIGENCIA_ROTA, lerControleSeguro } from "@shared/suspensao.ts";
import type { Campanha, FollowupReservado, Lead, LeadReservado, Organizacao } from "@shared/tipos.ts";
import { RepositorioMemoria } from "./helpers/repositorio-memoria";

const TOKEN = "t".repeat(40);
const BASE = "https://projeto.supabase.co/functions/v1/api-crm-bridge";
const PNID = "1111111111";
const SECRET = "segredo-app-meta-teste-abcdef123456";
const TEL = "5565999990001"; // fictício

const ESCRITAS = ["criarCampanha", "atualizarCampanha", "inserirLeads", "registrarSaida", "reservarLote", "reservarFollowups"];

function leadReservado(id: string): LeadReservado {
  return {
    lead_id: id,
    organizacao_id: "org-1",
    campanha_id: "camp-1",
    nome: "Lead Sintético",
    telefone_e164: TEL,
    empresa: "Empresa Fictícia",
    segmento: null,
    dados_extras: {},
    tentativas: 1,
    template_nome: "prospeccao_v1",
    template_idioma: "pt_BR",
    variaveis_mapeamento: ["primeiro_nome"],
    whatsapp_phone_number_id: PNID,
    whatsapp_access_token: "token",
  };
}

function followup(id: string): FollowupReservado {
  return {
    lead_id: id,
    organizacao_id: "org-1",
    campanha_id: "camp-1",
    nome: "Lead Sintético",
    telefone_e164: TEL,
    empresa: "Empresa Fictícia",
    segmento: null,
    dados_extras: {},
    etapa: 1,
    tentativas: 1,
    whatsapp_phone_number_id: PNID,
    whatsapp_access_token: "token",
  };
}

const metaOk = () => vi.fn().mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: "wamid.x" }] }), { status: 200 }));

function processar(repo: RepositorioMemoria, fetchFn: typeof fetch, token: string | null = TOKEN) {
  const headers: Record<string, string> = {};
  if (token !== null) headers["x-cron-token"] = token;
  return processarFila(new Request("https://x/processar-fila-disparo", { method: "POST", headers }), {
    repo,
    fetch: fetchFn,
    cronToken: TOKEN,
    graphVersion: "v21.0",
    loteMaximo: 60,
  });
}

const metodos = (repo: RepositorioMemoria) => repo.chamadas.map((c) => c.metodo);

describe("processar-fila-disparo com a prospecção suspensa", () => {
  const cenarios: Array<[string, (repo: RepositorioMemoria) => void]> = [
    ["envios_liberados = false", (r) => (r.controle = { operacoes_liberadas: false, envios_liberados: false })],
    ["só operações liberadas (envios continuam travados)", (r) => (r.controle = { operacoes_liberadas: true, envios_liberados: false })],
    ["linha de controle ausente", (r) => (r.controle = null)],
    ["erro ao ler o controle (falha fechada)", (r) => (r.falharControle = true)],
  ];

  it.each(cenarios)("%s: nenhum primeiro contato nem follow-up é reservado ou enviado", async (_rotulo, preparar) => {
    const repo = new RepositorioMemoria();
    preparar(repo);
    repo.lote = [leadReservado("l1"), leadReservado("l2")];
    repo.followups = [followup("f1")];
    const fetchFn = metaOk();

    const r = await processar(repo, fetchFn);
    expect(r.status).toBe(200);
    const corpo = await r.json();
    expect(corpo).toMatchObject({ suspenso: true, codigo: "envios_suspensos", reservados: 0, enviados: 0 });
    expect(corpo.followups).toEqual({ reservados: 0, enviados: 0, falhas: 0, devolvidos_fila: 0 });
    expect(fetchFn).not.toHaveBeenCalled(); // nenhuma chamada à Meta
    expect(metodos(repo)).toEqual(["lerControleProspeccao"]); // nada reservado, nada gravado
    expect(repo.lote).toHaveLength(2);
    expect(repo.followups).toHaveLength(1);
  });

  it("o token do cron continua sendo conferido antes de tudo", async () => {
    const repo = new RepositorioMemoria();
    repo.controle = { operacoes_liberadas: false, envios_liberados: false };
    expect((await processar(repo, vi.fn(), null)).status).toBe(401);
    expect(repo.chamadas).toHaveLength(0);
  });

  it("com envios liberados, volta a reservar (a liberação é só pela linha de controle)", async () => {
    const repo = new RepositorioMemoria();
    repo.controle = { operacoes_liberadas: false, envios_liberados: true };
    repo.lote = [leadReservado("l1")];
    const fetchFn = metaOk();
    const corpo = await (await processar(repo, fetchFn)).json();
    expect(corpo.suspenso).toBeUndefined();
    expect(corpo.enviados).toBe(1);
    expect(metodos(repo).slice(0, 2)).toEqual(["lerControleProspeccao", "reservarLote"]);
  });
});

describe("api-crm-bridge com a prospecção suspensa", () => {
  let repo: RepositorioMemoria;
  let org: Organizacao;
  let chave: string;
  let campanha: Campanha;
  let lead: Lead;
  let fetchFn: ReturnType<typeof metaOk>;

  const chamar = (metodo: string, rota: string, corpo?: unknown, comChave = true) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (comChave) headers["x-org-api-key"] = chave;
    return processarBridge(
      new Request(`${BASE}${rota}`, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) }),
      { repo, fetch: fetchFn, graphVersion: "v21.0", origensPermitidas: [] },
    );
  };

  beforeEach(async () => {
    repo = new RepositorioMemoria();
    ({ org, apiKey: chave } = await repo.criarOrganizacao({ whatsapp_phone_number_id: PNID, whatsapp_access_token: "token" }));
    campanha = repo.adicionarCampanha(org.id, { status: "pausada" });
    lead = repo.adicionarLead(campanha, { nome: "Lead Sintético", telefone_e164: TEL });
    repo.controle = { operacoes_liberadas: false, envios_liberados: false };
    fetchFn = metaOk();
  });

  const BLOQUEADAS: Array<[string, string, string, unknown]> = [
    ["criar campanha", "POST", "/campanhas", { nome: "Nova", template_nome: "prospeccao_v1", variaveis_mapeamento: [] }],
    ["ativar campanha", "PATCH", "/campanhas", { id: "", acao: "iniciar" }],
    ["retomar/alterar limites", "PATCH", "/campanhas", { id: "", limite_diario: 50 }],
    ["importar leads", "POST", "/importar-lote", { campanha_id: "", leads: [{ nome: "Lead Sintético", telefone: TEL }] }],
    ["template avulso", "POST", "/templates/enviar", { template: "prospeccao_v1", telefone: TEL, variaveis: {} }],
  ];

  it.each(BLOQUEADAS)("%s: 423 com código identificável, sem gravar nem chamar a Meta", async (_r, metodo, rota, corpo) => {
    const c = JSON.parse(JSON.stringify(corpo).replaceAll('""', JSON.stringify(campanha.id)));
    const antes = JSON.stringify({ campanhas: repo.campanhas, leads: repo.leads, mensagens: repo.mensagens });
    const r = await chamar(metodo, rota, c);
    expect(r.status).toBe(423);
    const { erro } = await r.json();
    expect(erro.codigo).toBe(rota === "/templates/enviar" ? "envios_suspensos" : "operacoes_suspensas");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(metodos(repo).filter((m) => ESCRITAS.includes(m))).toEqual([]);
    expect(metodos(repo)).not.toContain("buscarOrganizacaoPorId"); // recusa antes de autenticar
    expect(JSON.stringify({ campanhas: repo.campanhas, leads: repo.leads, mensagens: repo.mensagens })).toBe(antes);
  });

  it("sem chave também recebe 423 (antes da autenticação): a verificação em produção não depende de segredo", async () => {
    for (const [, metodo, rota, corpo] of BLOQUEADAS) {
      const r = await chamar(metodo, rota, corpo, false);
      expect(r.status, rota).toBe(423);
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("com o controle ilegível, as mesmas rotas ficam travadas (falha fechada)", async () => {
    repo.falharControle = true;
    expect((await chamar("POST", "/importar-lote", { campanha_id: campanha.id, leads: [] })).status).toBe(423);
    expect((await chamar("POST", "/templates/enviar", { template: "prospeccao_v1", telefone: TEL, variaveis: {} })).status).toBe(423);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("liberar só as operações não libera o template avulso", async () => {
    repo.controle = { operacoes_liberadas: true, envios_liberados: false };
    const env = await chamar("POST", "/templates/enviar", { template: "prospeccao_v1", telefone: TEL, variaveis: {} });
    expect(env.status).toBe(423);
    expect((await env.json()).erro.codigo).toBe("envios_suspensos");
    const imp = await chamar("POST", "/importar-lote", { campanha_id: campanha.id, leads: [{ nome: "Outro Sintético", telefone: "5565999990002" }] });
    expect(imp.status).toBe(200);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("leituras continuam: /resumo, /templates, /historico e /inbox", async () => {
    expect((await chamar("GET", "/resumo")).status).toBe(200);
    expect((await chamar("GET", "/templates")).status).toBe(200);
    expect((await chamar("GET", `/historico?lead_id=${lead.id}`)).status).toBe(200);
    expect((await chamar("GET", "/inbox")).status).toBe(200);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("receptivo e opt-out continuam: marcar como lida, bloquear opt-out e responder dentro da janela de 24 h", async () => {
    expect((await chamar("POST", "/responder", { lead_id: lead.id, acao: "marcar_lida" })).status).toBe(200);
    repo.mensagens.push({
      id: "m-entrada", organizacao_id: org.id, lead_id: lead.id, campanha_id: campanha.id,
      direcao: "entrada", autor: "lead", template_nome: null, conteudo: "Olá", wamid: "wamid.in", lida: false,
      created_at: new Date().toISOString(),
    });
    const resp = await chamar("POST", "/responder", { lead_id: lead.id, acao: "mensagem", texto: "Bom dia, aqui é do escritório." });
    expect(resp.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(1); // resposta humana a quem escreveu (janela de 24 h)
    expect((await chamar("POST", "/responder", { lead_id: lead.id, acao: "bloquear_optout" })).status).toBe(200);
    expect(repo.optouts.map((o) => o.telefone_e164)).toEqual([TEL]);
  });

  it("o mapa de rotas travadas cobre exatamente campanhas, importação e template avulso", () => {
    expect(Object.keys(EXIGENCIA_ROTA).sort()).toEqual(["PATCH /campanhas", "POST /campanhas", "POST /importar-lote", "POST /templates/enviar"]);
  });
});

describe("webhook da Meta com a prospecção suspensa (atendimento receptivo preservado)", () => {
  it("resposta do lead entra no inbox, vai ao CRM e opt-out é registrado", async () => {
    const repo = new RepositorioMemoria();
    repo.controle = { operacoes_liberadas: false, envios_liberados: false };
    const { org } = await repo.criarOrganizacao({
      whatsapp_phone_number_id: PNID,
      crm_webhook_url: "https://crm.exemplo.com/hook",
      crm_webhook_token: "crm-token",
    });
    const campanha = repo.adicionarCampanha(org.id, { handoff_automatico: true });
    const lead = repo.adicionarLead(campanha, { nome: "Lead Sintético", telefone_e164: TEL });
    const fetchFn = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const enviar = (texto: string, id: string) => {
      const corpo = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: PNID },
          messages: [{ from: TEL, id, timestamp: "1733600000", type: "text", text: { body: texto } }] } }] }],
      });
      return processarWebhook(
        new Request("https://x/webhook-whatsapp-meta", {
          method: "POST", body: corpo,
          headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(corpo).digest("hex")}` },
        }),
        { repo, fetch: fetchFn, verifyToken: "v", appSecret: SECRET },
      );
    };
    expect((await enviar("Tenho interesse", "wamid.in.1")).status).toBe(200);
    expect(lead.enviado_crm).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1); // handoff ao CRM
    expect((await enviar("PARAR", "wamid.in.2")).status).toBe(200);
    expect(repo.optouts.map((o) => o.telefone_e164)).toContain(TEL);
    expect(metodos(repo)).not.toContain("lerControleProspeccao"); // o receptivo não depende da trava
  });
});

describe("lerControleSeguro", () => {
  it("só true explícito libera", async () => {
    const repo = new RepositorioMemoria();
    repo.controle = { operacoes_liberadas: "true" as unknown as boolean, envios_liberados: 1 as unknown as boolean };
    expect(await lerControleSeguro(repo)).toEqual({ operacoes_liberadas: false, envios_liberados: false });
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { processarBridge } from "../supabase/functions/api-crm-bridge/handler.ts";
import { CATALOGO_TEMPLATES, descreverEnvioTemplate, resolverVariaveis, buscarTemplate } from "@shared/catalogo-templates.ts";
import type { Campanha, Lead, Organizacao } from "@shared/tipos.ts";
import { RepositorioMemoria } from "./helpers/repositorio-memoria";

const BASE = "https://projeto.supabase.co/functions/v1/api-crm-bridge";

describe("catálogo de templates", () => {
  it("contém exatamente os 9 templates aprovados, com categoria e variáveis", () => {
    expect(CATALOGO_TEMPLATES.map((t) => [t.nome, t.categoria, t.variaveis.map((v) => v.nome)])).toEqual([
      ["execucao_fiscal_contato_v8", "MARKETING", ["empresa"]],
      ["tributario_followup_24h_v2", "MARKETING", ["nome"]],
      ["tributario_followup_48h_v2", "MARKETING", ["nome"]],
      ["tributario_followup_72h_v2", "MARKETING", ["nome"]],
      ["tributario_encerramento_v2", "MARKETING", ["nome"]],
      ["tributario_confirmacao_reuniao_v2", "UTILITY", ["nome", "advogado", "data", "horario", "link"]],
      ["tributario_lembrete_24h_v2", "UTILITY", ["nome", "advogado", "horario"]],
      ["tributario_lembrete_1h_v2", "UTILITY", ["nome", "advogado", "horario", "link"]],
      ["tributario_reagendamento_v2", "MARKETING", ["nome"]],
    ]);
    expect(CATALOGO_TEMPLATES.filter((t) => t.cadencia).map((t) => [t.cadencia!.etapa, t.cadencia!.horas_apos_contato])).toEqual([
      [1, 24],
      [2, 48],
      [3, 72],
      [4, 96],
    ]);
    for (const t of CATALOGO_TEMPLATES) expect(t.variaveis.map((v) => v.posicao)).toEqual(t.variaveis.map((_, i) => i + 1));
  });

  it("resolverVariaveis completa nome/empresa a partir do lead e acusa as que faltam", () => {
    const t = buscarTemplate("tributario_lembrete_24h_v2")!;
    expect(resolverVariaveis(t, { advogado: "Dr. João", horario: "14h" }, { nome: "Maria Souza", empresa: null })).toEqual([
      "Maria",
      "Dr. João",
      "14h",
    ]);
    expect(() => resolverVariaveis(t, {}, null)).toThrow(/nome, advogado, horario/);
    expect(descreverEnvioTemplate(t.nome, ["Maria", "Dr. João", "14h"])).toBe(
      "[Template tributario_lembrete_24h_v2: Lembrete 24h antes da reunião.] nome=Maria; advogado=Dr. João; horario=14h",
    );
  });
});

describe("api-crm-bridge — templates e histórico", () => {
  let repo: RepositorioMemoria;
  let org: Organizacao;
  let chave: string;
  let chaveB: string;
  let campanha: Campanha;
  let lead: Lead;
  let leadB: Lead;
  let fetchFn: ReturnType<typeof vi.fn>;

  const chamar = (metodo: string, rota: string, corpo?: unknown, apiKey = chave) =>
    processarBridge(
      new Request(`${BASE}${rota}`, {
        method: metodo,
        headers: { "x-org-api-key": apiKey, "content-type": "application/json" },
        body: corpo === undefined ? undefined : JSON.stringify(corpo),
      }),
      { repo, fetch: fetchFn as unknown as typeof fetch, graphVersion: "v21.0", origensPermitidas: [] },
    );

  beforeEach(async () => {
    repo = new RepositorioMemoria();
    ({ org, apiKey: chave } = await repo.criarOrganizacao({
      whatsapp_phone_number_id: "1111111111",
      whatsapp_access_token: "token-a",
    }));
    const b = await repo.criarOrganizacao({ whatsapp_phone_number_id: "2222222222", whatsapp_access_token: "token-b" });
    chaveB = b.apiKey;
    campanha = repo.adicionarCampanha(org.id, { template_nome: "execucao_fiscal_contato_v8", status: "ativa" });
    lead = repo.adicionarLead(campanha, { nome: "Maria Souza", telefone_e164: "5565999991234", empresa: "ACME" });
    leadB = repo.adicionarLead(repo.adicionarCampanha(b.org.id), { telefone_e164: "5565999995555" });
    fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: "wamid.crm" }] }), { status: 200 }));
  });

  it("GET /templates lista os 9 templates com descrição e variáveis", async () => {
    const r = await chamar("GET", "/templates");
    expect(r.status).toBe(200);
    const { templates } = await r.json();
    expect(templates).toHaveLength(9);
    expect(templates[5]).toMatchObject({
      nome: "tributario_confirmacao_reuniao_v2",
      categoria: "UTILITY",
      descricao: "Confirmação de reunião agendada.",
      variaveis: [
        { posicao: 1, nome: "nome" },
        { posicao: 2, nome: "advogado" },
        { posicao: 3, nome: "data" },
        { posicao: 4, nome: "horario" },
        { posicao: 5, nome: "link" },
      ],
    });
  });

  it("POST /templates/enviar envia a confirmação de reunião com as variáveis na ordem e grava no histórico", async () => {
    const r = await chamar("POST", "/templates/enviar", {
      template: "tributario_confirmacao_reuniao_v2",
      lead_id: lead.id,
      variaveis: { advogado: "Dr. João Dias", data: "12/12/2026", horario: "14h30", link: "https://meet.exemplo.com/abc" },
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      ok: true,
      wamid: "wamid.crm",
      lead_id: lead.id,
      historico_registrado: true,
      variaveis: { nome: "Maria", advogado: "Dr. João Dias", data: "12/12/2026", horario: "14h30", link: "https://meet.exemplo.com/abc" },
    });

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://graph.facebook.com/v21.0/1111111111/messages");
    expect(JSON.parse(init.body).template).toEqual({
      name: "tributario_confirmacao_reuniao_v2",
      language: { code: "pt_BR" },
      components: [
        {
          type: "body",
          parameters: ["Maria", "Dr. João Dias", "12/12/2026", "14h30", "https://meet.exemplo.com/abc"].map((text) => ({ type: "text", text })),
        },
      ],
    });
    expect(repo.mensagens).toEqual([
      expect.objectContaining({ direcao: "saida", autor: "crm", template_nome: "tributario_confirmacao_reuniao_v2", wamid: "wamid.crm" }),
    ]);
  });

  it("POST /templates/enviar aceita telefone; sem lead correspondente envia sem histórico", async () => {
    const r = await chamar("POST", "/templates/enviar", {
      template: "tributario_lembrete_1h_v2",
      telefone: "(65) 98888-7777",
      variaveis: { nome: "Carlos", advogado: "Dra. Ana", horario: "10h", link: "https://meet.exemplo.com/x" },
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ telefone: "5565988887777", lead_id: null, historico_registrado: false });
    expect(repo.mensagens).toHaveLength(0);
  });

  it("valida variáveis ausentes e desconhecidas sem chamar a Meta", async () => {
    const faltando = await chamar("POST", "/templates/enviar", {
      template: "tributario_lembrete_24h_v2",
      telefone: "65988887777",
      variaveis: { horario: "10h" },
    });
    expect(faltando.status).toBe(422);
    expect((await faltando.json()).erro).toMatchObject({ codigo: "variaveis_ausentes", faltando: ["nome", "advogado"] });

    const desconhecida = await chamar("POST", "/templates/enviar", {
      template: "tributario_reagendamento_v2",
      lead_id: lead.id,
      variaveis: { advogado: "x" },
    });
    expect(desconhecida.status).toBe(422);
    expect((await desconhecida.json()).erro.codigo).toBe("variaveis_desconhecidas");

    const inexistente = await chamar("POST", "/templates/enviar", { template: "outro_template", lead_id: lead.id });
    expect(inexistente.status).toBe(422);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("bloqueia envio para contato em opt-out", async () => {
    await repo.registrarOptout(org.id, lead.telefone_e164, "agente_ia");
    const r = await chamar("POST", "/templates/enviar", { template: "tributario_reagendamento_v2", lead_id: lead.id });
    expect(r.status).toBe(409);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("não envia nem lê histórico de lead de outra organização", async () => {
    const envio = await chamar("POST", "/templates/enviar", { template: "tributario_reagendamento_v2", lead_id: leadB.id });
    expect(envio.status).toBe(404);
    expect((await chamar("GET", `/historico?lead_id=${leadB.id}`)).status).toBe(404);
    expect((await chamar("GET", `/historico?lead_id=${leadB.id}`, undefined, chaveB)).status).toBe(200);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("GET /historico devolve mensagens com autor, estado da IA e da cadência", async () => {
    await repo.registrarSaida({
      organizacaoId: org.id,
      leadId: lead.id,
      campanhaId: campanha.id,
      conteudo: "[Template execucao_fiscal_contato_v8: Primeiro contato ativo.] empresa=ACME",
      wamid: "w1",
      autor: "campanha",
      templateNome: "execucao_fiscal_contato_v8",
    });
    const porId = await (await chamar("GET", `/historico?lead_id=${lead.id}`)).json();
    expect(porId.cadencia).toEqual({ etapa: 0, ultimo_envio_em: null, encerrada_motivo: null, proximo_template: "tributario_followup_24h_v2" });
    expect(porId.atendimento).toMatchObject({ ia_pausada: false, enviado_crm: false });
    expect(porId.mensagens).toEqual([expect.objectContaining({ autor: "campanha", template_nome: "execucao_fiscal_contato_v8" })]);

    const porTelefone = await (await chamar("GET", "/historico?telefone=65999991234")).json();
    expect(porTelefone.lead.id).toBe(lead.id);
    expect((await chamar("GET", "/historico")).status).toBe(422);
  });

  it("POST /campanhas com template do catálogo preenche o mapeamento e confere a quantidade", async () => {
    const ok = await chamar("POST", "/campanhas", { nome: "Fiscal", template_nome: "execucao_fiscal_contato_v8" });
    expect(ok.status).toBe(201);
    expect((await ok.json()).campanha.variaveis_mapeamento).toEqual(["empresa"]);

    const errado = await chamar("POST", "/campanhas", {
      nome: "Fiscal",
      template_nome: "execucao_fiscal_contato_v8",
      variaveis_mapeamento: ["empresa", "nome"],
    });
    expect(errado.status).toBe(422);
  });

  it("mensagem enviada por operador pausa a IA no lead", async () => {
    repo.mensagens.push({
      id: "m1",
      organizacao_id: org.id,
      lead_id: lead.id,
      campanha_id: campanha.id,
      direcao: "entrada",
      autor: "lead",
      template_nome: null,
      conteudo: "Oi",
      wamid: "in1",
      lida: false,
      created_at: new Date().toISOString(),
    });
    const r = await chamar("POST", "/responder", { acao: "mensagem", lead_id: lead.id, texto: "Olá, aqui é o Dr. João" });
    expect(r.status).toBe(200);
    expect(lead).toMatchObject({ ia_pausada: true, ia_pausada_motivo: "operador" });
    expect(repo.mensagens.at(-1)).toMatchObject({ autor: "operador" });
  });
});

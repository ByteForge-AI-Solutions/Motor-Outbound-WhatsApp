import { describe, expect, it, vi } from "vitest";
import { processarFila } from "../supabase/functions/processar-fila-disparo/handler.ts";
import type { FollowupReservado, LeadReservado } from "@shared/tipos.ts";
import { RepositorioMemoria } from "./helpers/repositorio-memoria";

const TOKEN = "t".repeat(40);

function reservado(id: string, dados: Partial<LeadReservado> = {}): LeadReservado {
  return {
    lead_id: id,
    organizacao_id: "org-1",
    campanha_id: "camp-1",
    nome: "Maria Silva",
    telefone_e164: "5565999991234",
    empresa: "ACME",
    segmento: null,
    dados_extras: {},
    tentativas: 1,
    template_nome: "prospeccao_v1",
    template_idioma: "pt_BR",
    variaveis_mapeamento: ["primeiro_nome"],
    whatsapp_phone_number_id: "1111111111",
    whatsapp_access_token: "token",
    ...dados,
  };
}

const respostaMeta = (status: number, corpo: unknown) =>
  new Response(JSON.stringify(corpo), { status, headers: { "content-type": "application/json" } });

function executar(repo: RepositorioMemoria, fetchFn: typeof fetch, token: string | null = TOKEN, cronToken = TOKEN) {
  const headers: Record<string, string> = {};
  if (token !== null) headers["x-cron-token"] = token;
  return processarFila(new Request("https://x/processar-fila-disparo", { method: "POST", headers }), {
    repo,
    fetch: fetchFn,
    cronToken,
    graphVersion: "v21.0",
    loteMaximo: 60,
  });
}

describe("processar-fila-disparo", () => {
  it("exige x-cron-token válido", async () => {
    const repo = new RepositorioMemoria();
    expect((await executar(repo, vi.fn(), null)).status).toBe(401);
    expect((await executar(repo, vi.fn(), "errado".repeat(8))).status).toBe(401);
    expect(repo.chamadas).toHaveLength(0);
  });

  it("recusa operar com CRON_TOKEN configurado com menos de 32 caracteres", async () => {
    const curto = "a".repeat(31);
    const r = await executar(new RepositorioMemoria(), vi.fn(), curto, curto);
    expect(r.status).toBe(500);
  });

  it("envia o template e grava o wamid", async () => {
    const repo = new RepositorioMemoria();
    repo.lote = [reservado("l1")];
    const fetchFn = vi.fn().mockResolvedValue(respostaMeta(200, { messages: [{ id: "wamid.ok" }] }));
    const r = await executar(repo, fetchFn);
    expect(await r.json()).toMatchObject({ reservados: 1, enviados: 1, falhas: 0 });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://graph.facebook.com/v21.0/1111111111/messages");
    expect(init.headers.Authorization).toBe("Bearer token");
    expect(JSON.parse(init.body).template.components[0].parameters[0].text).toBe("Maria");
    expect(repo.chamadas).toContainEqual({ metodo: "marcarEnviado", args: ["l1", "wamid.ok"] });
  });

  it("no erro 130429 pausa a campanha e devolve todos os leads do número à fila sem perder nenhum", async () => {
    const repo = new RepositorioMemoria();
    repo.lote = [
      reservado("l1"),
      reservado("l2"),
      reservado("l3", { campanha_id: "camp-2" }), // mesmo número, outra campanha
      reservado("l4", { campanha_id: "camp-3", whatsapp_phone_number_id: "2222222222" }), // outro escritório
    ];
    const fetchFn = vi.fn(async (url: string) =>
      url.includes("1111111111")
        ? respostaMeta(400, { error: { code: 130429, message: "Rate limit hit" } })
        : respostaMeta(200, { messages: [{ id: "wamid.l4" }] }),
    );
    const corpo = await (await executar(repo, fetchFn as unknown as typeof fetch)).json();

    expect(fetchFn).toHaveBeenCalledTimes(2); // l1 (falhou) e l4 (outro número)
    expect(corpo).toMatchObject({ enviados: 1, falhas: 0, devolvidos_fila: 3 });
    expect(repo.chamadas).toContainEqual({ metodo: "liberarLeads", args: [["l1", "l2", "l3"], true] });
    const pausas = repo.chamadas.filter((c) => c.metodo === "pausarCampanhaPorSistema");
    expect(pausas.map((p) => p.args[0])).toEqual(["camp-1"]);
    expect(repo.chamadas.some((c) => c.metodo === "marcarFalha")).toBe(false);
  });

  it("HTTP 429 também pausa a campanha", async () => {
    const repo = new RepositorioMemoria();
    repo.lote = [reservado("l1")];
    await executar(repo, vi.fn().mockResolvedValue(respostaMeta(429, {})));
    expect(repo.chamadas.map((c) => c.metodo)).toContain("pausarCampanhaPorSistema");
    expect(repo.chamadas).toContainEqual({ metodo: "liberarLeads", args: [["l1"], true] });
  });

  it("erro do destinatário marca o lead como falhou; erro transitório devolve à fila", async () => {
    const repo = new RepositorioMemoria();
    repo.lote = [reservado("l1"), reservado("l2"), reservado("l3", { tentativas: 3 })];
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(respostaMeta(400, { error: { code: 131026, message: "Undeliverable" } }))
      .mockResolvedValueOnce(respostaMeta(503, {}))
      .mockResolvedValueOnce(respostaMeta(503, {}));
    const corpo = await (await executar(repo, fetchFn)).json();
    expect(corpo).toMatchObject({ falhas: 2, devolvidos_fila: 1 });
    expect(repo.chamadas).toContainEqual({ metodo: "liberarLeads", args: [["l2"], false] });
    expect(repo.chamadas.filter((c) => c.metodo === "marcarFalha").map((c) => c.args[0])).toEqual(["l1", "l3"]);
  });

  it("mapeamento inválido marca falha sem chamar a Meta", async () => {
    const repo = new RepositorioMemoria();
    repo.lote = [reservado("l1", { variaveis_mapeamento: ["segmento"] })];
    const fetchFn = vi.fn();
    await executar(repo, fetchFn);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(repo.chamadas.find((c) => c.metodo === "marcarFalha")?.args[1]).toBe("mapeamento_invalido");
  });

  it("grava o template do primeiro contato no histórico do lead", async () => {
    const repo = new RepositorioMemoria();
    repo.lote = [reservado("l1", { template_nome: "execucao_fiscal_contato_v8", variaveis_mapeamento: ["empresa"] })];
    await executar(repo, vi.fn().mockResolvedValue(respostaMeta(200, { messages: [{ id: "wamid.ok" }] })));
    expect(repo.chamadas.find((c) => c.metodo === "registrarSaida")?.args[0]).toEqual({
      organizacaoId: "org-1",
      leadId: "l1",
      campanhaId: "camp-1",
      conteudo: "[Template execucao_fiscal_contato_v8: Primeiro contato ativo.] empresa=ACME",
      wamid: "wamid.ok",
      autor: "campanha",
      templateNome: "execucao_fiscal_contato_v8",
    });
  });
});

function followup(id: string, dados: Partial<FollowupReservado> = {}): FollowupReservado {
  return {
    lead_id: id,
    organizacao_id: "org-1",
    campanha_id: "camp-1",
    nome: "Maria Silva",
    telefone_e164: "5565999991234",
    empresa: "ACME",
    segmento: null,
    dados_extras: {},
    etapa: 1,
    tentativas: 1,
    whatsapp_phone_number_id: "1111111111",
    whatsapp_access_token: "token",
    ...dados,
  };
}

describe("processar-fila-disparo — cadência de follow-up", () => {
  it.each([
    [1, "tributario_followup_24h_v2"],
    [2, "tributario_followup_48h_v2"],
    [3, "tributario_followup_72h_v2"],
    [4, "tributario_encerramento_v2"],
  ])("etapa %i envia %s com o primeiro nome e avança a cadência", async (etapa, template) => {
    const repo = new RepositorioMemoria();
    repo.followups = [followup("f1", { etapa })];
    const fetchFn = vi.fn().mockResolvedValue(respostaMeta(200, { messages: [{ id: "wamid.fup" }] }));
    const corpo = await (await executar(repo, fetchFn)).json();

    expect(corpo.followups).toEqual({ reservados: 1, enviados: 1, falhas: 0, devolvidos_fila: 0 });
    const enviado = JSON.parse(fetchFn.mock.calls[0][1].body);
    expect(enviado.template).toEqual({
      name: template,
      language: { code: "pt_BR" },
      components: [{ type: "body", parameters: [{ type: "text", text: "Maria" }] }],
    });
    expect(repo.chamadas.find((c) => c.metodo === "registrarFollowupEnviado")?.args[0]).toMatchObject({
      leadId: "f1",
      etapa,
      wamid: "wamid.fup",
      templateNome: template,
    });
  });

  it("usa só a capacidade que sobrou depois do primeiro contato", async () => {
    const repo = new RepositorioMemoria();
    repo.lote = [reservado("l1"), reservado("l2")];
    await executar(repo, vi.fn().mockResolvedValue(respostaMeta(200, { messages: [{ id: "w" }] })));
    expect(repo.chamadas).toContainEqual({ metodo: "reservarFollowups", args: [58] });
  });

  it("rate limit no primeiro contato segura os follow-ups do mesmo número sem consumir tentativa", async () => {
    const repo = new RepositorioMemoria();
    repo.lote = [reservado("l1")];
    repo.followups = [followup("f1"), followup("f2", { whatsapp_phone_number_id: "2222222222", campanha_id: "camp-9" })];
    const fetchFn = vi.fn(async (url: string) =>
      url.includes("1111111111")
        ? respostaMeta(400, { error: { code: 130429, message: "Rate limit hit" } })
        : respostaMeta(200, { messages: [{ id: "wamid.f2" }] })
    );
    const corpo = await (await executar(repo, fetchFn as unknown as typeof fetch)).json();
    expect(fetchFn).toHaveBeenCalledTimes(2); // l1 (rate limit) e f2 (outro número)
    expect(corpo.followups).toMatchObject({ enviados: 1, devolvidos_fila: 1 });
    expect(repo.chamadas).toContainEqual({ metodo: "liberarFollowups", args: [["f1"], true] });
  });

  it("erro do destinatário encerra a cadência; erro transitório devolve com tentativa", async () => {
    const repo = new RepositorioMemoria();
    repo.followups = [followup("f1"), followup("f2"), followup("f3", { tentativas: 3 })];
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(respostaMeta(400, { error: { code: 131026, message: "Undeliverable" } }))
      .mockResolvedValueOnce(respostaMeta(503, {}))
      .mockResolvedValueOnce(respostaMeta(503, {}));
    const corpo = await (await executar(repo, fetchFn)).json();
    expect(corpo.followups).toMatchObject({ falhas: 2, devolvidos_fila: 1 });
    expect(repo.chamadas.filter((c) => c.metodo === "encerrarCadenciaPorFalha").map((c) => c.args[0])).toEqual(["f1", "f3"]);
    expect(repo.chamadas).toContainEqual({ metodo: "liberarFollowups", args: [["f2"], false] });
  });
});

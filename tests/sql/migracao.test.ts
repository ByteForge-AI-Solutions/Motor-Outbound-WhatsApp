// Executa a migração real em um Postgres embarcado (PGlite) e valida as
// funções SQL: reserva da fila, limites, blacklist, contadores, isolamento e RLS.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const lerMigracao = (arquivo: string) =>
  readFileSync(fileURLToPath(new URL(`../../supabase/migrations/${arquivo}`, import.meta.url)), "utf8");
const MIGRACAO = lerMigracao("001_motor_outbound_multitenant.sql");
const MIGRACAO_002 = lerMigracao("002_catalogo_cadencia_agente_ia.sql");
const MIGRACAO_003 = lerMigracao("003_janela_disparo_padrao.sql");
const MIGRACAO_004 = lerMigracao("004_fuso_brasilia_janela_disparo.sql");
const HASH = "a".repeat(64);

let db: PGlite;

async function um<T>(sql: string, params: unknown[] = []): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0];
}
async function todos<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}

async function criarOrg(slug: string, pnid: string | null = `pn-${slug}`) {
  return (
    await um<{ id: string }>(
      `insert into public.organizacoes (nome, slug, api_key_hash, whatsapp_phone_number_id, whatsapp_access_token)
       values ($1, $1, $2, $3, 'token') returning id`,
      [slug, HASH, pnid],
    )
  ).id;
}

async function criarCampanha(orgId: string, extra: Record<string, unknown> = {}) {
  const c = {
    status: "ativa",
    limite_diario: 250,
    lote_por_minuto: 15,
    horario_inicio: "00:00",
    horario_fim: "23:59:59",
    dias_semana: [1, 2, 3, 4, 5, 6, 7],
    handoff_automatico: true,
    template_nome: "prospeccao_v1",
    ...extra,
  };
  return (
    await um<{ id: string }>(
      `insert into public.campanhas (organizacao_id, nome, template_nome, status, limite_diario, lote_por_minuto,
                                     horario_inicio, horario_fim, dias_semana, handoff_automatico)
       values ($1, 'Campanha', $9, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [orgId, c.status, c.limite_diario, c.lote_por_minuto, c.horario_inicio, c.horario_fim, c.dias_semana, c.handoff_automatico, c.template_nome],
    )
  ).id;
}

/** Insere n leads com created_at crescente (ordem determinística na fila). */
async function criarLeads(orgId: string, campanhaId: string, n: number, inicio = 0) {
  for (let i = 0; i < n; i++) {
    const tel = `55659${String(10000000 + inicio + i)}`;
    await db.query(
      `insert into public.leads_outbound (organizacao_id, campanha_id, nome, telefone_e164, created_at)
       values ($1, $2, $3, $4, now() - make_interval(secs => $5))`,
      [orgId, campanhaId, `Lead ${inicio + i}`, tel, 1000 - (inicio + i)],
    );
  }
}

const claim = (limite: number) =>
  todos<{ lead_id: string; campanha_id: string; telefone_e164: string; whatsapp_access_token: string; tentativas: number }>(
    "select * from public.claim_lote_disparo($1)",
    [limite],
  );

async function marcarEnviados(ids: string[]) {
  for (const id of ids) {
    await db.query(
      `update public.leads_outbound set status = 'enviado', wamid = 'wamid.' || id, enviado_em = now(), reservado_em = null
        where id = $1`,
      [id],
    );
  }
}

async function contadores(campanhaId: string) {
  return um<Record<string, number>>(
    `select total_leads, enviados, entregues, lidos, respondidos, falhas from public.campanhas where id = $1`,
    [campanhaId],
  );
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec("create role anon; create role authenticated; create role service_role;");
  await db.exec(MIGRACAO);
  await db.exec(MIGRACAO); // idempotente
  await db.exec(MIGRACAO_002);
  await db.exec(MIGRACAO_002); // idempotente
  await db.exec(MIGRACAO_003);
  await db.exec(MIGRACAO_003); // idempotente
  await db.exec(MIGRACAO_004);
  await db.exec(MIGRACAO_004); // idempotente
}, 60_000);

beforeEach(async () => {
  await db.exec("truncate public.organizacoes cascade;");
});

describe("migração", () => {
  it("ativa RLS em todas as tabelas e bloqueia anon/authenticated", async () => {
    const tabelas = await todos<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class
        where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname`,
    );
    expect(tabelas).toEqual(
      ["campanhas", "leads_outbound", "mensagens_inbox", "optouts_blacklist", "organizacoes"].map((relname) => ({
        relname,
        relrowsecurity: true,
      })),
    );
    for (const papel of ["anon", "authenticated"]) {
      for (const { relname } of tabelas) {
        const r = await um<{ pode: boolean }>(
          `select has_table_privilege($1, $2, 'select') or has_table_privilege($1, $2, 'insert')
                  or has_table_privilege($1, $2, 'update') or has_table_privilege($1, $2, 'delete') as pode`,
          [papel, `public.${relname}`],
        );
        expect(r.pode, `${papel} em ${relname}`).toBe(false);
      }
      for (const assinatura of [
        "public.claim_lote_disparo(int)",
        "public.claim_followups_cadencia(int)",
        "public.registrar_followup_enviado(uuid, int, text, text, text)",
        "public.liberar_followups(uuid[], boolean)",
        "public.registrar_mensagem_entrada(uuid, uuid, text, text, timestamptz, text, boolean)",
      ]) {
        const f = await um<{ pode: boolean }>(`select has_function_privilege($1, $2, 'execute') as pode`, [papel, assinatura]);
        expect(f.pode, `${papel} em ${assinatura}`).toBe(false);
      }
    }
  });

  it("funções SECURITY DEFINER têm search_path vazio", async () => {
    const funcoes = await todos<{ proname: string; config: string[] | null }>(
      `select proname, proconfig as config from pg_proc
        where pronamespace = 'public'::regnamespace and prosecdef`,
    );
    expect(funcoes.length).toBeGreaterThanOrEqual(8);
    for (const f of funcoes) expect(f.config, f.proname).toContain('search_path=""');
  });

  it("recusa telefone fora do formato 55 + DDD + 9 dígitos", async () => {
    const org = await criarOrg("fmt");
    const camp = await criarCampanha(org);
    await expect(
      db.query(
        `insert into public.leads_outbound (organizacao_id, campanha_id, nome, telefone_e164) values ($1, $2, 'x', '6599999999')`,
        [org, camp],
      ),
    ).rejects.toThrow();
  });
});

describe("claim_lote_disparo", () => {
  it("respeita lote_por_minuto, limite_diario e bloqueia números em opt-out", async () => {
    const org = await criarOrg("a");
    const camp = await criarCampanha(org, { lote_por_minuto: 5, limite_diario: 7 });
    await criarLeads(org, camp, 10);
    // O primeiro lead da fila está na blacklist.
    await db.query(
      `insert into public.optouts_blacklist (organizacao_id, telefone_e164, motivo) values ($1, '5565910000000', 'manual')`,
      [org],
    );

    const lote1 = await claim(100);
    expect(lote1).toHaveLength(4); // 5 do lote, 1 bloqueado
    expect(lote1.every((l) => l.whatsapp_access_token === "token" && l.tentativas === 1)).toBe(true);
    const bloqueado = await um<{ status: string }>(
      `select status from public.leads_outbound where telefone_e164 = '5565910000000'`,
    );
    expect(bloqueado.status).toBe("bloqueado_optout");

    await marcarEnviados(lote1.map((l) => l.lead_id));
    const lote2 = await claim(100);
    expect(lote2).toHaveLength(3); // limite diário 7 - 4 enviados
    expect(await claim(100)).toHaveLength(0); // 4 enviados + 3 em processamento = 7

    expect(new Set([...lote1, ...lote2].map((l) => l.lead_id)).size).toBe(7);
  });

  it("respeita o p_limite global", async () => {
    const org = await criarOrg("b");
    const camp = await criarCampanha(org);
    await criarLeads(org, camp, 20);
    expect(await claim(3)).toHaveLength(3);
  });

  it("ignora campanhas não ativas, organizações inativas ou sem credenciais e fora da janela", async () => {
    const orgAtiva = await criarOrg("ativa");
    const pausada = await criarCampanha(orgAtiva, { status: "pausada" });
    await criarLeads(orgAtiva, pausada, 2, 0);

    const orgInativa = await criarOrg("inativa");
    await db.query("update public.organizacoes set ativo = false where id = $1", [orgInativa]);
    await criarLeads(orgInativa, await criarCampanha(orgInativa), 2, 10);

    const semNumero = await criarOrg("semnumero", null);
    await criarLeads(semNumero, await criarCampanha(semNumero), 2, 20);

    const hoje = (await um<{ d: number }>(`select extract(isodow from now() at time zone 'America/Sao_Paulo')::int as d`)).d;
    const outrosDias = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== hoje);
    await criarLeads(orgAtiva, await criarCampanha(orgAtiva, { dias_semana: outrosDias }), 2, 30);

    expect(await claim(100)).toHaveLength(0);
  });

  it("devolve reservas órfãs para a fila e não reenvia quem já tem wamid", async () => {
    const org = await criarOrg("orfa");
    const camp = await criarCampanha(org, { lote_por_minuto: 2 });
    await criarLeads(org, camp, 2);
    const [a, b] = await claim(10);
    await db.query(
      `update public.leads_outbound set reservado_em = now() - interval '20 minutes' where id in ($1, $2)`,
      [a.lead_id, b.lead_id],
    );
    await db.query(`update public.leads_outbound set wamid = 'wamid.ja' where id = $1`, [b.lead_id]);

    const novo = await claim(10);
    expect(novo.map((l) => l.lead_id)).toEqual([a.lead_id]);
    expect(novo[0].tentativas).toBe(2);
    const st = await um<{ status: string }>(`select status from public.leads_outbound where id = $1`, [b.lead_id]);
    expect(st.status).toBe("enviado");
  });

  it("liberar_leads com estorno não consome tentativa", async () => {
    const org = await criarOrg("lib");
    const camp = await criarCampanha(org);
    await criarLeads(org, camp, 1);
    const [l] = await claim(10);
    await db.query("select public.liberar_leads($1::uuid[], true)", [[l.lead_id]]);
    const r = await um<{ status: string; tentativas: number }>(
      "select status, tentativas from public.leads_outbound where id = $1",
      [l.lead_id],
    );
    expect(r).toEqual({ status: "pendente", tentativas: 0 });
  });
});

describe("status, respostas e contadores", () => {
  async function leadEnviado() {
    const org = await criarOrg(`o${Math.random().toString(36).slice(2, 8)}`);
    const camp = await criarCampanha(org);
    await criarLeads(org, camp, 1);
    const [l] = await claim(1);
    await marcarEnviados([l.lead_id]);
    return { org, camp, lead: l.lead_id, wamid: `wamid.${l.lead_id}` };
  }

  const status = (org: string, wamid: string, s: string) =>
    todos(`select * from public.registrar_status_whatsapp($1, $2, $3, now())`, [org, wamid, s]);

  it("contadores acompanham os marcos sem contar em dobro nem regredir", async () => {
    const { org, camp, lead, wamid } = await leadEnviado();
    expect(await contadores(camp)).toMatchObject({ total_leads: 1, enviados: 1, entregues: 0 });

    await status(org, wamid, "read");
    await status(org, wamid, "delivered"); // atrasado
    await status(org, wamid, "read"); // repetido
    const l = await um<{ status: string }>("select status from public.leads_outbound where id = $1", [lead]);
    expect(l.status).toBe("lido");
    expect(await contadores(camp)).toMatchObject({ enviados: 1, entregues: 1, lidos: 1, falhas: 0 });
  });

  it("status de outra organização não altera o lead", async () => {
    const { wamid, lead } = await leadEnviado();
    const outra = await criarOrg("intrusa");
    expect(await status(outra, wamid, "read")).toHaveLength(0);
    const l = await um<{ status: string }>("select status from public.leads_outbound where id = $1", [lead]);
    expect(l.status).toBe("enviado");
  });

  it("registrar_mensagem_entrada: handoff único, idempotência por wamid e opt-out", async () => {
    const { org, camp, lead } = await leadEnviado();
    const entrada = (wamid: string, optout: string | null = null) =>
      um<{ duplicada: boolean; handoff: boolean; atender_com_ia: boolean }>(
        "select * from public.registrar_mensagem_entrada($1, $2, 'oi', $3, now(), $4)",
        [org, lead, wamid, optout],
      );

    expect(await entrada("in.1")).toEqual({ duplicada: false, handoff: true, atender_com_ia: false });
    expect(await entrada("in.1")).toEqual({ duplicada: true, handoff: false, atender_com_ia: false });
    expect(await entrada("in.2")).toEqual({ duplicada: false, handoff: false, atender_com_ia: false });
    expect(await contadores(camp)).toMatchObject({ respondidos: 1 });

    expect(await entrada("in.3", "palavra_chave")).toEqual({ duplicada: false, handoff: false, atender_com_ia: false });
    const l = await um<{ status: string }>("select status from public.leads_outbound where id = $1", [lead]);
    expect(l.status).toBe("bloqueado_optout");
    const bl = await todos("select motivo from public.optouts_blacklist where organizacao_id = $1", [org]);
    expect(bl).toEqual([{ motivo: "palavra_chave" }]);
  });

  it("registrar_mensagem_entrada recusa lead de outra organização", async () => {
    const { lead } = await leadEnviado();
    const outra = await criarOrg("outra");
    await expect(
      db.query("select * from public.registrar_mensagem_entrada($1, $2, 'oi', 'x', now(), null)", [outra, lead]),
    ).rejects.toThrow(/não pertence/);
  });

  it("listar_inbox retorna só conversas da organização", async () => {
    const a = await leadEnviado();
    const b = await leadEnviado();
    await db.query("select * from public.registrar_mensagem_entrada($1, $2, 'Tenho interesse', 'ia', now(), null)", [a.org, a.lead]);
    await db.query("select * from public.registrar_mensagem_entrada($1, $2, 'Olá', 'ib', now(), null)", [b.org, b.lead]);

    const inbox = await todos<{ lead_id: string; ultima_mensagem: string; nao_lidas: number; janela_24h_aberta: boolean }>(
      "select * from public.listar_inbox($1)",
      [a.org],
    );
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ lead_id: a.lead, ultima_mensagem: "Tenho interesse", nao_lidas: 1, janela_24h_aberta: true });
  });

  it("importação em massa atualiza total_leads e ignora duplicados", async () => {
    const org = await criarOrg("massa");
    const camp = await criarCampanha(org);
    await db.query(
      `insert into public.leads_outbound (organizacao_id, campanha_id, nome, telefone_e164)
       select $1, $2, 'L' || g, '55659' || (20000000 + g)::text from generate_series(1, 1000) g
       on conflict (campanha_id, telefone_e164) do nothing`,
      [org, camp],
    );
    await db.query(
      `insert into public.leads_outbound (organizacao_id, campanha_id, nome, telefone_e164)
       select $1, $2, 'L' || g, '55659' || (20000000 + g)::text from generate_series(990, 1010) g
       on conflict (campanha_id, telefone_e164) do nothing`,
      [org, camp],
    );
    expect(await contadores(camp)).toMatchObject({ total_leads: 1010 });
  });
});

describe("cadência de follow-up e agente de IA (migração 002)", () => {
  const PRIMEIRO_CONTATO = "execucao_fiscal_contato_v8";

  /** Lead já contatado pelo template de primeiro contato há `horas` horas. */
  async function leadContatado(horas: number, extraCampanha: Record<string, unknown> = {}, slug?: string) {
    const org = await criarOrg(slug ?? `c${Math.random().toString(36).slice(2, 8)}`);
    const camp = await criarCampanha(org, { template_nome: PRIMEIRO_CONTATO, ...extraCampanha });
    await criarLeads(org, camp, 1);
    const lead = (await um<{ id: string }>("select id from public.leads_outbound where campanha_id = $1", [camp])).id;
    await db.query(
      `update public.leads_outbound
          set status = 'entregue', wamid = 'wamid.' || id, enviado_em = now() - make_interval(hours => $2)
        where id = $1`,
      [lead, horas],
    );
    return { org, camp, lead };
  }

  const claimFup = (limite = 100) =>
    todos<{ lead_id: string; etapa: number; tentativas: number; whatsapp_access_token: string }>(
      "select * from public.claim_followups_cadencia($1)",
      [limite],
    );
  const enviado = (lead: string, etapa: number, wamid = `fup.${lead}.${etapa}`) =>
    um<{ ok: boolean }>(
      "select public.registrar_followup_enviado($1, $2, $3, 'tpl', '[Template tpl]') as ok",
      [lead, etapa, wamid],
    );
  const estado = (lead: string) =>
    um<{ cadencia_etapa: number; cadencia_encerrada_motivo: string | null; cadencia_reservado_em: string | null }>(
      "select cadencia_etapa, cadencia_encerrada_motivo, cadencia_reservado_em from public.leads_outbound where id = $1",
      [lead],
    );

  it("só reserva follow-up depois de 24h do primeiro contato e nunca duas vezes", async () => {
    const cedo = await leadContatado(23);
    const vencido = await leadContatado(25);
    const lote = await claimFup();
    expect(lote.map((l) => [l.lead_id, l.etapa, l.tentativas])).toEqual([[vencido.lead, 1, 1]]);
    expect(lote[0].whatsapp_access_token).toBe("token");
    expect(await claimFup()).toHaveLength(0); // reservado
    expect((await estado(cedo.lead)).cadencia_etapa).toBe(0);
  });

  it("percorre 24h → 48h → 72h → 96h (encerramento) e conclui o ciclo", async () => {
    const { lead, camp } = await leadContatado(97);
    for (const etapa of [1, 2, 3, 4]) {
      // Simula a passagem do tempo desde o follow-up anterior.
      await db.query(
        "update public.leads_outbound set cadencia_ultimo_envio_em = now() - interval '25 hours' where id = $1 and cadencia_etapa > 0",
        [lead],
      );
      const [l] = await claimFup();
      expect(l.etapa).toBe(etapa);
      expect((await enviado(lead, etapa)).ok).toBe(true);
    }
    expect(await estado(lead)).toMatchObject({ cadencia_etapa: 4, cadencia_encerrada_motivo: "concluida", cadencia_reservado_em: null });
    expect(await claimFup()).toHaveLength(0);

    const hist = await todos<{ autor: string; direcao: string }>(
      "select autor, direcao from public.mensagens_inbox where lead_id = $1",
      [lead],
    );
    expect(hist).toHaveLength(4);
    expect(hist.every((m) => m.autor === "cadencia" && m.direcao === "saida")).toBe(true);
    // Follow-ups não mexem nos contadores da campanha.
    expect(await contadores(camp)).toMatchObject({ enviados: 1, respondidos: 0 });
  });

  it("não acumula follow-ups atrasados: o próximo exige 24h desde o anterior", async () => {
    const { lead } = await leadContatado(100); // já passou do prazo das etapas 1..4
    expect((await claimFup()).map((l) => l.etapa)).toEqual([1]);
    await enviado(lead, 1);
    expect(await claimFup()).toHaveLength(0);
  });

  it("qualquer resposta interrompe a cadência imediatamente, inclusive em outra campanha", async () => {
    const a = await leadContatado(30);
    await db.query("select * from public.registrar_mensagem_entrada($1, $2, 'oi', 'in.a', now(), null)", [a.org, a.lead]);
    expect((await estado(a.lead)).cadencia_encerrada_motivo).toBe("resposta");

    // Mesmo telefone respondeu em outra campanha da mesma organização.
    const camp2 = await criarCampanha(a.org, { template_nome: PRIMEIRO_CONTATO });
    const tel = (await um<{ t: string }>("select telefone_e164 as t from public.leads_outbound where id = $1", [a.lead])).t;
    const outro = (
      await um<{ id: string }>(
        `insert into public.leads_outbound (organizacao_id, campanha_id, nome, telefone_e164, status, wamid, enviado_em)
         values ($1, $2, 'x', $3, 'entregue', 'wamid.outro', now() - interval '30 hours') returning id`,
        [a.org, camp2, tel],
      )
    ).id;
    expect(await claimFup()).toHaveLength(0);
    expect((await estado(outro)).cadencia_encerrada_motivo).toBeNull();
  });

  it("resposta durante o envio preserva o motivo 'resposta'", async () => {
    const { org, lead } = await leadContatado(25);
    await claimFup();
    await db.query("select * from public.registrar_mensagem_entrada($1, $2, 'oi', 'in.r', now(), null)", [org, lead]);
    expect((await enviado(lead, 1)).ok).toBe(true);
    expect(await estado(lead)).toMatchObject({ cadencia_etapa: 1, cadencia_encerrada_motivo: "resposta" });
  });

  it("opt-out (inclusive pela IA) bloqueia e encerra a cadência", async () => {
    const { org, lead } = await leadContatado(25);
    const tel = (await um<{ t: string }>("select telefone_e164 as t from public.leads_outbound where id = $1", [lead])).t;
    await db.query("select public.registrar_optout($1, $2, 'agente_ia')", [org, tel]);
    expect(await estado(lead)).toMatchObject({ cadencia_encerrada_motivo: "optout" });
    expect(await claimFup()).toHaveLength(0);
  });

  it("ignora campanhas com outro template, pausadas ou leads com falha de entrega", async () => {
    await leadContatado(30, { template_nome: "prospeccao_v1" });
    await leadContatado(30, { status: "pausada" });
    const falhou = await leadContatado(30);
    await db.query("update public.leads_outbound set status = 'falhou' where id = $1", [falhou.lead]);
    expect(await claimFup()).toHaveLength(0);
  });

  it("liberar_followups e reservas órfãs devolvem o lead para a próxima execução", async () => {
    const { lead } = await leadContatado(25);
    await claimFup();
    await db.query("select public.liberar_followups($1::uuid[], true)", [[lead]]);
    const [l] = await claimFup();
    expect(l.tentativas).toBe(1); // estornou a tentativa anterior

    await db.query("update public.leads_outbound set cadencia_reservado_em = now() - interval '20 minutes' where id = $1", [lead]);
    expect((await claimFup()).map((x) => x.tentativas)).toEqual([2]);
  });

  it("registrar_mensagem_entrada com IA: não reserva handoff; com IA pausada, volta ao handoff", async () => {
    const { org, lead } = await leadContatado(1);
    const entrada = (wamid: string) =>
      um<{ duplicada: boolean; handoff: boolean; atender_com_ia: boolean }>(
        "select * from public.registrar_mensagem_entrada($1, $2, 'oi', $3, now(), null, true)",
        [org, lead, wamid],
      );
    expect(await entrada("ia.1")).toEqual({ duplicada: false, handoff: false, atender_com_ia: true });
    await db.query("update public.leads_outbound set ia_pausada = true where id = $1", [lead]);
    expect(await entrada("ia.2")).toEqual({ duplicada: false, handoff: true, atender_com_ia: false });
    const m = await um<{ autor: string }>("select autor from public.mensagens_inbox where wamid = 'ia.1'");
    expect(m.autor).toBe("lead");
  });

  it("status 'failed' de um follow-up devolve o lead para aplicar opt-out automático", async () => {
    const { org, lead } = await leadContatado(25);
    await claimFup();
    await enviado(lead, 1, "wamid.fup.falhou");
    const r = await todos<{ lead_id: string }>(
      "select * from public.registrar_status_whatsapp($1, 'wamid.fup.falhou', 'failed', now(), '131050', 'x')",
      [org],
    );
    expect(r.map((x) => x.lead_id)).toEqual([lead]);
    // O status do primeiro contato não é alterado por falha do follow-up.
    const l = await um<{ status: string }>("select status from public.leads_outbound where id = $1", [lead]);
    expect(l.status).toBe("entregue");
  });
});

describe("janela de disparo no horário de Brasília (migração 004)", () => {
  it("as duas funções da fila avaliam a janela em America/Sao_Paulo, com término exclusivo", async () => {
    for (const fn of ["claim_lote_disparo", "claim_followups_cadencia"]) {
      const def = (await um<{ d: string }>(`select pg_get_functiondef('public.${fn}(int)'::regprocedure) as d`)).d;
      expect(def).toContain("now() at time zone 'America/Sao_Paulo'");
      expect(def).not.toMatch(/cuiaba/i);
      expect(def).toMatch(/v_hora >= c\.horario_inicio/);
      expect(def).toMatch(/v_hora <\s+c\.horario_fim/); // 22:00 não entra
      expect(def).toMatch(/v_dia = any \(c\.dias_semana\)/);
    }
  });

  it("janela que cobre o horário de Brasília dispara; a que só cobre o de Cuiabá (1 h atrás) não", async () => {
    const r = await um<{ sp: string; cb: string; vira: boolean }>(
      `select to_char(now() at time zone 'America/Sao_Paulo', 'HH24:MI:SS') as sp,
              to_char(now() at time zone 'America/Cuiaba', 'HH24:MI:SS') as cb,
              (now() at time zone 'America/Sao_Paulo')::time not between '00:25' and '23:35'
                or (now() at time zone 'America/Cuiaba')::time not between '00:25' and '23:35' as vira`,
    );
    if (r.vira) return; // perto da meia-noite a janela de ±20 min daria a volta no relógio
    const mais = async (base: string, min: number) =>
      (await um<{ t: string }>(`select ($1::time + make_interval(mins => $2))::text as t`, [base, min])).t;
    const org = await criarOrg("fuso");
    const brasilia = await criarCampanha(org, { horario_inicio: await mais(r.sp, -20), horario_fim: await mais(r.sp, 20) });
    const cuiaba = await criarCampanha(org, { horario_inicio: await mais(r.cb, -20), horario_fim: await mais(r.cb, 20) });
    await criarLeads(org, brasilia, 2, 0);
    await criarLeads(org, cuiaba, 2, 10);
    const lote = await claim(100);
    expect(lote.map((l) => l.campanha_id)).toEqual([brasilia, brasilia]);
  });

  it("reaplicar a 004 não altera janela, status, limites nem leads das campanhas existentes", async () => {
    const org = await criarOrg("preserva");
    const camp = await criarCampanha(org, {
      status: "pausada", limite_diario: 123, lote_por_minuto: 7,
      horario_inicio: "07:00", horario_fim: "22:00", dias_semana: [1, 2, 3, 4, 5, 6, 7],
    });
    await criarLeads(org, camp, 3);
    const antes = await um(`select status, limite_diario, lote_por_minuto, horario_inicio::text, horario_fim::text, dias_semana, total_leads
                              from public.campanhas where id = $1`, [camp]);
    await db.exec(MIGRACAO_004);
    const depois = await um(`select status, limite_diario, lote_por_minuto, horario_inicio::text, horario_fim::text, dias_semana, total_leads
                               from public.campanhas where id = $1`, [camp]);
    expect(depois).toEqual(antes);
    expect(antes).toMatchObject({ status: "pausada", limite_diario: 123, lote_por_minuto: 7, horario_inicio: "07:00:00", horario_fim: "22:00:00", total_leads: 3 });
  });
});

describe("limites exatos da janela 07:00–22:00 no horário de Brasília (relógio controlado)", () => {
  // As funções reais da 004 com o relógio da janela trocado por um relógio de teste:
  // só a expressão que decide a janela muda; reservas, cotas e follow-ups seguem now().
  const EXPRESSAO_JANELA = "now() at time zone 'America/Sao_Paulo'";
  const RELOGIO = "public.relogio_janela_teste() at time zone 'America/Sao_Paulo'";
  const definirRelogio = (instante: string) =>
    db.query("update public.relogio_teste set agora = $1::timestamptz", [instante]);

  beforeAll(async () => {
    await db.exec(`
      create table public.relogio_teste (agora timestamptz not null);
      insert into public.relogio_teste values (now());
      create function public.relogio_janela_teste() returns timestamptz
        language sql stable as 'select agora from public.relogio_teste';
    `);
    expect(MIGRACAO_004.split(EXPRESSAO_JANELA)).toHaveLength(3); // uma por função
    await db.exec(MIGRACAO_004.split(EXPRESSAO_JANELA).join(RELOGIO));
  });

  afterAll(async () => {
    await db.exec(MIGRACAO_004); // devolve as funções originais para os demais testes
    await db.exec("drop function public.relogio_janela_teste(); drop table public.relogio_teste;");
  });

  async function campanhaPadrao(extra: Record<string, unknown> = {}) {
    const org = await criarOrg(`j${Math.random().toString(36).slice(2, 8)}`);
    // Janela padrão de produção: seg–dom, 07:00 até 22:00 (término exclusivo).
    const camp = await criarCampanha(org, { horario_inicio: "07:00", horario_fim: "22:00", dias_semana: [1, 2, 3, 4, 5, 6, 7], ...extra });
    return { org, camp };
  }

  // Segunda-feira, 14/12/2026. Em Cuiabá (UTC-4) é 1 h mais cedo.
  const CASOS: Array<[string, string, boolean]> = [
    ["06:59 (Cuiabá 05:59)", "2026-12-14 06:59:00-03", false],
    ["06:59:59", "2026-12-14 06:59:59-03", false],
    ["07:00 (Cuiabá 06:00)", "2026-12-14 07:00:00-03", true],
    ["21:59 (Cuiabá 20:59)", "2026-12-14 21:59:00-03", true],
    ["21:59:59", "2026-12-14 21:59:59-03", true],
    ["22:00 (Cuiabá 21:00)", "2026-12-14 22:00:00-03", false],
  ];

  it.each(CASOS)("primeiro contato às %s de Brasília [%s] → permitido=%s", async (_rotulo, instante, permitido) => {
    const { org, camp } = await campanhaPadrao();
    await criarLeads(org, camp, 1);
    await definirRelogio(instante);
    expect(await claim(10)).toHaveLength(permitido ? 1 : 0);
  });

  it.each(CASOS)("follow-up da cadência às %s de Brasília [%s] → permitido=%s", async (_rotulo, instante, permitido) => {
    const { org, camp } = await campanhaPadrao({ template_nome: "execucao_fiscal_contato_v8" });
    await criarLeads(org, camp, 1);
    await db.query(
      `update public.leads_outbound set status = 'entregue', wamid = 'wamid.' || id, enviado_em = now() - interval '25 hours'
        where campanha_id = $1`,
      [camp],
    );
    await definirRelogio(instante);
    expect(await todos("select * from public.claim_followups_cadencia(10)")).toHaveLength(permitido ? 1 : 0);
  });

  it("o dia da semana também é o de Brasília: domingo 21:59 (segunda 00:59 UTC) é domingo", async () => {
    const domingo = await campanhaPadrao({ dias_semana: [7] });
    const segunda = await campanhaPadrao({ dias_semana: [1] });
    await criarLeads(domingo.org, domingo.camp, 1, 0);
    await criarLeads(segunda.org, segunda.camp, 1, 10);
    await definirRelogio("2026-12-13 21:59:00-03");
    expect((await claim(10)).map((l) => l.campanha_id)).toEqual([domingo.camp]);
  });
});

describe("janela de disparo padrão (migração 003)", () => {
  it("campanhas.horario_inicio/horario_fim/dias_semana padrão = 07:00, 22:00 e seg–dom", async () => {
    const cols = await todos<{ column_name: string; column_default: string }>(
      `select column_name, column_default from information_schema.columns
        where table_schema = 'public' and table_name = 'campanhas'
          and column_name in ('horario_inicio','horario_fim','dias_semana')
        order by column_name`,
    );
    expect(Object.fromEntries(cols.map((c) => [c.column_name, c.column_default]))).toEqual({
      dias_semana: "'{1,2,3,4,5,6,7}'::integer[]",
      horario_fim: "'22:00:00'::time without time zone",
      horario_inicio: "'07:00:00'::time without time zone",
    });
  });
});

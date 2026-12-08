// Executa a migração real em um Postgres embarcado (PGlite) e valida as
// funções SQL: reserva da fila, limites, blacklist, contadores, isolamento e RLS.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const MIGRACAO = readFileSync(
  fileURLToPath(new URL("../../supabase/migrations/001_motor_outbound_multitenant.sql", import.meta.url)),
  "utf8",
);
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
    ...extra,
  };
  return (
    await um<{ id: string }>(
      `insert into public.campanhas (organizacao_id, nome, template_nome, status, limite_diario, lote_por_minuto,
                                     horario_inicio, horario_fim, dias_semana, handoff_automatico)
       values ($1, 'Campanha', 'prospeccao_v1', $2, $3, $4, $5, $6, $7, $8) returning id`,
      [orgId, c.status, c.limite_diario, c.lote_por_minuto, c.horario_inicio, c.horario_fim, c.dias_semana, c.handoff_automatico],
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
  todos<{ lead_id: string; telefone_e164: string; whatsapp_access_token: string; tentativas: number }>(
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
      const f = await um<{ pode: boolean }>(
        `select has_function_privilege($1, 'public.claim_lote_disparo(int)', 'execute') as pode`,
        [papel],
      );
      expect(f.pode).toBe(false);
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

    const hoje = (await um<{ d: number }>(`select extract(isodow from now() at time zone 'America/Cuiaba')::int as d`)).d;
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
      um<{ duplicada: boolean; handoff: boolean }>(
        "select * from public.registrar_mensagem_entrada($1, $2, 'oi', $3, now(), $4)",
        [org, lead, wamid, optout],
      );

    expect(await entrada("in.1")).toEqual({ duplicada: false, handoff: true });
    expect(await entrada("in.1")).toEqual({ duplicada: true, handoff: false });
    expect(await entrada("in.2")).toEqual({ duplicada: false, handoff: false });
    expect(await contadores(camp)).toMatchObject({ respondidos: 1 });

    expect(await entrada("in.3", "palavra_chave")).toEqual({ duplicada: false, handoff: false });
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

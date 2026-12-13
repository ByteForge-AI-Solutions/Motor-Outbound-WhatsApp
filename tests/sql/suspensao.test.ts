// Migração 005 em Postgres embarcado (PGlite): trava da prospecção nas duas funções de reserva.
// Dados fictícios.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const ler = (arquivo: string) =>
  readFileSync(fileURLToPath(new URL(`../../supabase/migrations/${arquivo}`, import.meta.url)), "utf8").replace(/\r\n/g, "\n");
const M001 = ler("001_motor_outbound_multitenant.sql");
const M002 = ler("002_catalogo_cadencia_agente_ia.sql");
const M003 = ler("003_janela_disparo_padrao.sql");
const M004 = ler("004_fuso_brasilia_janela_disparo.sql");
const M005 = ler("005_suspensao_prospeccao.sql");
const TEMPLATE_CADENCIA = "execucao_fiscal_contato_v8";

let db: PGlite;
const um = async <T>(sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows[0];
const todos = async <T>(sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows;

beforeAll(async () => {
  db = new PGlite();
  await db.exec("create role anon; create role authenticated; create role service_role;");
  for (const m of [M001, M002, M003, M004, M005, M005]) await db.exec(m); // 005 duas vezes: idempotente
}, 60_000);

let camp: string;
let campCadencia: string;

beforeEach(async () => {
  await db.exec("truncate public.organizacoes cascade;");
  await db.exec("update public.controle_prospeccao set operacoes_liberadas = false, envios_liberados = false;");
  const org = (await um<{ id: string }>(
    `insert into public.organizacoes (nome, slug, api_key_hash, whatsapp_phone_number_id, whatsapp_access_token)
     values ('Org', 'org', $1, 'pn-1', 'token') returning id`, ["a".repeat(64)],
  )).id;
  const criar = async (template: string) => (await um<{ id: string }>(
    `insert into public.campanhas (organizacao_id, nome, template_nome, status, limite_diario, lote_por_minuto,
                                   horario_inicio, horario_fim, dias_semana)
     values ($1, 'C', $2, 'ativa', 250, 15, '00:00', '23:59:59', '{1,2,3,4,5,6,7}') returning id`, [org, template],
  )).id;
  camp = await criar("prospeccao_v1");
  campCadencia = await criar(TEMPLATE_CADENCIA);
  // 3 pendentes, 1 reserva órfã antiga e 1 follow-up vencido (enviado há 25 h).
  for (let i = 0; i < 3; i++) {
    await db.query(`insert into public.leads_outbound (organizacao_id, campanha_id, nome, telefone_e164) values ($1, $2, 'L', $3)`,
      [org, camp, `5565999900${String(i).padStart(3, "0")}`]);
  }
  await db.query(
    `insert into public.leads_outbound (organizacao_id, campanha_id, nome, telefone_e164, status, tentativas, reservado_em)
     values ($1, $2, 'Orfao', '5565999900100', 'processando', 1, now() - interval '1 hour')`, [org, camp]);
  await db.query(
    `insert into public.leads_outbound (organizacao_id, campanha_id, nome, telefone_e164, status, wamid, enviado_em)
     values ($1, $2, 'Fup', '5565999900200', 'entregue', 'wamid.fup', now() - interval '25 hours')`, [org, campCadencia]);
});

const fotografia = () =>
  todos<Record<string, unknown>>(
    `select id, status, tentativas, reservado_em, cadencia_reservado_em, cadencia_tentativas, cadencia_etapa
       from public.leads_outbound order by id`,
  );
const reservarLote = () => todos("select * from public.claim_lote_disparo(60)");
const reservarFollowups = () => todos("select * from public.claim_followups_cadencia(60)");

describe("migração 005: controle_prospeccao", () => {
  it("nasce suspensa, com uma linha só, RLS ligado e sem acesso para anon/authenticated", async () => {
    // Estado de fábrica (o beforeEach só reafirma os mesmos valores).
    expect(await um("select id, operacoes_liberadas, envios_liberados from public.controle_prospeccao")).toEqual({
      id: 1, operacoes_liberadas: false, envios_liberados: false,
    });
    expect((await um<{ n: number }>("select count(*)::int as n from public.controle_prospeccao")).n).toBe(1);
    await expect(db.query("insert into public.controle_prospeccao (id) values (2)")).rejects.toThrow();
    expect((await um<{ r: boolean }>("select relrowsecurity as r from pg_class where oid = 'public.controle_prospeccao'::regclass")).r).toBe(true);
    for (const papel of ["anon", "authenticated"]) {
      const p = await um<{ pode: boolean }>(
        `select has_table_privilege($1, 'public.controle_prospeccao', 'select') or has_table_privilege($1, 'public.controle_prospeccao', 'update')
             or has_table_privilege($1, 'public.controle_prospeccao', 'insert') or has_table_privilege($1, 'public.controle_prospeccao', 'delete') as pode`,
        [papel],
      );
      expect(p.pode, papel).toBe(false);
    }
  });

  it("reaplicar a 005 não desfaz uma liberação já gravada (nem suspende de novo por engano)", async () => {
    await db.exec("update public.controle_prospeccao set envios_liberados = true;");
    await db.exec(M005);
    expect((await um<{ e: boolean }>("select envios_liberados as e from public.controle_prospeccao")).e).toBe(true);
  });
});

describe("migração 005: reservas com a prospecção suspensa", () => {
  it("nenhum primeiro contato, follow-up ou recuperação de órfã é reservado; nenhuma linha muda", async () => {
    const antes = await fotografia();
    expect(await reservarLote()).toHaveLength(0);
    expect(await reservarFollowups()).toHaveLength(0);
    expect(await fotografia()).toEqual(antes);
  });

  it("liberar só as operações não libera envios", async () => {
    await db.exec("update public.controle_prospeccao set operacoes_liberadas = true;");
    expect(await reservarLote()).toHaveLength(0);
    expect(await reservarFollowups()).toHaveLength(0);
  });

  it("sem a linha de controle, continua suspenso (falha fechada)", async () => {
    await db.exec("delete from public.controle_prospeccao;");
    try {
      expect(await reservarLote()).toHaveLength(0);
      expect(await reservarFollowups()).toHaveLength(0);
    } finally {
      await db.exec("insert into public.controle_prospeccao (id) values (1);");
    }
  });

  it("com envios_liberados = true, as funções voltam ao comportamento da 004", async () => {
    await db.exec("update public.controle_prospeccao set envios_liberados = true;");
    expect(await reservarLote()).toHaveLength(4); // a órfã sem wamid volta para a fila e entra no mesmo lote
    expect(await reservarFollowups()).toHaveLength(1);
  });
});

describe("migração 005: funções", () => {
  const SEM_TRAVA = (src: string) =>
    src.replace(/\n {2}-- 005:[^\n]*\n {2}-- nada:[^\n]*\n {2}if not coalesce\(\(select cp\.envios_liberados[^\n]*\n {4}return;\n {2}end if;\n/, "\n");

  it("são cópias literais da 004 mais a trava, com os mesmos atributos e permissões", async () => {
    const atual = await todos<{ proname: string; src: string; secdef: boolean; config: string[]; acl: string }>(
      `select proname, prosrc as src, prosecdef as secdef, proconfig as config, proacl::text as acl from pg_proc
        where pronamespace = 'public'::regnamespace and proname in ('claim_lote_disparo','claim_followups_cadencia') order by proname`,
    );
    expect(atual).toHaveLength(2);
    for (const f of atual) {
      expect(f.src, f.proname).toContain("public.controle_prospeccao");
      expect(f.secdef).toBe(true);
      expect(f.config).toContain('search_path=""');
      expect(f.acl).not.toMatch(/(^|[{,])=X|anon|authenticated/);
    }
    await db.exec(M004);
    const da004 = await todos<{ proname: string; src: string }>(
      `select proname, prosrc as src from pg_proc
        where pronamespace = 'public'::regnamespace and proname in ('claim_lote_disparo','claim_followups_cadencia') order by proname`,
    );
    await db.exec(M005);
    for (let i = 0; i < 2; i++) {
      expect(da004[i].src).not.toContain("controle_prospeccao");
      expect(SEM_TRAVA(atual[i].src).replace("begin\n\n  if", "begin\n  if")).toBe(da004[i].src);
    }
  });

  it("reaplicar a 004 tira a trava do SQL; reaplicar a 005 depois a devolve (regra do STATUS)", async () => {
    await db.exec(M004);
    expect(await reservarLote()).toHaveLength(4); // sem a 005, o SQL reserva (o código das funções Edge ainda trava)
    await db.exec("truncate public.organizacoes cascade;");
    await db.exec(M005);
    const src = await um<{ src: string }>("select prosrc as src from pg_proc where proname = 'claim_lote_disparo'");
    expect(src.src).toContain("public.controle_prospeccao");
  });
});

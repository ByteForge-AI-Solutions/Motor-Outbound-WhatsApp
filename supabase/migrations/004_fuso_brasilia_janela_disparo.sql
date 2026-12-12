-- =============================================================================
-- 004 — Horário de Brasília como fuso oficial da janela de disparo
--
-- O fuso oficial do escritório (CRM Jurídico e Motor Outbound) passa a ser o
-- horário de Brasília (America/Sao_Paulo). claim_lote_disparo (1º contato) e
-- claim_followups_cadencia (follow-ups) avaliam a janela da campanha nesse fuso:
--   * dia: extract(isodow) — 1 = segunda … 7 = domingo;
--   * hora: [horario_inicio, horario_fim) — o término é EXCLUSIVO (com 22:00,
--     o último lote sai até 21:59:59 de Brasília).
--
-- As duas funções são cópias literais das versões em vigor (001 e 002); a única
-- mudança é 'America/Cuiaba' → 'America/Sao_Paulo'. As campanhas existentes NÃO
-- são alteradas: horario_inicio, horario_fim e dias_semana (07:00–22:00, todos
-- os dias, o padrão da 003) ficam como estão e passam a ser lidos no horário de
-- Brasília. Status, leads, limites e históricos (timestamptz) não mudam.
--
-- Idempotente (CREATE OR REPLACE com a mesma assinatura; os GRANTs se mantêm e
-- são reafirmados no fim).
-- =============================================================================
begin;

-- -----------------------------------------------------------------------------
-- claim_lote_disparo (versão da 001) — janela no horário de Brasília
-- -----------------------------------------------------------------------------
create or replace function public.claim_lote_disparo(p_limite int)
returns table (
  lead_id uuid,
  organizacao_id uuid,
  campanha_id uuid,
  nome text,
  telefone_e164 text,
  empresa text,
  segmento text,
  dados_extras jsonb,
  tentativas int,
  template_nome text,
  template_idioma text,
  variaveis_mapeamento jsonb,
  whatsapp_phone_number_id text,
  whatsapp_access_token text
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_restante int := least(greatest(coalesce(p_limite, 0), 0), 500);
  v_local timestamp := now() at time zone 'America/Sao_Paulo';
  v_hora time := v_local::time;
  v_dia int := extract(isodow from v_local)::int;
  v_camp record;
  v_em_uso int;
  v_quota int;
  v_qtd int;
begin
  if v_restante = 0 then
    return;
  end if;

  -- Recupera reservas órfãs. Se já houver wamid, a Meta aceitou o envio: não reenvia.
  update public.leads_outbound l
     set status = case
                    when l.wamid is not null then 'enviado'
                    when l.tentativas >= 3 then 'falhou'
                    else 'pendente'
                  end,
         enviado_em = case when l.wamid is not null then coalesce(l.enviado_em, l.reservado_em) else l.enviado_em end,
         erro_codigo = case when l.wamid is null and l.tentativas >= 3 then 'reserva_expirada' else l.erro_codigo end,
         reservado_em = null
   where l.status = 'processando'
     and l.reservado_em < now() - interval '15 minutes';

  for v_camp in
    select c.id, c.limite_diario, c.lote_por_minuto
      from public.campanhas c
      join public.organizacoes o on o.id = c.organizacao_id
     where c.status = 'ativa'
       and o.ativo
       and o.whatsapp_phone_number_id is not null
       and o.whatsapp_access_token is not null
       and v_dia = any (c.dias_semana)
       and v_hora >= c.horario_inicio
       and v_hora <  c.horario_fim
     order by random()
     for update of c skip locked
  loop
    exit when v_restante <= 0;

    select count(*)::int into v_em_uso
      from public.leads_outbound l
     where l.campanha_id = v_camp.id
       and (l.enviado_em >= now() - interval '24 hours' or l.status = 'processando');

    v_quota := least(v_camp.lote_por_minuto, v_camp.limite_diario - v_em_uso, v_restante);
    continue when v_quota <= 0;

    return query
    with candidatos as (
      select l.id,
             exists (
               select 1 from public.optouts_blacklist b
                where b.organizacao_id = l.organizacao_id
                  and b.telefone_e164 = l.telefone_e164
             ) as bloqueado
        from public.leads_outbound l
       where l.campanha_id = v_camp.id
         and l.status = 'pendente'
       order by l.created_at, l.id
       limit v_quota
       for update of l skip locked
    ),
    reservados as (
      update public.leads_outbound l
         set status       = case when cand.bloqueado then 'bloqueado_optout' else 'processando' end,
             tentativas   = l.tentativas + case when cand.bloqueado then 0 else 1 end,
             reservado_em = case when cand.bloqueado then null else now() end
        from candidatos cand
       where l.id = cand.id
      returning l.id, l.organizacao_id, l.campanha_id, l.nome, l.telefone_e164, l.empresa,
                l.segmento, l.dados_extras, l.tentativas, l.status
    )
    select r.id, r.organizacao_id, r.campanha_id, r.nome, r.telefone_e164, r.empresa,
           r.segmento, r.dados_extras, r.tentativas,
           c.template_nome, c.template_idioma, c.variaveis_mapeamento,
           o.whatsapp_phone_number_id, o.whatsapp_access_token
      from reservados r
      join public.campanhas c on c.id = r.campanha_id
      join public.organizacoes o on o.id = r.organizacao_id
     where r.status = 'processando';

    get diagnostics v_qtd = row_count;
    v_restante := v_restante - v_qtd;
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- claim_followups_cadencia (versão da 002) — janela no horário de Brasília
-- -----------------------------------------------------------------------------
create or replace function public.claim_followups_cadencia(p_limite int)
returns table (
  lead_id uuid,
  organizacao_id uuid,
  campanha_id uuid,
  nome text,
  telefone_e164 text,
  empresa text,
  segmento text,
  dados_extras jsonb,
  etapa int,
  tentativas int,
  whatsapp_phone_number_id text,
  whatsapp_access_token text
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_restante int := least(greatest(coalesce(p_limite, 0), 0), 500);
  v_local timestamp := now() at time zone 'America/Sao_Paulo';
  v_hora time := v_local::time;
  v_dia int := extract(isodow from v_local)::int;
  v_camp record;
  v_qtd int;
begin
  if v_restante = 0 then
    return;
  end if;

  -- Reservas órfãs (worker interrompido): voltam a ser elegíveis.
  update public.leads_outbound l
     set cadencia_reservado_em = null
   where l.cadencia_reservado_em < now() - interval '15 minutes';

  for v_camp in
    select c.id, c.lote_por_minuto
      from public.campanhas c
      join public.organizacoes o on o.id = c.organizacao_id
     where c.status = 'ativa'
       and c.template_nome = 'execucao_fiscal_contato_v8'
       and o.ativo
       and o.whatsapp_phone_number_id is not null
       and o.whatsapp_access_token is not null
       and v_dia = any (c.dias_semana)
       and v_hora >= c.horario_inicio
       and v_hora <  c.horario_fim
     order by random()
  loop
    exit when v_restante <= 0;

    return query
    with candidatos as (
      select l.id
        from public.leads_outbound l
       where l.campanha_id = v_camp.id
         and l.wamid is not null
         and l.enviado_em is not null
         and l.respondido_em is null
         and l.cadencia_encerrada_motivo is null
         and l.cadencia_reservado_em is null
         and l.cadencia_etapa < 4
         and l.status in ('enviado','entregue','lido')
         and now() >= l.enviado_em + (l.cadencia_etapa + 1) * interval '24 hours'
         and (l.cadencia_ultimo_envio_em is null
              or now() >= l.cadencia_ultimo_envio_em + interval '24 hours')
         and not exists (
           select 1 from public.optouts_blacklist b
            where b.organizacao_id = l.organizacao_id
              and b.telefone_e164 = l.telefone_e164
         )
         -- Resposta pelo mesmo telefone em outra campanha também interrompe.
         and not exists (
           select 1 from public.leads_outbound r
            where r.organizacao_id = l.organizacao_id
              and r.telefone_e164 = l.telefone_e164
              and r.respondido_em is not null
         )
       order by l.enviado_em, l.id
       limit least(v_camp.lote_por_minuto, v_restante)
       for update of l skip locked
    ),
    reservados as (
      update public.leads_outbound l
         set cadencia_reservado_em = now(),
             cadencia_tentativas = l.cadencia_tentativas + 1
        from candidatos cand
       where l.id = cand.id
      returning l.id, l.organizacao_id, l.campanha_id, l.nome, l.telefone_e164, l.empresa,
                l.segmento, l.dados_extras, l.cadencia_etapa, l.cadencia_tentativas
    )
    select r.id, r.organizacao_id, r.campanha_id, r.nome, r.telefone_e164, r.empresa,
           r.segmento, r.dados_extras, (r.cadencia_etapa + 1)::int, r.cadencia_tentativas::int,
           o.whatsapp_phone_number_id, o.whatsapp_access_token
      from reservados r
      join public.organizacoes o on o.id = r.organizacao_id;

    get diagnostics v_qtd = row_count;
    v_restante := v_restante - v_qtd;
  end loop;
end;
$$;

revoke all on function public.claim_lote_disparo(int) from public, anon, authenticated;
revoke all on function public.claim_followups_cadencia(int) from public, anon, authenticated;
grant execute on function public.claim_lote_disparo(int) to service_role;
grant execute on function public.claim_followups_cadencia(int) to service_role;

comment on function public.claim_lote_disparo(int) is
  '004: reserva o lote do 1º contato dentro da janela da campanha no horário de Brasília (America/Sao_Paulo; horario_fim exclusivo).';
comment on function public.claim_followups_cadencia(int) is
  '004: reserva follow-ups vencidos dentro da janela da campanha no horário de Brasília (America/Sao_Paulo; horario_fim exclusivo).';

commit;

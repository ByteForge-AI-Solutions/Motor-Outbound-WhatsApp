-- =============================================================================
-- Motor Outbound WhatsApp — cadência de follow-up, agente conversacional (IA)
-- e histórico de mensagens enriquecido.
-- Migração idempotente: pode ser executada mais de uma vez sem efeitos colaterais.
--
-- O catálogo dos 9 templates aprovados na Meta vive em código
-- (supabase/functions/_shared/catalogo-templates.ts): é ele que valida variáveis
-- e escolhe o template de cada etapa. Aqui ficam apenas o estado e as funções.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. organizacoes: agente conversacional por escritório (desligado por padrão)
-- -----------------------------------------------------------------------------
alter table public.organizacoes add column if not exists agente_ia_ativo boolean not null default false;
alter table public.organizacoes add column if not exists agente_ia_nome text not null default 'Cláudia';
alter table public.organizacoes add column if not exists agente_ia_escritorio text;

-- -----------------------------------------------------------------------------
-- 2. leads_outbound: estado do atendimento por IA e da cadência
-- -----------------------------------------------------------------------------
alter table public.leads_outbound add column if not exists ia_pausada boolean not null default false;
alter table public.leads_outbound add column if not exists ia_pausada_em timestamptz;
alter table public.leads_outbound add column if not exists ia_pausada_motivo text;
alter table public.leads_outbound add column if not exists ia_resumo_qualificacao text;

-- cadencia_etapa: 0 = só o primeiro contato; 1..4 = último follow-up enviado.
alter table public.leads_outbound add column if not exists cadencia_etapa smallint not null default 0;
alter table public.leads_outbound add column if not exists cadencia_ultimo_envio_em timestamptz;
alter table public.leads_outbound add column if not exists cadencia_reservado_em timestamptz;
alter table public.leads_outbound add column if not exists cadencia_tentativas smallint not null default 0;
-- null = cadência em andamento (ou ainda não iniciada).
alter table public.leads_outbound add column if not exists cadencia_encerrada_motivo text;
alter table public.leads_outbound add column if not exists cadencia_erro text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'leads_outbound_cadencia_etapa_valida') then
    alter table public.leads_outbound add constraint leads_outbound_cadencia_etapa_valida
      check (cadencia_etapa between 0 and 4);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'leads_outbound_cadencia_motivo_valido') then
    alter table public.leads_outbound add constraint leads_outbound_cadencia_motivo_valido
      check (cadencia_encerrada_motivo in ('concluida','resposta','optout','falha'));
  end if;
end $$;

create index if not exists leads_outbound_cadencia_idx
  on public.leads_outbound (campanha_id, enviado_em)
  where respondido_em is null and cadencia_encerrada_motivo is null and wamid is not null;
create index if not exists leads_outbound_cadencia_reservada_idx
  on public.leads_outbound (cadencia_reservado_em) where cadencia_reservado_em is not null;

-- -----------------------------------------------------------------------------
-- 3. optouts_blacklist: novo motivo 'agente_ia' (classificado pela IA)
-- -----------------------------------------------------------------------------
alter table public.optouts_blacklist drop constraint if exists optouts_blacklist_motivo_check;
alter table public.optouts_blacklist add constraint optouts_blacklist_motivo_check
  check (motivo in ('palavra_chave','botao_meta','manual','numero_invalido','agente_ia'));

-- -----------------------------------------------------------------------------
-- 4. mensagens_inbox: autor e template de cada mensagem (histórico completo)
--    lead      -> mensagem recebida do contato
--    ia        -> resposta do agente conversacional
--    operador  -> texto enviado por um humano pelo CRM (POST /responder)
--    campanha  -> template do primeiro contato (fila de disparo)
--    cadencia  -> follow-up automático
--    crm       -> template disparado pelo CRM (POST /templates/enviar)
-- -----------------------------------------------------------------------------
alter table public.mensagens_inbox add column if not exists autor text;
alter table public.mensagens_inbox add column if not exists template_nome text;

update public.mensagens_inbox
   set autor = case when direcao = 'entrada' then 'lead' else 'operador' end
 where autor is null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'mensagens_inbox_autor_valido') then
    alter table public.mensagens_inbox add constraint mensagens_inbox_autor_valido
      check (autor in ('lead','ia','operador','campanha','cadencia','crm'));
  end if;
end $$;

-- =============================================================================
-- Opt-out: além de bloquear, encerra a cadência de todos os leads do telefone.
-- =============================================================================
create or replace function public.registrar_optout(
  p_organizacao_id uuid,
  p_telefone text,
  p_motivo text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.optouts_blacklist (organizacao_id, telefone_e164, motivo)
  values (p_organizacao_id, p_telefone, p_motivo)
  on conflict (organizacao_id, telefone_e164) do nothing;

  update public.leads_outbound l
     set status = case
                    when l.status in ('pendente','respondido','enviado','entregue','lido') then 'bloqueado_optout'
                    else l.status
                  end,
         cadencia_encerrada_motivo = coalesce(l.cadencia_encerrada_motivo, 'optout'),
         cadencia_reservado_em = null
   where l.organizacao_id = p_organizacao_id
     and l.telefone_e164 = p_telefone;
end;
$$;

-- =============================================================================
-- Resposta do lead. Em relação à versão 001:
--   * grava autor = 'lead';
--   * interrompe a cadência de follow-up imediatamente;
--   * p_atendimento_ia: o webhook informa se o agente de IA está disponível
--     para a organização. Se estiver (e o lead não tiver a IA pausada), o
--     handoff ao CRM NÃO é reservado aqui: quem decide é o agente.
-- =============================================================================
drop function if exists public.registrar_mensagem_entrada(uuid, uuid, text, text, timestamptz, text);

create or replace function public.registrar_mensagem_entrada(
  p_organizacao_id uuid,
  p_lead_id uuid,
  p_conteudo text,
  p_wamid text,
  p_ts timestamptz,
  p_optout_motivo text default null,
  p_atendimento_ia boolean default false
)
returns table (duplicada boolean, handoff boolean, atender_com_ia boolean)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_lead record;
  v_inserida uuid;
  v_handoff boolean := false;
  v_ia boolean;
begin
  select l.id, l.campanha_id, l.telefone_e164, l.status, l.ia_pausada, c.handoff_automatico
    into v_lead
    from public.leads_outbound l
    join public.campanhas c on c.id = l.campanha_id
   where l.id = p_lead_id
     and l.organizacao_id = p_organizacao_id
   for update of l;

  if not found then
    raise exception 'lead % não pertence à organização %', p_lead_id, p_organizacao_id
      using errcode = 'P0002';
  end if;

  insert into public.mensagens_inbox (organizacao_id, lead_id, campanha_id, direcao, autor, conteudo, wamid, created_at)
  values (p_organizacao_id, p_lead_id, v_lead.campanha_id, 'entrada', 'lead', p_conteudo, p_wamid, coalesce(p_ts, now()))
  on conflict (wamid) where wamid is not null do nothing
  returning id into v_inserida;

  if v_inserida is null then
    return query select true, false, false;
    return;
  end if;

  v_ia := coalesce(p_atendimento_ia, false)
          and not v_lead.ia_pausada
          and v_lead.status <> 'bloqueado_optout';

  update public.leads_outbound l
     set respondido_em = coalesce(l.respondido_em, coalesce(p_ts, now())),
         status = case when l.status = 'bloqueado_optout' then l.status else 'respondido' end,
         reservado_em = null,
         cadencia_encerrada_motivo = coalesce(l.cadencia_encerrada_motivo, 'resposta'),
         cadencia_reservado_em = null
   where l.id = p_lead_id;

  if p_optout_motivo is not null then
    perform public.registrar_optout(p_organizacao_id, v_lead.telefone_e164, p_optout_motivo);
  elsif not v_ia and v_lead.handoff_automatico then
    update public.leads_outbound l
       set enviado_crm = true
     where l.id = p_lead_id
       and l.enviado_crm = false
       and l.status <> 'bloqueado_optout';
    v_handoff := found;
  end if;

  return query select false, v_handoff, v_ia;
end;
$$;

-- =============================================================================
-- Status do webhook. Em relação à versão 001: se o wamid não for o do primeiro
-- contato mas de outra mensagem enviada (follow-up, resposta da IA, template
-- do CRM) e o status for 'failed', devolve o lead para que o webhook aplique
-- o opt-out automático (ex.: 131050 — usuário bloqueou marketing).
-- =============================================================================
create or replace function public.registrar_status_whatsapp(
  p_organizacao_id uuid,
  p_wamid text,
  p_status text,
  p_ts timestamptz,
  p_erro_codigo text default null,
  p_erro_detalhe text default null
)
returns table (lead_id uuid, telefone_e164 text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if p_status not in ('sent','delivered','read','failed') then
    return;
  end if;

  return query
  with atualizado as (
  update public.leads_outbound l
     set status = case
           when p_status = 'failed'    and l.status in ('processando','enviado','entregue') then 'falhou'
           when p_status = 'read'      and l.status in ('processando','enviado','entregue') then 'lido'
           when p_status = 'delivered' and l.status in ('processando','enviado')            then 'entregue'
           when p_status = 'sent'      and l.status = 'processando'                         then 'enviado'
           else l.status
         end,
         enviado_em  = case when p_status in ('sent','delivered','read') then coalesce(l.enviado_em, p_ts) else l.enviado_em end,
         entregue_em = case when p_status in ('delivered','read') then coalesce(l.entregue_em, p_ts) else l.entregue_em end,
         lido_em     = case when p_status = 'read' then coalesce(l.lido_em, p_ts) else l.lido_em end,
         erro_codigo  = case when p_status = 'failed' then p_erro_codigo  else l.erro_codigo end,
         erro_detalhe = case when p_status = 'failed' then p_erro_detalhe else l.erro_detalhe end,
         reservado_em = null
   where l.wamid = p_wamid
     and l.organizacao_id = p_organizacao_id
  returning l.id, l.telefone_e164
  )
  select a.id, a.telefone_e164 from atualizado a;

  if not found and p_status = 'failed' then
    return query
    select l.id, l.telefone_e164
      from public.mensagens_inbox m
      join public.leads_outbound l on l.id = m.lead_id
     where m.wamid = p_wamid
       and m.organizacao_id = p_organizacao_id
       and m.direcao = 'saida'
     limit 1;
  end if;
end;
$$;

-- =============================================================================
-- claim_followups_cadencia — reserva leads com follow-up vencido.
--
-- Elegível: campanha 'ativa' cujo template é o primeiro contato
-- (execucao_fiscal_contato_v8), lead já enviado (wamid), sem resposta, sem
-- opt-out e com a cadência em aberto. A etapa N (1..4) vence em
-- enviado_em + N*24h, e nunca menos de 24h após o follow-up anterior (se um
-- envio atrasar por causa da janela comercial, os seguintes não se acumulam).
-- Respeita a janela comercial da campanha (America/Cuiaba) e lote_por_minuto.
-- =============================================================================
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
  v_local timestamp := now() at time zone 'America/Cuiaba';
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

-- =============================================================================
-- Follow-up aceito pela Meta: avança a etapa e grava no histórico (atômico).
-- Na etapa 4 (encerramento) o ciclo é concluído. Se o lead respondeu enquanto
-- o envio estava em andamento, o motivo 'resposta' é preservado.
-- =============================================================================
create or replace function public.registrar_followup_enviado(
  p_lead_id uuid,
  p_etapa int,
  p_wamid text,
  p_template_nome text,
  p_conteudo text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lead record;
begin
  update public.leads_outbound l
     set cadencia_etapa = p_etapa,
         cadencia_ultimo_envio_em = now(),
         cadencia_reservado_em = null,
         cadencia_tentativas = 0,
         cadencia_erro = null,
         cadencia_encerrada_motivo = coalesce(
           l.cadencia_encerrada_motivo,
           case when p_etapa >= 4 then 'concluida' end
         )
   where l.id = p_lead_id
     and l.cadencia_etapa = p_etapa - 1
  returning l.organizacao_id, l.campanha_id into v_lead;

  if not found then
    return false;
  end if;

  insert into public.mensagens_inbox (organizacao_id, lead_id, campanha_id, direcao, autor, template_nome, conteudo, wamid, lida)
  values (v_lead.organizacao_id, p_lead_id, v_lead.campanha_id, 'saida', 'cadencia', p_template_nome, p_conteudo, p_wamid, true)
  on conflict (wamid) where wamid is not null do nothing;

  return true;
end;
$$;

-- =============================================================================
-- Devolve follow-ups reservados. p_estornar_tentativa = true quando o envio
-- nem foi tentado (rate limit, campanha pausada).
-- =============================================================================
create or replace function public.liberar_followups(p_lead_ids uuid[], p_estornar_tentativa boolean)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.leads_outbound l
     set cadencia_reservado_em = null,
         cadencia_tentativas = case
           when p_estornar_tentativa then greatest(l.cadencia_tentativas - 1, 0)
           else l.cadencia_tentativas
         end
   where l.id = any (p_lead_ids)
     and l.cadencia_reservado_em is not null;
$$;

-- =============================================================================
-- Permissões: somente service_role.
-- =============================================================================
revoke all on function public.registrar_optout(uuid, text, text) from public, anon, authenticated;
revoke all on function public.registrar_mensagem_entrada(uuid, uuid, text, text, timestamptz, text, boolean) from public, anon, authenticated;
revoke all on function public.registrar_status_whatsapp(uuid, text, text, timestamptz, text, text) from public, anon, authenticated;
revoke all on function public.claim_followups_cadencia(int) from public, anon, authenticated;
revoke all on function public.registrar_followup_enviado(uuid, int, text, text, text) from public, anon, authenticated;
revoke all on function public.liberar_followups(uuid[], boolean) from public, anon, authenticated;

grant execute on function public.registrar_optout(uuid, text, text) to service_role;
grant execute on function public.registrar_mensagem_entrada(uuid, uuid, text, text, timestamptz, text, boolean) to service_role;
grant execute on function public.registrar_status_whatsapp(uuid, text, text, timestamptz, text, text) to service_role;
grant execute on function public.claim_followups_cadencia(int) to service_role;
grant execute on function public.registrar_followup_enviado(uuid, int, text, text, text) to service_role;
grant execute on function public.liberar_followups(uuid[], boolean) to service_role;

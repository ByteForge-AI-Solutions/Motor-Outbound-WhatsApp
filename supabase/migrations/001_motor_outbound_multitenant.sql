-- =============================================================================
-- Motor Outbound WhatsApp — esquema multi-tenant
-- Migração idempotente: pode ser executada mais de uma vez sem efeitos colaterais.
--
-- Modelo de acesso:
--   * RLS ativado em todas as tabelas e NENHUMA policy para anon/authenticated:
--     somente o service_role (Edge Functions e server actions do painel) acessa.
--   * Funções SECURITY DEFINER com search_path vazio e EXECUTE apenas p/ service_role.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. organizacoes (escritórios clientes)
-- -----------------------------------------------------------------------------
create table if not exists public.organizacoes (
  id uuid primary key default gen_random_uuid(),
  nome text not null,
  slug text unique not null,
  api_key_hash text not null,
  whatsapp_phone_number_id text,
  whatsapp_access_token text,
  crm_webhook_url text,
  crm_webhook_token text,
  ativo boolean not null default true,
  created_at timestamptz default now()
);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'organizacoes_slug_formato') then
    alter table public.organizacoes
      add constraint organizacoes_slug_formato check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'organizacoes_api_key_hash_formato') then
    alter table public.organizacoes
      add constraint organizacoes_api_key_hash_formato check (api_key_hash ~ '^[0-9a-f]{64}$');
  end if;
end $$;

-- Um número de WhatsApp pertence a uma única organização (roteamento do webhook).
create unique index if not exists organizacoes_phone_number_id_uniq
  on public.organizacoes (whatsapp_phone_number_id)
  where whatsapp_phone_number_id is not null;

-- -----------------------------------------------------------------------------
-- 2. campanhas
-- -----------------------------------------------------------------------------
create table if not exists public.campanhas (
  id uuid primary key default gen_random_uuid(),
  organizacao_id uuid not null references public.organizacoes(id) on delete cascade,
  nome text not null,
  template_nome text not null,
  template_idioma text not null default 'pt_BR',
  variaveis_mapeamento jsonb not null default '[]'::jsonb,
  status text not null default 'rascunho' check (status in ('rascunho','ativa','pausada','concluida')),
  limite_diario int not null default 250,
  lote_por_minuto int not null default 15,
  horario_inicio time not null default '08:30',
  horario_fim time not null default '18:00',
  dias_semana int[] not null default '{1,2,3,4,5}',
  handoff_automatico boolean not null default true,
  total_leads int not null default 0,
  enviados int not null default 0,
  entregues int not null default 0,
  lidos int not null default 0,
  respondidos int not null default 0,
  falhas int not null default 0,
  created_at timestamptz default now()
);

-- Colunas operacionais complementares
alter table public.campanhas add column if not exists pausa_motivo text;
alter table public.campanhas add column if not exists atualizado_em timestamptz not null default now();

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'campanhas_limites_validos') then
    alter table public.campanhas add constraint campanhas_limites_validos
      check (limite_diario between 1 and 100000 and lote_por_minuto between 1 and 120);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'campanhas_janela_valida') then
    alter table public.campanhas add constraint campanhas_janela_valida
      check (horario_inicio < horario_fim);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'campanhas_dias_validos') then
    alter table public.campanhas add constraint campanhas_dias_validos
      check (cardinality(dias_semana) between 1 and 7 and dias_semana <@ array[1,2,3,4,5,6,7]);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'campanhas_mapeamento_array') then
    alter table public.campanhas add constraint campanhas_mapeamento_array
      check (jsonb_typeof(variaveis_mapeamento) = 'array');
  end if;
end $$;

create index if not exists campanhas_org_idx on public.campanhas (organizacao_id, created_at desc);
create index if not exists campanhas_ativas_idx on public.campanhas (status) where status = 'ativa';

-- -----------------------------------------------------------------------------
-- 3. leads_outbound
-- -----------------------------------------------------------------------------
create table if not exists public.leads_outbound (
  id uuid primary key default gen_random_uuid(),
  organizacao_id uuid not null references public.organizacoes(id) on delete cascade,
  campanha_id uuid not null references public.campanhas(id) on delete cascade,
  nome text not null,
  telefone_e164 text not null,
  empresa text,
  segmento text,
  dados_extras jsonb not null default '{}'::jsonb,
  status text not null default 'pendente' check (status in ('pendente','processando','enviado','entregue','lido','respondido','falhou','bloqueado_optout')),
  wamid text,
  enviado_crm boolean not null default false,
  erro_codigo text,
  erro_detalhe text,
  tentativas int not null default 0,
  enviado_em timestamptz,
  respondido_em timestamptz,
  created_at timestamptz default now()
);

-- Colunas operacionais complementares (contadores monotônicos e reserva da fila)
alter table public.leads_outbound add column if not exists entregue_em timestamptz;
alter table public.leads_outbound add column if not exists lido_em timestamptz;
alter table public.leads_outbound add column if not exists reservado_em timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'leads_outbound_telefone_formato') then
    -- 55 + DDD (2) + 9 dígitos, somente números (formato do wa_id da Meta)
    alter table public.leads_outbound add constraint leads_outbound_telefone_formato
      check (telefone_e164 ~ '^55[1-9][0-9]9[0-9]{8}$');
  end if;
end $$;

create unique index if not exists leads_outbound_campanha_telefone_uniq
  on public.leads_outbound (campanha_id, telefone_e164);
create index if not exists leads_outbound_wamid_idx
  on public.leads_outbound (wamid);
create index if not exists leads_outbound_fila_idx
  on public.leads_outbound (campanha_id, created_at, id) where status = 'pendente';
create index if not exists leads_outbound_envios_24h_idx
  on public.leads_outbound (campanha_id, enviado_em);
create index if not exists leads_outbound_processando_idx
  on public.leads_outbound (reservado_em) where status = 'processando';
create index if not exists leads_outbound_org_telefone_idx
  on public.leads_outbound (organizacao_id, telefone_e164);
create index if not exists leads_outbound_inbox_idx
  on public.leads_outbound (organizacao_id, respondido_em desc) where respondido_em is not null;

-- -----------------------------------------------------------------------------
-- 4. optouts_blacklist
-- -----------------------------------------------------------------------------
create table if not exists public.optouts_blacklist (
  organizacao_id uuid not null references public.organizacoes(id) on delete cascade,
  telefone_e164 text not null,
  motivo text not null check (motivo in ('palavra_chave','botao_meta','manual','numero_invalido')),
  created_at timestamptz default now(),
  primary key (organizacao_id, telefone_e164)
);

-- -----------------------------------------------------------------------------
-- 5. mensagens_inbox
-- -----------------------------------------------------------------------------
create table if not exists public.mensagens_inbox (
  id uuid primary key default gen_random_uuid(),
  organizacao_id uuid not null references public.organizacoes(id) on delete cascade,
  lead_id uuid not null references public.leads_outbound(id) on delete cascade,
  campanha_id uuid not null references public.campanhas(id) on delete cascade,
  direcao text not null check (direcao in ('entrada','saida')),
  conteudo text not null,
  wamid text,
  lida boolean not null default false,
  created_at timestamptz default now()
);

-- Deduplicação de reentregas do webhook da Meta
create unique index if not exists mensagens_inbox_wamid_uniq
  on public.mensagens_inbox (wamid) where wamid is not null;
create index if not exists mensagens_inbox_lead_idx
  on public.mensagens_inbox (lead_id, created_at);
create index if not exists mensagens_inbox_nao_lidas_idx
  on public.mensagens_inbox (organizacao_id, lead_id) where lida = false and direcao = 'entrada';

-- -----------------------------------------------------------------------------
-- RLS: ativado em tudo, sem policies => anon/authenticated não leem nem escrevem.
-- -----------------------------------------------------------------------------
alter table public.organizacoes      enable row level security;
alter table public.campanhas         enable row level security;
alter table public.leads_outbound    enable row level security;
alter table public.optouts_blacklist enable row level security;
alter table public.mensagens_inbox   enable row level security;

revoke all on table public.organizacoes      from anon, authenticated;
revoke all on table public.campanhas         from anon, authenticated;
revoke all on table public.leads_outbound    from anon, authenticated;
revoke all on table public.optouts_blacklist from anon, authenticated;
revoke all on table public.mensagens_inbox   from anon, authenticated;

grant all on table public.organizacoes      to service_role;
grant all on table public.campanhas         to service_role;
grant all on table public.leads_outbound    to service_role;
grant all on table public.optouts_blacklist to service_role;
grant all on table public.mensagens_inbox   to service_role;

-- =============================================================================
-- Contadores das campanhas (triggers por statement com transition tables:
-- uma importação de 1.000 leads gera um único UPDATE por campanha).
-- Cada contador é derivado de um marco do lead, então nunca "volta atrás".
-- =============================================================================
create or replace function public.tg_leads_contadores_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.campanhas c set
    total_leads = c.total_leads + a.total,
    enviados    = c.enviados    + a.enviados,
    entregues   = c.entregues   + a.entregues,
    lidos       = c.lidos       + a.lidos,
    respondidos = c.respondidos + a.respondidos,
    falhas      = c.falhas      + a.falhas
  from (
    select n.campanha_id,
           count(*)::int                                            as total,
           count(*) filter (where n.enviado_em    is not null)::int as enviados,
           count(*) filter (where n.entregue_em   is not null)::int as entregues,
           count(*) filter (where n.lido_em       is not null)::int as lidos,
           count(*) filter (where n.respondido_em is not null)::int as respondidos,
           count(*) filter (where n.status = 'falhou')::int         as falhas
      from novos n
     group by n.campanha_id
  ) a
  where c.id = a.campanha_id;
  return null;
end;
$$;

create or replace function public.tg_leads_contadores_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.campanhas c set
    enviados    = c.enviados    + a.enviados,
    entregues   = c.entregues   + a.entregues,
    lidos       = c.lidos       + a.lidos,
    respondidos = c.respondidos + a.respondidos,
    falhas      = c.falhas      + a.falhas
  from (
    select n.campanha_id,
           sum((n.enviado_em    is not null)::int - (o.enviado_em    is not null)::int)::int as enviados,
           sum((n.entregue_em   is not null)::int - (o.entregue_em   is not null)::int)::int as entregues,
           sum((n.lido_em       is not null)::int - (o.lido_em       is not null)::int)::int as lidos,
           sum((n.respondido_em is not null)::int - (o.respondido_em is not null)::int)::int as respondidos,
           sum((n.status = 'falhou')::int         - (o.status = 'falhou')::int)::int         as falhas
      from novos n
      join antigos o on o.id = n.id
     group by n.campanha_id
  ) a
  where c.id = a.campanha_id
    and (a.enviados <> 0 or a.entregues <> 0 or a.lidos <> 0 or a.respondidos <> 0 or a.falhas <> 0);
  return null;
end;
$$;

create or replace function public.tg_leads_contadores_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.campanhas c set
    total_leads = c.total_leads - a.total,
    enviados    = c.enviados    - a.enviados,
    entregues   = c.entregues   - a.entregues,
    lidos       = c.lidos       - a.lidos,
    respondidos = c.respondidos - a.respondidos,
    falhas      = c.falhas      - a.falhas
  from (
    select o.campanha_id,
           count(*)::int                                            as total,
           count(*) filter (where o.enviado_em    is not null)::int as enviados,
           count(*) filter (where o.entregue_em   is not null)::int as entregues,
           count(*) filter (where o.lido_em       is not null)::int as lidos,
           count(*) filter (where o.respondido_em is not null)::int as respondidos,
           count(*) filter (where o.status = 'falhou')::int         as falhas
      from antigos o
     group by o.campanha_id
  ) a
  where c.id = a.campanha_id;
  return null;
end;
$$;

create or replace trigger leads_contadores_insert
  after insert on public.leads_outbound
  referencing new table as novos
  for each statement execute function public.tg_leads_contadores_insert();

create or replace trigger leads_contadores_update
  after update on public.leads_outbound
  referencing old table as antigos new table as novos
  for each statement execute function public.tg_leads_contadores_update();

create or replace trigger leads_contadores_delete
  after delete on public.leads_outbound
  referencing old table as antigos
  for each statement execute function public.tg_leads_contadores_delete();

create or replace function public.tg_campanhas_atualizado_em()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.atualizado_em := now();
  return new;
end;
$$;

create or replace trigger campanhas_atualizado_em
  before update of status, limite_diario, lote_por_minuto, horario_inicio, horario_fim,
                   dias_semana, handoff_automatico, nome, template_nome, template_idioma,
                   variaveis_mapeamento
  on public.campanhas
  for each row execute function public.tg_campanhas_atualizado_em();

-- =============================================================================
-- 6. claim_lote_disparo — reserva leads para envio
--
--   * FOR UPDATE SKIP LOCKED: execuções concorrentes nunca pegam o mesmo lead.
--   * Só organizações ativas e com credenciais da Meta; só campanhas 'ativa'.
--   * Janela comercial no fuso America/Cuiaba, usando a configuração da campanha
--     (padrão: segunda a sexta, 08:30–18:00).
--   * Respeita limite_diario (envios nas últimas 24h + reservas em andamento)
--     e lote_por_minuto por campanha.
--   * Leads cujo telefone está na blacklist viram 'bloqueado_optout'.
--   * Reservas órfãs (worker interrompido há > 15 min) voltam para a fila.
-- =============================================================================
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
  v_local timestamp := now() at time zone 'America/Cuiaba';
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

-- =============================================================================
-- Devolve leads reservados para a fila. Com p_estornar_tentativa = true a
-- tentativa não é contabilizada (lead nem chegou a ser tentado: rate limit,
-- campanha pausada).
-- =============================================================================
create or replace function public.liberar_leads(p_lead_ids uuid[], p_estornar_tentativa boolean)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.leads_outbound l
     set status = 'pendente',
         reservado_em = null,
         tentativas = case when p_estornar_tentativa then greatest(l.tentativas - 1, 0) else l.tentativas end
   where l.id = any (p_lead_ids)
     and l.status = 'processando';
$$;

-- =============================================================================
-- Atualização de status vinda do webhook (sent/delivered/read/failed).
-- Nunca regride o status: um 'delivered' atrasado não desfaz um 'read'.
-- Escopo por organização: um número só atualiza leads da própria organização.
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
end;
$$;

-- =============================================================================
-- Opt-out: grava na blacklist e bloqueia os leads ainda não contatados.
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
     set status = 'bloqueado_optout'
   where l.organizacao_id = p_organizacao_id
     and l.telefone_e164 = p_telefone
     and l.status in ('pendente','respondido','enviado','entregue','lido');
end;
$$;

-- =============================================================================
-- Resposta do lead: grava no inbox (idempotente por wamid), marca 'respondido'
-- ou 'bloqueado_optout' e reserva atomicamente o handoff ao CRM.
-- =============================================================================
create or replace function public.registrar_mensagem_entrada(
  p_organizacao_id uuid,
  p_lead_id uuid,
  p_conteudo text,
  p_wamid text,
  p_ts timestamptz,
  p_optout_motivo text default null
)
returns table (duplicada boolean, handoff boolean)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_lead record;
  v_inserida uuid;
  v_handoff boolean := false;
begin
  select l.id, l.campanha_id, l.telefone_e164, c.handoff_automatico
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

  insert into public.mensagens_inbox (organizacao_id, lead_id, campanha_id, direcao, conteudo, wamid, created_at)
  values (p_organizacao_id, p_lead_id, v_lead.campanha_id, 'entrada', p_conteudo, p_wamid, coalesce(p_ts, now()))
  on conflict (wamid) where wamid is not null do nothing
  returning id into v_inserida;

  if v_inserida is null then
    return query select true, false;
    return;
  end if;

  update public.leads_outbound l
     set respondido_em = coalesce(l.respondido_em, coalesce(p_ts, now())),
         status = case when l.status = 'bloqueado_optout' then l.status else 'respondido' end,
         reservado_em = null
   where l.id = p_lead_id;

  if p_optout_motivo is not null then
    perform public.registrar_optout(p_organizacao_id, v_lead.telefone_e164, p_optout_motivo);
  elsif v_lead.handoff_automatico then
    update public.leads_outbound l
       set enviado_crm = true
     where l.id = p_lead_id
       and l.enviado_crm = false
       and l.status <> 'bloqueado_optout';
    v_handoff := found;
  end if;

  return query select false, v_handoff;
end;
$$;

-- =============================================================================
-- Inbox agregado para a API do CRM (sempre filtrado pela organização).
-- =============================================================================
create or replace function public.listar_inbox(
  p_organizacao_id uuid,
  p_campanha_id uuid default null,
  p_limite int default 50,
  p_offset int default 0
)
returns table (
  lead_id uuid,
  campanha_id uuid,
  campanha_nome text,
  nome text,
  telefone_e164 text,
  empresa text,
  segmento text,
  status text,
  enviado_crm boolean,
  respondido_em timestamptz,
  ultima_mensagem text,
  ultima_mensagem_em timestamptz,
  ultima_direcao text,
  nao_lidas int,
  janela_24h_aberta boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select l.id, l.campanha_id, c.nome, l.nome, l.telefone_e164, l.empresa, l.segmento,
         l.status, l.enviado_crm, l.respondido_em,
         u.conteudo, u.created_at, u.direcao,
         (select count(*)::int from public.mensagens_inbox m
           where m.lead_id = l.id and m.direcao = 'entrada' and m.lida = false),
         coalesce((select max(m.created_at) from public.mensagens_inbox m
                    where m.lead_id = l.id and m.direcao = 'entrada') > now() - interval '24 hours', false)
    from public.leads_outbound l
    join public.campanhas c on c.id = l.campanha_id
    left join lateral (
      select m.conteudo, m.created_at, m.direcao
        from public.mensagens_inbox m
       where m.lead_id = l.id
       order by m.created_at desc
       limit 1
    ) u on true
   where l.organizacao_id = p_organizacao_id
     and l.respondido_em is not null
     and (p_campanha_id is null or l.campanha_id = p_campanha_id)
   order by coalesce(u.created_at, l.respondido_em) desc
   limit least(greatest(coalesce(p_limite, 50), 1), 100)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

-- =============================================================================
-- Permissões das funções: somente service_role.
-- =============================================================================
revoke all on function public.claim_lote_disparo(int) from public, anon, authenticated;
revoke all on function public.liberar_leads(uuid[], boolean) from public, anon, authenticated;
revoke all on function public.registrar_status_whatsapp(uuid, text, text, timestamptz, text, text) from public, anon, authenticated;
revoke all on function public.registrar_optout(uuid, text, text) from public, anon, authenticated;
revoke all on function public.registrar_mensagem_entrada(uuid, uuid, text, text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.listar_inbox(uuid, uuid, int, int) from public, anon, authenticated;
revoke all on function public.tg_leads_contadores_insert() from public, anon, authenticated;
revoke all on function public.tg_leads_contadores_update() from public, anon, authenticated;
revoke all on function public.tg_leads_contadores_delete() from public, anon, authenticated;
revoke all on function public.tg_campanhas_atualizado_em() from public, anon, authenticated;

grant execute on function public.claim_lote_disparo(int) to service_role;
grant execute on function public.liberar_leads(uuid[], boolean) to service_role;
grant execute on function public.registrar_status_whatsapp(uuid, text, text, timestamptz, text, text) to service_role;
grant execute on function public.registrar_optout(uuid, text, text) to service_role;
grant execute on function public.registrar_mensagem_entrada(uuid, uuid, text, text, timestamptz, text) to service_role;
grant execute on function public.listar_inbox(uuid, uuid, int, int) to service_role;

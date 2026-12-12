-- =============================================================================
-- 003 — Janela de disparo padrão: 07:00–22:00, segunda a domingo
--
-- A janela é avaliada por claim_lote_disparo e claim_followups_cadencia
-- (horario_fim é exclusivo: último envio às 21:59) no horário de Brasília
-- desde a 004 (antes, America/Cuiaba).
-- dias_semana segue a convenção ISO (extract(isodow)): 1 = segunda … 7 = domingo.
--
-- Só altera os DEFAULTs: campanhas já existentes mantêm a configuração atual.
-- Já aplicada manualmente no projeto remoto via SQL Editor; registrada aqui
-- para manter o histórico de migrations. Idempotente.
-- =============================================================================
alter table public.campanhas
  alter column horario_inicio set default '07:00:00',
  alter column horario_fim    set default '22:00:00',
  alter column dias_semana    set default '{1,2,3,4,5,6,7}'::integer[];

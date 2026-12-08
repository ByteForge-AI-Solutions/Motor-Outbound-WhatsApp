-- Agenda o processar-fila-disparo para rodar a cada minuto.
-- NÃO é uma migração (contém segredo): rode uma vez no SQL Editor do Supabase,
-- substituindo <PROJECT_REF> e <CRON_TOKEN> (o mesmo valor do secret CRON_TOKEN).

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Guarda o token no Vault em vez de deixá-lo em texto puro no job.
select vault.create_secret('<CRON_TOKEN>', 'outbound_cron_token', 'Token do processar-fila-disparo');

select cron.schedule(
  'processar-fila-disparo',
  '* * * * *',
  $$
  select net.http_post(
    url := 'https://<PROJECT_REF>.supabase.co/functions/v1/processar-fila-disparo',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-token', (select decrypted_secret from vault.decrypted_secrets where name = 'outbound_cron_token')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  );
  $$
);

-- Para remover: select cron.unschedule('processar-fila-disparo');

# CLAUDE.md

Guia para o Claude Code no **Motor Outbound WhatsApp**: prospecção ativa pela WhatsApp Cloud API, multi-tenant, usada pelo CRM do escritório Dias & Fernandes Advogados (`../Sistema-Advocacia-Fernanda`). O `README.md` documenta a arquitetura, a API do CRM, a cadência, a Cláudia e o handoff; este arquivo traz só as regras de trabalho.

@AGENTS.md

## Estado operacional

- **Antes de qualquer tarefa operacional** (deploy, migração, campanha, importação, disparo ou limpeza de dados), leia `../Sistema-Advocacia-Fernanda/STATUS.md`.
- **Ao concluir cada entrega neste repositório**, atualize aquele arquivo. Este repositório não tem STATUS próprio, e o estado operacional não fica neste CLAUDE.md.
- A implantação de código não libera campanha: confira lá as pendências antes de importar lote ou ativar campanha.

## Caminhos críticos

| Caminho | O que é |
|---|---|
| `supabase/migrations/001…005_*.sql` | Banco (RLS sem policies: só `service_role`). A `003_janela_disparo_padrao.sql` só altera os 3 defaults de `campanhas`. A `004_fuso_brasilia_janela_disparo.sql` redefine as duas funções de reserva no horário de Brasília. A `005_suspensao_prospeccao.sql` cria `controle_prospeccao` (trava de operações e envios, nasce suspensa) e redefine as duas funções de reserva com a trava. **Se 001 ou 002 forem reaplicadas, reaplique a 004 e depois a 005; se a 004 for reaplicada, reaplique a 005 depois.** |
| `supabase/functions/processar-fila-disparo/` | Primeiro contato e follow-ups (cron a cada minuto) |
| `supabase/functions/webhook-whatsapp-meta/` | Webhook da Meta, opt-out, Cláudia e handoff ao CRM |
| `supabase/functions/api-crm-bridge/` | API REST usada pelo CRM (`x-org-api-key`) |
| `supabase/functions/_shared/` | Código puro comum a Deno e Node. Destaques: `agente-ia.ts` (Cláudia), `crm-agenda.ts` (agenda no CRM), `crm.ts` (handoff), `telefone.ts`, `optout.ts`, `catalogo-templates.ts` |
| `supabase/cron/agendar-processamento-fila.sql` | Agendamento do cron. É preenchido com segredo na hora de rodar; nunca faça commit dele preenchido. |
| `src/app/admin`, `src/app/login` | Painel administrativo |
| `tests/` | Vitest: unitários e `tests/sql/` (PGlite) |

**Contratos com o CRM:** o corpo do handoff (`receber-lead-outbound`), as rotas de agenda (`/api/outbound/horarios-disponiveis` e `/agendar-reuniao`), a API do `api-crm-bridge` e o `higienizarTelefoneBR` (copiado no CRM como `normalizarTelefoneE164`) têm espelho no CRM. Mudou um deles? Ajuste e teste o lado do CRM na mesma entrega.

## Fuso e agendamento

- Fuso oficial: **horário de Brasília (`America/Sao_Paulo`)** na janela de disparo, nos follow-ups, nas mensagens e no agendamento. Nunca use o fuso do servidor nem o de Cuiabá.
- Janela padrão: todos os dias, 07:00–22:00, com término exclusivo. Os dias seguem o ISO (`isodow`, 1 = segunda … 7 = domingo).
- As regras permanentes do agendamento pela Cláudia estão no `README.md` ("Atendimento inicial pela IA" e "Agendamento pela IA") e no `CLAUDE.md` do CRM (Edge `outbound-agenda`). O instante enviado ao CRM é o `inicio` devolvido por ele, com fuso explícito.

## Validação por tipo de entrega

Rodar na raiz do repositório:

| Entrega | Comandos |
|---|---|
| Qualquer mudança em código | `npm run typecheck` (`next typegen && tsc --noEmit`), `npm run lint` e `npm test` |
| Painel Next.js | os de cima + `npm run build`, ou tudo de uma vez com `npm run verificar` |
| Edge Functions (`supabase/functions/`) | `npm test` + `npm run check:functions` (`deno check` via `npx deno@2` nas 3 funções; precisa de rede na primeira vez) |
| Migração nova | arquivo numerado seguinte em `supabase/migrations/`, coberto em `tests/sql/`, e `npm test` |

Não há arquivos protegidos por hash neste repositório. O que for mudar contrato com o CRM segue a regra acima. O bloco do `AGENTS.md` é regravado pelo `next dev`; não o apague.

## Segredos e dados

- Não abra, não copie, não cite e não faça commit de `.env.local`, credenciais, tokens (Meta, OpenAI, `CRON_TOKEN`, `crm_webhook_token`), `OUTBOUND_API_KEY`, `service_role` ou valores de `supabase secrets`. Para saber os nomes das variáveis, use `.env.example` e o `README.md`.
- Planilhas de leads, telefones e conversas são dados pessoais (LGPD). Não os leia, não os copie para fixtures, logs, commits ou documentação.
- Sem autorização explícita, não importe lotes, não ative campanhas, não envie mensagens, não faça deploy e não mexa no histórico de migrações.
- A prospecção está suspensa (`controle_prospeccao`, migração 005). Não libere `operacoes_liberadas` nem `envios_liberados` sem a autorização expressa descrita no `STATUS.md` do CRM; não crie botão de reativação no painel.

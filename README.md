# Motor Outbound WhatsApp

Sistema multi-tenant de prospecção ativa pela **WhatsApp Cloud API oficial** para escritórios de advocacia.
Cada escritório é uma `organizacao` com número de WhatsApp, token da Meta e CRM próprios. O CRM de cada
cliente controla campanhas, importa leads e atende o inbox por uma API REST. Os leads que respondem são
enviados automaticamente para o CRM por webhook.

```
            ┌──────────────── pg_cron (1/min) ───────────────┐
            ▼                                                │
 processar-fila-disparo ──claim_lote_disparo()──▶ Postgres (RLS, só service_role)
            │                                                ▲
            ▼ templates                                      │
     Meta Graph API v21.0 ──webhooks──▶ webhook-whatsapp-meta ──handoff──▶ CRM do escritório
                                                             ▲
 CRM do escritório (/painel/prospeccao) ──x-org-api-key──▶ api-crm-bridge
 Painel /admin (Next.js) ──Supabase Auth + service_role──▶ cadastro de organizações
```

## Estrutura

| Caminho | Conteúdo |
| --- | --- |
| `supabase/migrations/001_motor_outbound_multitenant.sql` | Tabelas, RLS, triggers de contadores e funções (`claim_lote_disparo`, `registrar_status_whatsapp`, `registrar_mensagem_entrada`, `registrar_optout`, `liberar_leads`, `listar_inbox`) |
| `supabase/functions/_shared/` | Código puro compartilhado entre Deno e Node: HMAC/API key, higienizador de telefone, opt-out, Meta, CRM, validação, repositório |
| `supabase/functions/<nome>/handler.ts` | Lógica de cada Edge Function, com dependências injetadas (testável no Node) |
| `supabase/functions/<nome>/index.ts` | Entrypoint Deno (`Deno.serve`) |
| `supabase/cron/agendar-processamento-fila.sql` | Agendamento do cron (rodar manualmente, contém segredo) |
| `src/app/admin`, `src/app/login` | Painel administrativo global |
| `tests/` | Testes unitários (vitest) e de integração SQL (PGlite) |

## Configuração

### 1. Banco
```bash
supabase link --project-ref <PROJECT_REF>
supabase db push            # aplica supabase/migrations/001_...
```
A migração é idempotente. Todas as tabelas têm RLS ativado e nenhuma policy: `anon` e `authenticated`
não têm acesso. Só o `service_role` (Edge Functions e server actions do painel) lê e escreve.

### 2. Edge Functions
```bash
supabase secrets set CRON_TOKEN=$(openssl rand -hex 32) \
  META_APP_SECRET=<app-secret> META_WEBHOOK_VERIFY_TOKEN=<texto-livre> META_GRAPH_VERSION=v21.0

supabase functions deploy processar-fila-disparo --no-verify-jwt
supabase functions deploy webhook-whatsapp-meta --no-verify-jwt
supabase functions deploy api-crm-bridge --no-verify-jwt
```
Opcionais: `FILA_LOTE_MAXIMO` (padrão 60 leads por execução) e `CRM_ALLOWED_ORIGINS` (CORS, separado por vírgula).
O recomendado é o CRM chamar a API **pelo backend**, para que a API key nunca chegue ao navegador.

### 3. Cron
Edite e execute `supabase/cron/agendar-processamento-fila.sql` no SQL Editor (pg_cron + pg_net + Vault).

### 4. Webhook da Meta
No app da Meta → WhatsApp → Configuration:
- Callback URL: `https://<PROJECT_REF>.supabase.co/functions/v1/webhook-whatsapp-meta`
- Verify token: o valor de `META_WEBHOOK_VERIFY_TOKEN`
- Assine o campo `messages`.

Um único app da Meta pode atender todos os escritórios: o webhook roteia cada evento pelo
`metadata.phone_number_id`, que é único por organização.

### 5. Painel
```bash
cp .env.example .env.local   # preencha as variáveis do painel
npm install
npm run dev                  # http://localhost:3000/admin
```
Crie o usuário administrador em Supabase → Authentication → Users e inclua o e-mail em `ADMIN_EMAILS`.
No `/admin`, cadastre o escritório (nome, Phone Number ID, token System User da Meta, URL e token do
webhook do CRM). A **OUTBOUND_API_KEY** aparece uma única vez. No banco fica só o SHA-256 dela.

## Cadência e limites

`claim_lote_disparo(p_limite)` reserva leads com `FOR UPDATE SKIP LOCKED` (execuções concorrentes nunca
pegam o mesmo lead) e só considera:
- organização `ativo = true` e com Phone Number ID e token configurados;
- campanha `status = 'ativa'`;
- janela comercial da campanha no fuso **America/Cuiaba** (padrão: segunda a sexta, 08:30–18:00);
- `limite_diario` contando envios das últimas 24h mais as reservas em andamento;
- `lote_por_minuto` por campanha, com o cron rodando a cada minuto.

Telefones na blacklist viram `bloqueado_optout` no momento da reserva. Reservas órfãs (função
interrompida há mais de 15 min) voltam para a fila. Se a Meta já devolveu o `wamid`, o lead não é reenviado.

Erros da Meta:
| Classe | Exemplos | Ação |
| --- | --- | --- |
| Rate limit | HTTP 429, `130429`, `131048`, `131056`, `80007` | Pausa a campanha, devolve os leads do número à fila **sem consumir tentativa** |
| Configuração | token `190`, template `132xxx`, conta `131031`/`131042` | Pausa a campanha (`pausa_motivo`) e devolve os leads |
| Transitório | rede, HTTP 5xx, `131000` | Volta para a fila (até 3 tentativas) |
| Destinatário | `131026`, `100`… | Lead `falhou` |

Com os padrões (`limite_diario = 250`, tier inicial da Meta), uma base de 7.551 leads leva cerca de
31 dias úteis. Suba o `limite_diario` via `PATCH /campanhas` conforme o tier do número aumentar
(1K/10K/100K). O limite é por campanha. Se houver campanhas simultâneas no mesmo número, a soma dos
limites diários delas deve caber no tier.

## API do CRM (`api-crm-bridge`)

Base: `https://<PROJECT_REF>.supabase.co/functions/v1/api-crm-bridge`. Header obrigatório:
`x-org-api-key: <OUTBOUND_API_KEY>`. A chave identifica a organização, e todas as operações ficam
restritas a ela.

| Método e rota | Corpo / query | Resposta |
| --- | --- | --- |
| `GET /resumo` | — | `organizacao`, `metricas` (enviados, entregues, lidos, respondidos, falhas, optouts, não lidas, taxa de resposta) e `campanhas` |
| `POST /campanhas` | `nome`, `template_nome`, `template_idioma?`, `variaveis_mapeamento?`, `limite_diario?`, `lote_por_minuto?`, `horario_inicio?`, `horario_fim?`, `dias_semana?`, `handoff_automatico?` | `201 { campanha }` |
| `PATCH /campanhas` | `id`, `acao?` (`iniciar`/`pausar`/`concluir`), `limite_diario?`, `lote_por_minuto?`, `handoff_automatico?` | `{ campanha }` |
| `POST /importar-lote` | `campanha_id`, `leads[]` (máx. 1.000: `nome`, `telefone`, `empresa?`, `segmento?`, `dados_extras?`) | `recebidos`, `importados`, `ignorados`, `detalhes_ignorados { duplicados, optout, invalidos }`, `invalidos[]` |
| `GET /inbox` | `?campanha_id&pagina&limite` ou `?lead_id` | lista de conversas ou `{ lead, mensagens }` |
| `POST /responder` | `{ acao: "mensagem", lead_id, texto }` · `{ acao: "bloquear_optout", lead_id }` · `{ acao: "reenviar_crm", lead_id }` · `{ acao: "marcar_lida", lead_id }` | `{ ok: true, ... }` |

`variaveis_mapeamento` preenche `{{1}}`, `{{2}}`… do template, na ordem. Cada item pode ser uma string
(`"nome"`, `"primeiro_nome"`, `"empresa"`, `"segmento"`, `"telefone"`, `"extras.<chave>"`, `"fixo:<texto>"`)
ou um objeto `{ "campo": "...", "padrao": "valor se vazio", "componente": "body" | "header" }`.

Importar 7.551 leads significa 8 chamadas seguidas de `POST /importar-lote`. O telefone é
re-higienizado (`55 + DDD + 9 dígitos`). Duplicados (no lote ou já na campanha), números na blacklist
da organização e inválidos são ignorados e contabilizados.

`mensagem` só é aceita dentro da janela de 24h desde a última mensagem do lead (regra da Meta). Fora
dela, retorna `409 janela_24h_expirada`.

```bash
curl -X POST "$BASE/importar-lote" -H "x-org-api-key: $OUTBOUND_API_KEY" -H "content-type: application/json" \
  -d '{"campanha_id":"<uuid>","leads":[{"nome":"Maria Souza","telefone":"(65) 99999-1234","dados_extras":{"cidade":"Cuiabá"}}]}'
```

### Handoff para o CRM
Quando o lead responde e a campanha tem `handoff_automatico = true`, o sistema faz um POST, **uma única vez por lead**:
```http
POST <crm_webhook_url>
x-outbound-webhook-token: <crm_webhook_token>
Content-Type: application/json

{ "nome": "...", "telefone": "5565999991234", "empresa": "...", "segmento": "...",
  "campanha_nome": "...", "primeira_resposta": "...", "dados_extras": { ... } }
```
Se o CRM não responder 2xx, `enviado_crm` volta a `false` e é possível reenviar com `reenviar_crm`.

### Opt-out
São tratados como pedido de saída: `sair`, `parar`, `stop`, `cancelar`, `remover` (em mensagens de até
4 palavras), frases como "não tenho interesse" em qualquer mensagem, botões de template com esses textos
(incluindo "Parar promoções" da Meta) e falhas de entrega `131050` (usuário bloqueou marketing). A falha
`131026` (número sem WhatsApp) vai para a blacklist como `numero_invalido`. A palavra solta em mensagem
longa **não** conta, para evitar falso positivo em casos como "quero cancelar meu contrato com o banco".

## Segurança
- `x-cron-token` com no mínimo 32 caracteres. Se o secret configurado for menor, a função recusa operar.
- Assinatura `X-Hub-Signature-256` validada sobre o corpo bruto com `META_APP_SECRET`.
- API key no formato `mob_<org>_<segredo>`. No banco fica só o SHA-256, e a validação também roda com
  hash fictício quando a organização não existe.
- Todas as comparações de segredos são feitas em tempo constante.
- Tokens da Meta e do CRM nunca são enviados ao navegador: o painel só mostra se estão configurados.
- Funções `SECURITY DEFINER` com `search_path = ''` e `EXECUTE` apenas para `service_role`.

## Desenvolvimento
```bash
npm test            # vitest: unitários + integração SQL (PGlite)
npm run typecheck   # next typegen + tsc
npm run lint
npm run build
npm run verificar   # tudo acima em sequência
```

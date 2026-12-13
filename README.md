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
| `supabase/migrations/002_catalogo_cadencia_agente_ia.sql` | Estado da cadência e do agente de IA nos leads, autor das mensagens, `claim_followups_cadencia`, `registrar_followup_enviado`, `liberar_followups` |
| `supabase/functions/_shared/catalogo-templates.ts` | Catálogo dos 9 templates aprovados na Meta (categoria, descrição, variáveis, etapa da cadência) |
| `supabase/functions/_shared/agente-ia.ts` | Agente conversacional (OpenAI `gpt-4o-mini` com tool calling) |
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
  META_APP_SECRET=<app-secret> META_WEBHOOK_VERIFY_TOKEN=<texto-livre> META_GRAPH_VERSION=v21.0 \
  OPENAI_API_KEY=<chave-da-openai>

supabase functions deploy processar-fila-disparo --no-verify-jwt
supabase functions deploy webhook-whatsapp-meta --no-verify-jwt
supabase functions deploy api-crm-bridge --no-verify-jwt
```
Opcionais: `FILA_LOTE_MAXIMO` (padrão 60 envios por execução, somando primeiro contato e follow-ups),
`CRM_ALLOWED_ORIGINS` (CORS, separado por vírgula), `OPENAI_MODEL` (padrão `gpt-4o-mini`) e `CRM_BASE_URL`
(URL base do CRM com as rotas de agenda, ex.: `https://sistema-advocacia-fernanda.vercel.app`; veja
"Agendamento pela IA").
O recomendado é o CRM chamar a API **pelo backend**, para que a API key nunca chegue ao navegador.

### 3. Cron
Edite e execute `supabase/cron/agendar-processamento-fila.sql` no SQL Editor (pg_cron + pg_net + Vault).

O agente de IA é ligado **por organização** (desligado por padrão, para não responder em nome de
outros escritórios):
```sql
update public.organizacoes
   set agente_ia_ativo = true, agente_ia_nome = 'Cláudia', agente_ia_escritorio = 'Dias & Fernandes Advogados'
 where slug = '<slug-do-escritorio>';
```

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

## Suspensão da prospecção (migração 005)

A tabela `controle_prospeccao` (uma linha, `id = 1`) é a trava da prospecção ativa. Os dois campos nascem
**falsos** ao aplicar a 005, e linha ausente ou erro de leitura também valem como suspenso (falha fechada):

| Campo | Libera | Com `false` |
| --- | --- | --- |
| `operacoes_liberadas` | `POST /campanhas`, `PATCH /campanhas` (ativar, pausar, concluir, limites) e `POST /importar-lote` | `423 operacoes_suspensas` |
| `envios_liberados` | primeiro contato e follow-up (`processar-fila-disparo` e as duas funções de reserva) e `POST /templates/enviar` | fila: `200 { suspenso: true, codigo: "envios_suspensos" }` sem reservar; avulso: `423 envios_suspensos` |

- A API responde 423 **antes** de autenticar, ler o corpo, gravar ou chamar a Meta.
- As funções `claim_lote_disparo` e `claim_followups_cadencia` têm a mesma trava no SQL: com a prospecção
  suspensa, não reservam nada, nem recuperam reservas órfãs. **Se a 004 (ou a 001/002) for reaplicada,
  reaplique a 005 depois.**
- Continuam funcionando: webhook da Meta, Cláudia, handoff ao CRM, opt-out, `POST /responder` (resposta
  humana dentro da janela de 24 h, marcar como lida, bloquear opt-out, reenviar ao CRM) e as leituras
  (`/resumo`, `/templates`, `/historico`, `/inbox`).
- Não há botão no painel. A liberação é um `update` com a chave de servidor, feito só com autorização
  expressa. O procedimento fica no `STATUS.md` do CRM.

## Cadência e limites

`claim_lote_disparo(p_limite)` reserva leads com `FOR UPDATE SKIP LOCKED` (execuções concorrentes nunca
pegam o mesmo lead) e só considera:
- organização `ativo = true` e com Phone Number ID e token configurados;
- campanha `status = 'ativa'`;
- janela comercial da campanha no **horário de Brasília (America/Sao_Paulo)**, o fuso oficial do escritório
  (migração 004): dia por `extract(isodow)` (1 = segunda … 7 = domingo) e hora em `[horario_inicio, horario_fim)`,
  com término exclusivo. Padrão (003 e API): **todos os dias, 07:00–22:00** (último lote até 21:59). Campanhas
  antigas mantêm os horários configurados, agora lidos em Brasília. Se a 001 ou a 002 forem reaplicadas,
  reaplique a 004 depois (elas trazem a versão antiga, em Cuiabá);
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

### Follow-up automático
O mesmo cron, depois do primeiro contato, chama `claim_followups_cadencia` com a capacidade que sobrou.
Para leads de campanhas `ativa` cujo template é `execucao_fiscal_contato_v8`, já entregues, sem resposta
e sem opt-out:

| Etapa | Vence em | Template |
| --- | --- | --- |
| 1 | 24h após o primeiro contato | `tributario_followup_24h_v2` |
| 2 | 48h | `tributario_followup_48h_v2` |
| 3 | 72h | `tributario_followup_72h_v2` |
| 4 | 96h (encerra o ciclo) | `tributario_encerramento_v2` |

- Os follow-ups respeitam a janela comercial e o `lote_por_minuto` da campanha. Entre dois follow-ups há
  sempre no mínimo 24h: se um atrasar (por exemplo, no fim de semana), os seguintes não se acumulam.
- Qualquer resposta do lead (inclusive pelo mesmo telefone em outra campanha da organização) e qualquer
  opt-out encerram a cadência na hora (`cadencia_encerrada_motivo` = `resposta` / `optout`).
- Pausar ou concluir a campanha suspende os follow-ups pendentes.
- Os erros da Meta seguem a tabela acima. Erro do destinatário ou 3 falhas transitórias encerram a cadência
  do lead (`falha`).
- `{{1}}` (nome) usa o primeiro nome do lead.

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
| `GET /templates` | — | `{ templates }`: os 9 templates com `nome`, `categoria`, `idioma`, `uso`, `descricao`, `cadencia` e `variaveis[] { posicao, nome, descricao, campo_lead }` |
| `POST /templates/enviar` | `template`, `lead_id` **ou** `telefone`, `variaveis?` (objeto por nome: `nome`, `empresa`, `advogado`, `data`, `horario`, `link`) | `{ ok, wamid, telefone, lead_id, variaveis, historico_registrado }` |
| `GET /historico` | `?lead_id` ou `?telefone` | `{ lead, atendimento { ia_pausada, ia_pausada_motivo, resumo_qualificacao, enviado_crm }, cadencia { etapa, ultimo_envio_em, encerrada_motivo, proximo_template }, mensagens[] }` |

`variaveis_mapeamento` preenche `{{1}}`, `{{2}}`… do template, na ordem. Cada item pode ser uma string
(`"nome"`, `"primeiro_nome"`, `"empresa"`, `"segmento"`, `"telefone"`, `"extras.<chave>"`, `"fixo:<texto>"`)
ou um objeto `{ "campo": "...", "padrao": "valor se vazio", "componente": "body" | "header" }`.

Importar 7.551 leads significa 8 chamadas seguidas de `POST /importar-lote`. O telefone é
re-higienizado (`55 + DDD + 9 dígitos`). Duplicados (no lote ou já na campanha), números na blacklist
da organização e inválidos são ignorados e contabilizados.

Em `POST /campanhas` com um template do catálogo, `variaveis_mapeamento` vazio é preenchido
automaticamente (`execucao_fiscal_contato_v8` → `["empresa"]`). Se for informado com quantidade diferente
das variáveis do template, a resposta é 422.

`POST /templates/enviar` é o disparo individual usado pelo CRM (confirmação de reunião, lembretes 24h/1h,
reagendamento). `nome` e `empresa` são preenchidos a partir do lead quando omitidos. As outras variáveis
são obrigatórias (`422 variaveis_ausentes { faltando }`). Números em opt-out retornam `409 lead_optout`. Se
o telefone não pertencer a nenhum lead da organização, o template é enviado mesmo assim, mas não há
histórico onde gravá-lo (`historico_registrado: false`).

```bash
curl -X POST "$BASE/templates/enviar" -H "x-org-api-key: $OUTBOUND_API_KEY" -H "content-type: application/json" \
  -d '{"template":"tributario_confirmacao_reuniao_v2","lead_id":"<uuid>",
       "variaveis":{"advogado":"Dr. João","data":"12/12/2026","horario":"14h30","link":"https://meet.exemplo.com/abc"}}'
```

Cada mensagem do histórico tem `autor`: `lead`, `ia`, `operador` (texto via `/responder`), `campanha`
(primeiro contato), `cadencia` (follow-up) ou `crm` (template via `/templates/enviar`).

`mensagem` só é aceita dentro da janela de 24h desde a última mensagem do lead (regra da Meta). Fora
dela, retorna `409 janela_24h_expirada`.

```bash
curl -X POST "$BASE/importar-lote" -H "x-org-api-key: $OUTBOUND_API_KEY" -H "content-type: application/json" \
  -d '{"campanha_id":"<uuid>","leads":[{"nome":"Maria Souza","telefone":"(65) 99999-1234","dados_extras":{"cidade":"Cuiabá"}}]}'
```

### Atendimento inicial pela IA (Cláudia)
Com `OPENAI_API_KEY` configurada e `agente_ia_ativo = true` na organização, cada mensagem recebida dentro
da janela de 24h é gravada no histórico e respondida pela persona configurada (padrão: "Cláudia, atendente
do escritório <agente_ia_escritorio>"), via `gpt-4o-mini` em `https://api.openai.com/v1/chat/completions`.
A Meta recebe o 200 na hora, e o atendimento roda em `EdgeRuntime.waitUntil`.

A cada turno, o modelo chama a ferramenta `registrar_turno` (tool calling com `strict: true`), que devolve
a resposta e a classificação:

| Classificação | Ação |
| --- | --- |
| `continuar` | Envia a resposta (1 a 3 frases) e segue a conversa |
| `opt_out` | Grava na blacklist (`agente_ia`), encerra a cadência e envia uma despedida curta |
| `reuniao_agendada` | Só vale se `agendar_reuniao_advogado` marcou a reunião no turno: confirma dia, horário de Brasília e advogado, **pausa a IA** (`reuniao_agendada`) e manda histórico + resumo ao CRM |
| `encaminhar_crm` | Envia a resposta, manda histórico completo + `resumo_qualificacao` ao CRM e **pausa a IA** no lead para o advogado assumir |

- Opt-out por palavra-chave ou botão não chama a OpenAI: grava o opt-out e envia uma despedida fixa.
- Várias mensagens seguidas do lead geram uma única resposta, para a última delas.
- Se a OpenAI falhar, o lead não recebe resposta automática: a IA é pausada e a conversa vai para o CRM
  (`origem: "falha_agente_ia"`). O mesmo vale para mensagem que chega fora da janela de 24h.
- Texto enviado por um humano via `POST /responder { acao: "mensagem" }` também pausa a IA no lead.
- O prompt proíbe parecer jurídico, estimativas e pedido de dados sensíveis. O agente não se apresenta
  como robô, mas se perguntarem diretamente ele não nega: diz que é o atendimento digital do escritório.

### Agendamento pela IA (agenda do CRM)
Com a agenda do CRM resolvida, a Cláudia também recebe as ferramentas `consultar_horarios_disponiveis` e
`agendar_reuniao_advogado` (até 5 chamadas à OpenAI por turno). Quando o lead confirma ser o responsável
ou demonstra interesse, ela consulta horários livres reais e oferece 2 a 3 opções; se o
lead pedir outro dia/turno, consulta de novo (`a_partir_de`, `turno`); quando o lead escolhe, marca a
reunião e só então confirma. Se a agenda falhar ou não houver horário, volta ao `encaminhar_crm`.

- **Fuso: todo o agendamento usa só o horário de Brasília (`America/Sao_Paulo`)**: oferta (`exibicao`
  "… (horário de Brasília)", `inicio` com `-03:00`), interpretação das respostas ("amanhã", "às 10h",
  turno), confirmação e resposta pós-agendamento. A confirmação do modelo só é usada se trouxer o rótulo
  "horário de Brasília" e nenhum outro fuso; senão vai a confirmação padrão com o `exibicao` do CRM.
  O `data_hora_inicio` enviado ao CRM é o `inicio` devolvido por ele, com fuso explícito: o instante
  gravado é sempre o real, sem conversão dupla.
- Reuniões confirmadas antes da padronização (texto sem "horário de Brasília", em UTC-4) continuam no
  mesmo instante no CRM; se o lead perguntar como será o atendimento, o horário citado é convertido para
  Brasília (+1 h, com a data ajustada se virar o dia).
- A janela de disparo das campanhas (acima) é uma configuração independente do agendamento; as duas usam
  o horário de Brasília.

- Toda confirmação termina com um aviso fixo: no horário agendado o próprio advogado entra em contato
  pelo WhatsApp, possivelmente de outro número, e não é preciso acessar nenhum link. Se o texto do modelo
  fala de canal, número, "por aqui" ou link, ele é trocado pela confirmação padrão.
- O pedido de agendamento vai sempre com `link_reuniao: ""`, que anula um eventual `dados_extras.link_reuniao`
  (o CRM grava a reunião sem link de videoconferência).
- Com a IA pausada por `reuniao_agendada`, só a pergunta sobre como será o atendimento (link, vídeo,
  ligação, presencial...) recebe resposta automática: um texto fixo, sem OpenAI e sem a agenda (não
  reagenda). Nada é respondido se um operador ou o advogado já escreveu depois da confirmação.

```http
GET  <base>/api/outbound/horarios-disponiveis?area_caso=<dados_extras.tipo_caso>&telefone=<e164>&dias=5&por_dia=4
POST <base>/api/outbound/agendar-reuniao
x-outbound-webhook-token: <crm_webhook_token>

{ "lead_id": "...", "telefone": "...", "nome": "...", "empresa": "...", "data_hora_inicio": "2026-12-14T09:00:00-03:00",
  "resumo_conversa": "...", "dados_extras": { ...todos os dados_extras do lead... }, "area_caso": "...", "advogado_id": "..." }
```

`<base>` = origem de `crm_webhook_url` quando ele é servido pelo próprio CRM; se o webhook está numa Edge
Function do Supabase (`*.supabase.co`), usa `CRM_BASE_URL`. Sem `crm_webhook_token` ou sem base, a agenda
fica desligada e vale o fluxo de encaminhamento. `CRM_BASE_URL` é global: todas as organizações cujo
webhook está no Supabase usam essa base (com o próprio token).

### Handoff para o CRM
O POST para `crm_webhook_url` (o endpoint `receber-lead-outbound` do CRM) acontece **uma única vez por lead**:
- com o agente de IA ativo: quando a IA classifica `encaminhar_crm` (ou falha);
- sem o agente: na primeira resposta, se a campanha tem `handoff_automatico = true`.

```http
POST <crm_webhook_url>
x-outbound-webhook-token: <crm_webhook_token>
Content-Type: application/json

{ "lead_id": "...", "nome": "...", "telefone": "5565999991234", "empresa": "...", "segmento": "...",
  "campanha_nome": "...", "primeira_resposta": "...", "dados_extras": { ... },
  "origem": "agente_ia" | "falha_agente_ia" | "resposta_lead" | "reenvio_manual",
  "resumo_qualificacao": "..." | null,
  "historico": [ { "direcao": "entrada", "autor": "lead", "template_nome": null, "conteudo": "...", "created_at": "..." } ] }
```
Se o CRM não responder 2xx, `enviado_crm` volta a `false` e é possível reenviar com `reenviar_crm`.

### Opt-out
São tratados como pedido de saída: `sair`, `parar`, `stop`, `cancelar`, `remover` (em mensagens de até
4 palavras), frases como "não tenho interesse" em qualquer mensagem, botões de template com esses textos
(incluindo "Parar promoções" da Meta) e falhas de entrega `131050` (usuário bloqueou marketing). A falha
`131026` (número sem WhatsApp) vai para a blacklist como `numero_invalido`. A palavra solta em mensagem
longa **não** conta, para evitar falso positivo em casos como "quero cancelar meu contrato com o banco".
Com o agente de IA ativo, pedidos de saída em linguagem livre ("isso não me interessa") são classificados
pela IA (`agente_ia`). Uma falha de entrega `131050` em follow-up ou resposta da IA também vira opt-out.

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

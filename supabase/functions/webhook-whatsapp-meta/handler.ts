import {
  despedidaOptout,
  gerarTurnoAgente,
  MOTIVO_PAUSA_REUNIAO,
  perguntaSobreFormatoAtendimento,
  quandoDaReuniaoConfirmada,
  respostaFormatoAtendimento,
  textoConfirmacaoReuniao,
} from "../_shared/agente-ia.ts";
import { criarFerramentasAgenda, type RespostaAgendamentoCrm, resolverDestinoAgenda } from "../_shared/crm-agenda.ts";
import { comparacaoSegura, validarAssinaturaMeta } from "../_shared/crypto.ts";
import { enviarParaCrm, montarPayloadHandoff, type OrigemHandoff } from "../_shared/crm.ts";
import { erro, json } from "../_shared/http.ts";
import {
  enviarMensagemMeta,
  type EventoMensagem,
  extrairEventosWebhook,
  GRAPH_VERSION_PADRAO,
  montarPayloadTexto,
  motivoOptoutPorErroEntrega,
} from "../_shared/meta.ts";
import { detectarOptout } from "../_shared/optout.ts";
import { variantesWaIdBR } from "../_shared/telefone.ts";
import type { LeadComCampanha, MensagemInbox, Organizacao, Repositorio } from "../_shared/tipos.ts";

const JANELA_ATENDIMENTO_MS = 24 * 60 * 60 * 1000;

export interface DependenciasWebhook {
  repo: Repositorio;
  fetch: typeof fetch;
  verifyToken: string | undefined;
  appSecret: string | undefined;
  /** OPENAI_API_KEY. Sem ela o agente fica desligado e vale o handoff direto ao CRM. */
  openaiApiKey?: string;
  openaiModelo?: string;
  /**
   * CRM_BASE_URL: URL base do CRM com as rotas /api/outbound/horarios-disponiveis e
   * /api/outbound/agendar-reuniao, usada quando crm_webhook_url aponta para uma Edge Function
   * do Supabase. Sem agenda resolvida, a Cláudia volta a só encaminhar o lead ao advogado.
   */
  crmBaseUrl?: string;
  graphVersion?: string;
  agora?: () => Date;
  /**
   * Executa o atendimento por IA depois de responder 200 à Meta
   * (EdgeRuntime.waitUntil). Sem ela, o atendimento é aguardado na requisição.
   */
  emSegundoPlano?: (tarefa: Promise<unknown>) => void;
  log?: (msg: string, dados?: Record<string, unknown>) => void;
}

export async function processarWebhook(req: Request, deps: DependenciasWebhook): Promise<Response> {
  if (req.method === "GET") return verificarAssinaturaWebhook(req, deps);
  if (req.method !== "POST") return erro(405, "metodo_nao_permitido", "Use GET ou POST");

  if (!deps.appSecret) return erro(500, "app_secret_ausente", "META_APP_SECRET não configurado");

  const corpo = await req.text();
  const assinaturaOk = await validarAssinaturaMeta(corpo, req.headers.get("x-hub-signature-256"), deps.appSecret);
  if (!assinaturaOk) return erro(401, "assinatura_invalida", "X-Hub-Signature-256 inválida");

  let payload: unknown;
  try {
    payload = JSON.parse(corpo);
  } catch {
    return erro(400, "json_invalido", "Corpo não é JSON");
  }

  const log = deps.log ?? (() => {});
  const { status, mensagens } = extrairEventosWebhook(payload);

  // Cache por requisição: phone_number_id -> organização
  const orgs = new Map<string, Organizacao | null>();
  const organizacaoDo = async (phoneNumberId: string): Promise<Organizacao | null> => {
    if (!orgs.has(phoneNumberId)) {
      const org = await deps.repo.buscarOrganizacaoPorPhoneNumberId(phoneNumberId);
      orgs.set(phoneNumberId, org && org.ativo ? org : null);
    }
    return orgs.get(phoneNumberId) ?? null;
  };

  const resultado = {
    status_processados: 0,
    mensagens_processadas: 0,
    handoffs: 0,
    optouts: 0,
    atendimentos_ia: 0,
    ignorados: 0,
  };
  // Só começam depois que todas as mensagens desta entrega estiverem gravadas,
  // para que uma rajada de mensagens do mesmo lead gere uma única resposta.
  const tarefasIa: Array<() => Promise<void>> = [];

  for (const ev of status) {
    const org = await organizacaoDo(ev.phoneNumberId);
    if (!org) {
      resultado.ignorados++;
      continue;
    }
    const lead = await deps.repo.registrarStatus(org.id, ev);
    if (!lead) {
      resultado.ignorados++;
      continue;
    }
    resultado.status_processados++;
    if (ev.status === "failed") {
      const motivo = motivoOptoutPorErroEntrega(ev.erroCodigo);
      if (motivo) {
        await deps.repo.registrarOptout(org.id, lead.telefone_e164, motivo);
        resultado.optouts++;
      }
    }
  }

  for (const msg of mensagens) {
    const org = await organizacaoDo(msg.phoneNumberId);
    if (!org) {
      resultado.ignorados++;
      continue;
    }

    const lead = await deps.repo.localizarLeadParaResposta(org.id, variantesWaIdBR(msg.de), msg.contextoWamid);
    if (!lead) {
      // Mensagem de alguém que não foi contatado por uma campanha: não é nosso fluxo.
      log("mensagem sem lead correspondente", { organizacao_id: org.id, wamid: msg.wamid });
      resultado.ignorados++;
      continue;
    }

    const optout = detectarOptout({ tipo: msg.tipo, texto: msg.texto, botaoPayload: msg.botaoPayload });
    const conteudo = (msg.texto ?? `[${msg.tipo}]`).slice(0, 4096);
    const iaDisponivel = Boolean(deps.openaiApiKey && org.agente_ia_ativo && org.whatsapp_access_token);

    const registro = await deps.repo.registrarEntrada({
      organizacaoId: org.id,
      leadId: lead.id,
      conteudo,
      wamid: msg.wamid,
      timestamp: msg.timestamp,
      optout,
      atendimentoIa: iaDisponivel,
    });
    if (registro.duplicada) continue;

    resultado.mensagens_processadas++;
    if (optout) resultado.optouts++;

    if (registro.handoff) {
      const historico = await deps.repo.listarMensagens(org.id, lead.id);
      const envio = await enviarParaCrm(
        deps.fetch,
        org,
        montarPayloadHandoff({ lead, mensagens: historico, origem: "resposta_lead", primeiraRespostaPadrao: conteudo }),
      );
      if (envio.ok) {
        resultado.handoffs++;
      } else {
        // Libera para reenvio manual via POST /responder { acao: "reenviar_crm" }.
        await deps.repo.desfazerReservaHandoff(org.id, lead.id);
        log("falha no handoff ao CRM", { organizacao_id: org.id, lead_id: lead.id, motivo: envio.motivo });
      }
    }

    // IA pausada por reunião agendada: só a dúvida sobre como será o atendimento recebe resposta
    // automática (texto fixo, sem OpenAI e sem ferramentas de agenda: não há como reagendar aqui).
    if (
      !registro.atenderComIa && !optout && iaDisponivel && lead.ia_pausada &&
      lead.ia_pausada_motivo === MOTIVO_PAUSA_REUNIAO && lead.status !== "bloqueado_optout"
    ) {
      tarefasIa.push(() =>
        responderDuvidaPosAgendamento({ org, lead, msg, optout: false }, deps).catch((e) =>
          log("erro na resposta pós-agendamento", { organizacao_id: org.id, lead_id: lead.id, erro: (e as Error).message })
        )
      );
    }

    if (registro.atenderComIa) {
      resultado.atendimentos_ia++;
      tarefasIa.push(() =>
        atenderComIa({ org, lead, msg, optout: optout !== null }, deps).catch((e) =>
          log("erro no atendimento por IA", { organizacao_id: org.id, lead_id: lead.id, erro: (e as Error).message })
        )
      );
    }
  }

  if (tarefasIa.length) {
    const todas = Promise.all(tarefasIa.map((tarefa) => tarefa()));
    if (deps.emSegundoPlano) deps.emSegundoPlano(todas);
    else await todas;
  }

  return json({ ok: true, ...resultado });
}

// ----------------------------------------------------------------------------
// Atendimento pela IA
// ----------------------------------------------------------------------------

interface ContextoAtendimento {
  org: Organizacao;
  lead: LeadComCampanha;
  msg: EventoMensagem;
  /** Opt-out já detectado por palavra-chave/botão (e registrado no banco). */
  optout: boolean;
}

/** Existe mensagem do lead mais nova que esta? Então a mais nova é que será respondida. */
function chegouMensagemMaisNova(mensagens: MensagemInbox[], msg: EventoMensagem): boolean {
  return mensagens.some(
    (m) => m.direcao === "entrada" && m.wamid !== msg.wamid && new Date(m.created_at).getTime() > msg.timestamp.getTime(),
  );
}

async function atenderComIa(ctx: ContextoAtendimento, deps: DependenciasWebhook): Promise<void> {
  const { org, msg } = ctx;
  const { repo } = deps;
  const log = deps.log ?? (() => {});
  const agora = (deps.agora ?? (() => new Date()))();

  // Fora da janela de 24h a Meta só aceita template (ex.: reentrega muito atrasada).
  const foraDaJanela = agora.getTime() - msg.timestamp.getTime() > JANELA_ATENDIMENTO_MS;

  if (ctx.optout) {
    if (!foraDaJanela) await enviarTextoIa(ctx, deps, despedidaOptout(ctx.lead.nome));
    return;
  }

  if (foraDaJanela) {
    // A IA não pode mais responder com texto livre: um humano assume pelo CRM.
    log("mensagem fora da janela de 24h; encaminhando ao CRM", { organizacao_id: org.id, lead_id: ctx.lead.id });
    await encaminharAoCrm(ctx, deps, "resposta_lead", null);
    return;
  }

  const historico = await repo.listarMensagens(org.id, ctx.lead.id);
  if (chegouMensagemMaisNova(historico, msg)) return;

  const destinoAgenda = resolverDestinoAgenda(org, deps.crmBaseUrl);
  const agenda = destinoAgenda
    ? criarFerramentasAgenda({
      fetchFn: deps.fetch,
      destino: destinoAgenda,
      lead: ctx.lead,
      log: (m, d) => log(m, { organizacao_id: org.id, ...d }),
    })
    : undefined;

  const resultado = await gerarTurnoAgente(
    deps.fetch,
    { apiKey: deps.openaiApiKey!, modelo: deps.openaiModelo },
    {
      nomeAgente: org.agente_ia_nome || "Cláudia",
      escritorio: org.agente_ia_escritorio || org.nome,
      lead: ctx.lead,
      mensagens: historico,
      agora,
      agenda,
    },
  );
  // A reunião, se marcada, já está na agenda do advogado: o contato precisa ser avisado.
  const reuniao = agenda?.agendamento() ?? null;

  if (!resultado.ok && !reuniao) {
    // Sem IA, um humano assume: pausa o agente e entrega a conversa ao CRM.
    log("falha no agente de IA; encaminhando ao CRM", { organizacao_id: org.id, lead_id: ctx.lead.id, motivo: resultado.motivo });
    await encaminharAoCrm(ctx, deps, "falha_agente_ia", null);
    return;
  }

  // Estado pode ter mudado enquanto a OpenAI respondia (nova mensagem, operador assumiu, opt-out).
  const [atual, historicoAtual] = await Promise.all([
    repo.buscarLead(org.id, ctx.lead.id),
    repo.listarMensagens(org.id, ctx.lead.id),
  ]);
  if (!atual || atual.status === "bloqueado_optout") return;

  if (reuniao) {
    const turno = resultado.ok ? resultado.turno : null;
    await confirmarReuniao({ ...ctx, lead: atual }, deps, reuniao, turno?.resposta ?? null, turno?.resumo_qualificacao ?? null);
    return;
  }

  if (atual.ia_pausada) return;
  if (chegouMensagemMaisNova(historicoAtual, msg)) return;
  if (!resultado.ok) return; // inalcançável: sem reunião, a falha já foi tratada acima

  const { turno } = resultado;
  switch (turno.classificacao) {
    case "opt_out":
      await repo.registrarOptout(org.id, atual.telefone_e164, "agente_ia");
      await enviarTextoIa(ctx, deps, turno.resposta);
      log("opt-out classificado pela IA", { organizacao_id: org.id, lead_id: atual.id });
      break;
    case "encaminhar_crm":
      await enviarTextoIa(ctx, deps, turno.resposta);
      await encaminharAoCrm({ ...ctx, lead: atual }, deps, "agente_ia", turno.resumo_qualificacao);
      break;
    case "reuniao_agendada":
      // O modelo diz que agendou, mas nenhuma reunião foi marcada: não confirma nada ao contato.
      log("IA classificou reuniao_agendada sem agendamento; encaminhando ao CRM", { organizacao_id: org.id, lead_id: atual.id });
      await encaminharAoCrm({ ...ctx, lead: atual }, deps, "falha_agente_ia", turno.resumo_qualificacao);
      break;
    case "continuar":
      await enviarTextoIa(ctx, deps, turno.resposta);
      break;
  }
}

/**
 * Reunião marcada no CRM: confirma ao contato com dia, horário de Brasília e advogado retornados pela
 * API, pausa a IA (motivo reuniao_agendada) e envia histórico + resumo ao CRM.
 */
async function confirmarReuniao(
  ctx: ContextoAtendimento,
  deps: DependenciasWebhook,
  reuniao: RespostaAgendamentoCrm,
  respostaModelo: string | null,
  resumo: string | null,
): Promise<void> {
  // Sempre inclui o aviso: o advogado chama pelo WhatsApp no horário agendado, sem link.
  await enviarTextoIa(ctx, deps, textoConfirmacaoReuniao(ctx.lead.nome, reuniao, respostaModelo));
  await encaminharAoCrm(ctx, deps, "agente_ia", resumo, MOTIVO_PAUSA_REUNIAO);
  deps.log?.("reunião agendada pela IA", {
    organizacao_id: ctx.org.id,
    lead_id: ctx.lead.id,
    agenda_id: reuniao.agenda_id,
    duplicado: reuniao.duplicado,
  });
}

/**
 * Lead com reunião agendada (IA pausada) pergunta como será o atendimento: responde que o próprio
 * advogado chama pelo WhatsApp no horário agendado, sem link. Não chama a OpenAI nem a agenda do CRM
 * (nenhum novo agendamento), não despausa a IA e não refaz o handoff. Fica em silêncio se o advogado
 * ou a equipe já assumiu a conversa.
 */
async function responderDuvidaPosAgendamento(ctx: ContextoAtendimento, deps: DependenciasWebhook): Promise<void> {
  const { org, lead, msg } = ctx;
  const agora = (deps.agora ?? (() => new Date()))();
  if (agora.getTime() - msg.timestamp.getTime() > JANELA_ATENDIMENTO_MS) return;

  const historico = await deps.repo.listarMensagens(org.id, lead.id);
  if (chegouMensagemMaisNova(historico, msg)) return; // a mais nova decide (rajada = uma resposta)

  const ultimaSaida = historico.findLastIndex((m) => m.direcao === "saida");
  const saida = ultimaSaida >= 0 ? historico[ultimaSaida] : null;
  // Humano (operador/CRM) falou por último do lado do escritório: ele conduz, a automação não interfere.
  if (!saida || saida.autor === "operador" || saida.autor === "crm") return;

  const pendentes = historico.slice(ultimaSaida + 1).filter((m) => m.direcao === "entrada");
  if (!pendentes.some((m) => perguntaSobreFormatoAtendimento(m.conteudo))) return;

  const atual = await deps.repo.buscarLead(org.id, lead.id);
  if (!atual || atual.status === "bloqueado_optout" || !atual.ia_pausada || atual.ia_pausada_motivo !== MOTIVO_PAUSA_REUNIAO) return;

  const confirmacao = [...historico].reverse().find((m) => m.direcao === "saida" && m.autor === "ia" && quandoDaReuniaoConfirmada(m.conteudo));
  // Horário de Brasília; confirmação antiga (de antes da padronização) é convertida, sem mudar o instante.
  const texto = respostaFormatoAtendimento(lead.nome, quandoDaReuniaoConfirmada(confirmacao?.conteudo, confirmacao?.created_at));
  if (await enviarTextoIa(ctx, deps, texto)) {
    deps.log?.("dúvida pós-agendamento respondida", { organizacao_id: org.id, lead_id: lead.id });
  }
}

async function enviarTextoIa(ctx: ContextoAtendimento, deps: DependenciasWebhook, texto: string): Promise<boolean> {
  const { org, lead } = ctx;
  const envio = await enviarMensagemMeta(deps.fetch, {
    phoneNumberId: org.whatsapp_phone_number_id!,
    token: org.whatsapp_access_token!,
    versao: deps.graphVersion ?? GRAPH_VERSION_PADRAO,
    payload: montarPayloadTexto(lead.telefone_e164, texto),
  });
  if (!envio.ok) {
    deps.log?.("falha ao enviar resposta da IA", {
      organizacao_id: org.id,
      lead_id: lead.id,
      meta_codigo: envio.erro.codigo,
      motivo: envio.erro.mensagem,
    });
    return false;
  }
  await deps.repo.registrarSaida({
    organizacaoId: org.id,
    leadId: lead.id,
    campanhaId: lead.campanha_id,
    conteudo: texto,
    wamid: envio.wamid,
    autor: "ia",
  });
  return true;
}

/** Pausa a IA no lead (o advogado assume) e envia histórico + qualificação ao CRM. */
async function encaminharAoCrm(
  ctx: ContextoAtendimento,
  deps: DependenciasWebhook,
  origem: OrigemHandoff,
  resumo: string | null,
  motivoPausa?: string,
): Promise<void> {
  const { org, lead } = ctx;
  const motivo = motivoPausa ??
    (origem === "agente_ia" ? "encaminhado_crm" : origem === "falha_agente_ia" ? "falha_agente_ia" : "fora_da_janela");
  await deps.repo.pausarIa(org.id, lead.id, motivo, resumo);
  if (!(await deps.repo.reservarHandoff(org.id, lead.id))) return; // já estava no CRM

  const historico = await deps.repo.listarMensagens(org.id, lead.id);
  const envio = await enviarParaCrm(
    deps.fetch,
    org,
    montarPayloadHandoff({ lead, mensagens: historico, origem, resumoQualificacao: resumo }),
  );
  if (!envio.ok) {
    await deps.repo.desfazerReservaHandoff(org.id, lead.id);
    deps.log?.("falha no handoff ao CRM", { organizacao_id: org.id, lead_id: lead.id, motivo: envio.motivo });
  }
}

async function verificarAssinaturaWebhook(req: Request, deps: DependenciasWebhook): Promise<Response> {
  const url = new URL(req.url);
  const modo = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token") ?? "";
  const desafio = url.searchParams.get("hub.challenge") ?? "";
  if (!deps.verifyToken) return erro(500, "verify_token_ausente", "META_WEBHOOK_VERIFY_TOKEN não configurado");
  const ok = modo === "subscribe" && (await comparacaoSegura(token, deps.verifyToken));
  if (!ok) return new Response("Forbidden", { status: 403 });
  return new Response(desafio, { status: 200, headers: { "Content-Type": "text/plain" } });
}

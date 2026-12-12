// Agente conversacional (OpenAI Chat Completions + tool calling) que faz o
// atendimento inicial dos leads que respondem dentro da janela de 24h.
//
// Com a agenda do CRM disponível, o agente consulta horários livres reais
// (consultar_horarios_disponiveis), oferece opções ao lead e marca a reunião
// com o advogado (agendar_reuniao_advogado) antes de registrar o turno.

import { z } from "zod";
import { primeiroNome } from "./catalogo-templates.ts";
import type { LeadComCampanha, MensagemInbox } from "./tipos.ts";

export const MODELO_AGENTE_PADRAO = "gpt-4o-mini";
export const URL_OPENAI_CHAT = "https://api.openai.com/v1/chat/completions";
/** Todo o agendamento da Cláudia (oferta, interpretação, confirmação e respostas) usa o horário de Brasília. */
export const FUSO_AGENTE = "America/Sao_Paulo";
const NOME_FERRAMENTA = "registrar_turno";
export const FERRAMENTA_CONSULTAR_HORARIOS = "consultar_horarios_disponiveis";
export const FERRAMENTA_AGENDAR_REUNIAO = "agendar_reuniao_advogado";
const MAX_MENSAGENS_CONTEXTO = 30;
const MAX_CARACTERES_MENSAGEM = 1500;
const MAX_CARACTERES_RESPOSTA = 700;
/** Chamadas à OpenAI por turno (consultas/agendamento + registro final). */
const MAX_PASSOS_FERRAMENTAS = 5;

export type ClassificacaoTurno = "continuar" | "opt_out" | "encaminhar_crm" | "reuniao_agendada";

export interface TurnoAgente {
  resposta: string;
  classificacao: ClassificacaoTurno;
  responsavel_tributario: "sim" | "nao" | "indefinido";
  resumo_qualificacao: string | null;
}

const turnoSchema = z.object({
  resposta: z.string().trim().min(1),
  classificacao: z.enum(["continuar", "opt_out", "encaminhar_crm", "reuniao_agendada"]),
  responsavel_tributario: z.enum(["sim", "nao", "indefinido"]),
  resumo_qualificacao: z.string().trim().nullable(),
});

export type TurnoDoDia = "manha" | "tarde" | "noite";

export interface ArgsConsultaHorarios {
  /** AAAA-MM-DD (horário de Brasília): só horários a partir desta data. */
  a_partir_de: string | null;
  turno: TurnoDoDia | null;
}

export interface ArgsAgendamento {
  /** Valor exato do campo `inicio` de um horário retornado pela consulta. */
  data_hora_inicio: string;
  resumo_conversa: string;
}

/** Executores das ferramentas de agenda; o resultado volta para o modelo como JSON. */
export interface FerramentasAgenda {
  consultarHorarios(args: ArgsConsultaHorarios): Promise<Record<string, unknown>>;
  agendarReuniao(args: ArgsAgendamento): Promise<Record<string, unknown>>;
}

const consultaSchema = z.object({
  a_partir_de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().catch(null),
  turno: z.enum(["manha", "tarde", "noite"]).nullable().catch(null),
});
const agendamentoSchema = z.object({
  data_hora_inicio: z.string().trim().min(1).max(40),
  resumo_conversa: z.string().trim().max(4000).catch(""),
});

export interface ContextoAgente {
  nomeAgente: string;
  escritorio: string;
  lead: Pick<LeadComCampanha, "nome" | "empresa">;
  mensagens: MensagemInbox[];
  /** Momento atual, para o agente entender "amanhã", "sexta" etc. no horário de Brasília. */
  agora?: Date;
  /** Agenda do CRM; sem ela, o agente só encaminha o lead para o advogado chamar. */
  agenda?: FerramentasAgenda;
}

const fmtAgora = new Intl.DateTimeFormat("pt-BR", {
  timeZone: FUSO_AGENTE,
  weekday: "long",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function montarPromptSistema(ctx: Omit<ContextoAgente, "mensagens">): string {
  const contato = primeiroNome(ctx.lead.nome) || "o contato";
  const empresa = ctx.lead.empresa?.trim();
  const comAgenda = Boolean(ctx.agenda);
  const linhas = [
    `Você é ${ctx.nomeAgente}, atendente do escritório ${ctx.escritorio}. Você conversa pelo WhatsApp com pessoas de empresas que receberam uma mensagem do escritório sobre execução fiscal e questões tributárias.`,
    `Contato atual: ${contato}${empresa ? `, da empresa ${empresa}` : ""}.`,
    ...(ctx.agora ? [`Agora: ${fmtAgora.format(ctx.agora)} (horário de Brasília).`] : []),
    "",
    "Objetivo da conversa:",
    "1. Confirmar se a pessoa é quem cuida da parte tributária/fiscal da empresa (ou descobrir quem cuida).",
    "2. Tirar dúvidas básicas sobre o contato e sobre como o escritório atua, sem emitir parecer jurídico.",
    comAgenda
      ? "3. Agendar uma reunião com um dos advogados do escritório, em um horário livre real da agenda."
      : "3. Encaminhar para uma conversa com um dos advogados do escritório.",
    "",
    "Como escrever:",
    "- Mensagens curtas de WhatsApp: 1 a 3 frases, em português do Brasil, com tom natural, educado e direto.",
    "- Nada de listas, markdown ou frases prontas de atendimento automático. No máximo uma pergunta por mensagem.",
    "- Não se apresente como assistente virtual, robô ou IA. Se a pessoa perguntar diretamente se está falando com um robô, não minta: diga que é o atendimento digital do escritório e que um advogado da equipe assume a conversa em seguida.",
    "- Não emita parecer ou opinião jurídica, não estime valores, prazos ou chances de êxito e não peça documentos ou dados sensíveis (CPF, senhas, dados bancários). Para perguntas técnicas, diga que é justamente isso que o advogado avalia na conversa.",
    "- Não invente informações sobre o escritório, preços, nomes de advogados, processos ou débitos.",
    "- Se a mensagem for áudio, imagem ou outro anexo (aparece como [audio], [image] etc.), peça com gentileza que a pessoa escreva em texto.",
    '- Linhas entre colchetes como "[Template ...]" resumem mensagens que o escritório já enviou. Nunca escreva nesse formato.',
  ];

  if (comAgenda) {
    linhas.push(
      "",
      "Agendamento com o advogado:",
      `- Assim que a pessoa confirmar que é a responsável pela parte tributária/fiscal ou demonstrar interesse em conversar, chame ${FERRAMENTA_CONSULTAR_HORARIOS} e ofereça de 2 a 3 opções próximas, citando dia, data e hora como no campo exibicao (horário de Brasília). Não encerre a conversa nem diga que o advogado vai chamar depois.`,
      '- Todos os horários da agenda estão no horário de Brasília: ao oferecer e ao confirmar, diga sempre "horário de Brasília" e não converta para nenhum outro fuso. Interprete as respostas da pessoa ("às 10h", "amanhã à tarde") no horário de Brasília. Se ela citar outro fuso ou escolher um horário de uma mensagem anterior que não estava no horário de Brasília, confirme com ela o horário de Brasília antes de agendar.',
      "- Nunca invente, arredonde ou altere horários: ofereça somente horários retornados pela ferramenta.",
      `- Se a pessoa pedir outro dia, data ou turno, chame ${FERRAMENTA_CONSULTAR_HORARIOS} de novo com a_partir_de (AAAA-MM-DD) e/ou turno (manha, tarde, noite) e ofereça alternativas compatíveis.`,
      `- Quando a pessoa escolher e confirmar um dos horários, chame ${FERRAMENTA_AGENDAR_REUNIAO} com data_hora_inicio igual ao campo inicio desse horário. Se o resultado da consulta com esse horário não estiver nesta resposta (ele foi oferecido numa mensagem anterior), chame ${FERRAMENTA_CONSULTAR_HORARIOS} antes, com a_partir_de na data escolhida, para obter o inicio exato. Se a escolha estiver ambígua, pergunte antes de agendar.`,
      `- Só confirme a reunião depois que ${FERRAMENTA_AGENDAR_REUNIAO} retornar ok: true. Na resposta, informe o dia e o horário (campo exibicao) e o nome do advogado (campo advogado_nome) retornados por ela.`,
      "- Ao confirmar a reunião, não descreva como será o contato, não fale em WhatsApp, número ou link: o aviso de que o próprio advogado vai entrar em contato pelo WhatsApp no horário agendado (podendo ser de outro número) e de que não é preciso acessar nenhum link é acrescentado automaticamente à sua mensagem. Nunca envie link de reunião, videochamada ou endereço.",
      `- Se ${FERRAMENTA_AGENDAR_REUNIAO} disser que o horário ficou indisponível, consulte de novo e ofereça outras opções.`,
      "- Se a agenda não responder, não houver horário livre ou nenhum horário servir depois de oferecer alternativas, avise que um dos advogados do escritório vai chamar por aqui em breve para combinar o melhor horário.",
    );
  }

  linhas.push(
    "",
    `Sempre termine chamando a ferramenta ${NOME_FERRAMENTA}. Classificação do turno:`,
    '- "opt_out": a pessoa pede para parar, sair ou não receber mais mensagens, diz que não tem interesse ou que é engano/número errado. Responda com uma despedida curta e educada, sem insistir.',
  );
  if (comAgenda) {
    linhas.push(
      `- "reuniao_agendada": somente quando ${FERRAMENTA_AGENDAR_REUNIAO} retornou ok: true nesta resposta. Confirme a reunião com dia, horário (horário de Brasília) e nome do advogado.`,
      '- "encaminhar_crm": a agenda falhou ou não tem horário livre, nenhum horário oferecido serviu, ou a pessoa prefere que o advogado entre em contato sem marcar horário agora. Agradeça e avise que um dos advogados do escritório vai chamar por aqui em breve para combinar o melhor horário.',
      '- "continuar": qualquer outro caso, inclusive quando você estiver oferecendo horários ou aguardando a escolha. Responda e conduza a conversa para o objetivo.',
      'resumo_qualificacao: só quando a classificação for "encaminhar_crm" ou "reuniao_agendada" (caso contrário, null). Em 1 a 3 frases para o advogado: quem é a pessoa, se cuida do tributário, o interesse demonstrado e as dúvidas levantadas.',
    );
  } else {
    linhas.push(
      '- "encaminhar_crm": a pessoa confirma que é a responsável pela parte tributária, demonstra interesse ou pede para falar ou agendar com um advogado. Agradeça e avise que um dos advogados do escritório vai chamar por aqui em breve para combinar o melhor horário.',
      '- "continuar": qualquer outro caso. Responda e conduza a conversa para o objetivo.',
      'resumo_qualificacao: só quando a classificação for "encaminhar_crm" (caso contrário, null). Em 1 a 3 frases para o advogado: quem é a pessoa, se cuida do tributário, o interesse demonstrado e as dúvidas levantadas.',
    );
  }
  return linhas.join("\n");
}

type ChamadaFerramenta = { id: string; type: "function"; function: { name: string; arguments: string } };
type MensagemChat =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ChamadaFerramenta[] }
  | { role: "tool"; tool_call_id: string; content: string };

export function montarMensagensChat(ctx: ContextoAgente): MensagemChat[] {
  const historico = ctx.mensagens.slice(-MAX_MENSAGENS_CONTEXTO).map<MensagemChat>((m) => ({
    role: m.direcao === "entrada" ? "user" : "assistant",
    content: m.conteudo.slice(0, MAX_CARACTERES_MENSAGEM),
  }));
  return [{ role: "system", content: montarPromptSistema(ctx) }, ...historico];
}

const FERRAMENTA = {
  type: "function",
  function: {
    name: NOME_FERRAMENTA,
    description: "Registra a resposta que será enviada ao contato e a classificação deste turno da conversa.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["resposta", "classificacao", "responsavel_tributario", "resumo_qualificacao"],
      properties: {
        resposta: { type: "string", description: "Mensagem de WhatsApp a enviar ao contato (1 a 3 frases curtas)." },
        classificacao: { type: "string", enum: ["continuar", "opt_out", "encaminhar_crm", "reuniao_agendada"] },
        responsavel_tributario: {
          type: "string",
          enum: ["sim", "nao", "indefinido"],
          description: "Se o contato é o responsável pela parte tributária da empresa.",
        },
        resumo_qualificacao: {
          type: ["string", "null"],
          description: "Resumo para o advogado quando classificacao = encaminhar_crm ou reuniao_agendada; caso contrário null.",
        },
      },
    },
  },
} as const;

const FERRAMENTA_CONSULTAR = {
  type: "function",
  function: {
    name: FERRAMENTA_CONSULTAR_HORARIOS,
    description:
      "Consulta os próximos horários livres reais na agenda dos advogados do escritório (horário de Brasília). Use antes de oferecer horários e antes de agendar.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["a_partir_de", "turno"],
      properties: {
        a_partir_de: {
          type: ["string", "null"],
          description: "Data AAAA-MM-DD (horário de Brasília) a partir da qual buscar, quando a pessoa pedir um dia específico; senão null.",
        },
        turno: {
          type: ["string", "null"],
          enum: ["manha", "tarde", "noite", null],
          description: "Turno pedido pela pessoa, no horário de Brasília (manha: antes das 12h; tarde: 12h-18h; noite: depois das 18h); senão null.",
        },
      },
    },
  },
} as const;

const FERRAMENTA_AGENDAR = {
  type: "function",
  function: {
    name: FERRAMENTA_AGENDAR_REUNIAO,
    description:
      "Marca a reunião do contato com o advogado no horário escolhido e confirmado pela pessoa. Retorna dia/horário (exibicao) e o nome do advogado.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["data_hora_inicio", "resumo_conversa"],
      properties: {
        data_hora_inicio: {
          type: "string",
          description: "Valor exato do campo inicio do horário escolhido, sem alterar (ex.: 2026-12-14T09:00:00-03:00).",
        },
        resumo_conversa: {
          type: "string",
          description: "Resumo de 1 a 3 frases para o advogado: quem é a pessoa, se cuida do tributário, interesse e dúvidas.",
        },
      },
    },
  },
} as const;

export type ResultadoAgente = { ok: true; turno: TurnoAgente } | { ok: false; motivo: string };

type RespostaChat = {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: ChamadaFerramenta[] } }>;
};

async function chamarOpenAI(
  fetchFn: typeof fetch,
  opcoes: { apiKey: string; modelo?: string; timeoutMs?: number },
  corpo: Record<string, unknown>,
): Promise<{ ok: true; corpo: RespostaChat } | { ok: false; motivo: string }> {
  let resp: Response;
  try {
    resp = await fetchFn(URL_OPENAI_CHAT, {
      method: "POST",
      headers: { Authorization: `Bearer ${opcoes.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: opcoes.modelo ?? MODELO_AGENTE_PADRAO,
        temperature: 0.4,
        max_tokens: 500,
        parallel_tool_calls: false,
        ...corpo,
      }),
      signal: AbortSignal.timeout(opcoes.timeoutMs ?? 20_000),
    });
  } catch (e) {
    return { ok: false, motivo: `Falha de rede na OpenAI: ${(e as Error).message}` };
  }
  let json: unknown = null;
  try {
    json = await resp.json();
  } catch {
    json = null;
  }
  if (!resp.ok) {
    const mensagem = (json as { error?: { message?: string } } | null)?.error?.message ?? "";
    return { ok: false, motivo: `OpenAI respondeu HTTP ${resp.status} ${mensagem}`.trim().slice(0, 300) };
  }
  return { ok: true, corpo: (json ?? {}) as RespostaChat };
}

function lerTurno(argumentos: string): ResultadoAgente {
  let bruto: unknown;
  try {
    bruto = JSON.parse(argumentos);
  } catch {
    return { ok: false, motivo: "Argumentos da ferramenta não são JSON válido" };
  }
  const r = turnoSchema.safeParse(bruto);
  if (!r.success) return { ok: false, motivo: "Saída estruturada da OpenAI fora do formato esperado" };
  return {
    ok: true,
    turno: {
      ...r.data,
      resposta: r.data.resposta.slice(0, MAX_CARACTERES_RESPOSTA),
      resumo_qualificacao: r.data.resumo_qualificacao || null,
    },
  };
}

async function executarFerramenta(agenda: FerramentasAgenda, chamada: ChamadaFerramenta): Promise<Record<string, unknown>> {
  let bruto: unknown;
  try {
    bruto = JSON.parse(chamada.function.arguments || "{}");
  } catch {
    return { ok: false, erro: "Argumentos inválidos (JSON)." };
  }
  try {
    if (chamada.function.name === FERRAMENTA_CONSULTAR_HORARIOS) {
      return await agenda.consultarHorarios(consultaSchema.parse(bruto ?? {}));
    }
    if (chamada.function.name === FERRAMENTA_AGENDAR_REUNIAO) {
      const r = agendamentoSchema.safeParse(bruto);
      if (!r.success) return { ok: false, erro: "Informe data_hora_inicio com o campo inicio do horário escolhido." };
      return await agenda.agendarReuniao(r.data);
    }
  } catch (e) {
    return { ok: false, erro: `Falha ao executar a ferramenta: ${(e as Error).message}`.slice(0, 300) };
  }
  return { ok: false, erro: `Ferramenta desconhecida: ${chamada.function.name}` };
}

export async function gerarTurnoAgente(
  fetchFn: typeof fetch,
  opcoes: { apiKey: string; modelo?: string; timeoutMs?: number },
  ctx: ContextoAgente,
): Promise<ResultadoAgente> {
  const mensagens = montarMensagensChat(ctx);

  for (let passo = 0; passo < MAX_PASSOS_FERRAMENTAS; passo++) {
    // No último passo (ou sem agenda), força o registro do turno.
    const comAgenda = Boolean(ctx.agenda) && passo < MAX_PASSOS_FERRAMENTAS - 1;
    const r = await chamarOpenAI(fetchFn, opcoes, {
      messages: mensagens,
      tools: comAgenda ? [FERRAMENTA, FERRAMENTA_CONSULTAR, FERRAMENTA_AGENDAR] : [FERRAMENTA],
      tool_choice: comAgenda ? "required" : { type: "function", function: { name: NOME_FERRAMENTA } },
    });
    if (!r.ok) return r;

    const mensagem = r.corpo.choices?.[0]?.message;
    const chamadas = (mensagem?.tool_calls ?? []).filter((t) => t?.function?.name);
    const registro = chamadas.find((t) => t.function.name === NOME_FERRAMENTA);
    if (registro) {
      if (!registro.function.arguments) return { ok: false, motivo: "OpenAI não retornou a chamada de ferramenta" };
      return lerTurno(registro.function.arguments);
    }
    if (!ctx.agenda || chamadas.length === 0) return { ok: false, motivo: "OpenAI não retornou a chamada de ferramenta" };

    mensagens.push({ role: "assistant", content: mensagem?.content ?? null, tool_calls: chamadas });
    for (const chamada of chamadas) {
      const resultado = await executarFerramenta(ctx.agenda, chamada);
      mensagens.push({ role: "tool", tool_call_id: chamada.id, content: JSON.stringify(resultado) });
    }
  }
  return { ok: false, motivo: "Agente excedeu o número de chamadas de ferramenta no turno" };
}

/** Despedida usada quando o opt-out é detectado por palavra-chave/botão, sem chamar a OpenAI. */
export function despedidaOptout(nomeLead: string | null): string {
  const nome = primeiroNome(nomeLead);
  return `Tudo bem${nome ? `, ${nome}` : ""}! Não vamos mais te enviar mensagens. Obrigada pela atenção e um ótimo dia.`;
}

export interface ReuniaoConfirmada {
  exibicao: string | null;
  advogado_nome: string | null;
}

/**
 * Aviso obrigatório em toda confirmação de reunião: o atendimento é pelo WhatsApp, sem link. Não
 * pressupõe o número da Cláudia: o advogado pode chamar do próprio número.
 */
export const AVISO_ATENDIMENTO_WHATSAPP =
  "No horário agendado, o próprio advogado vai entrar em contato com você pelo WhatsApp, possivelmente de outro número. Não é preciso acessar nenhum link.";

/** Minúsculas e sem acentos, para comparar textos livres. */
function normalizar(texto: string): string {
  return texto.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/**
 * O texto fala de como será o contato (WhatsApp, número, "por aqui", link)? Esse assunto é só do aviso
 * fixo: o modelo poderia pressupor que o advogado usa o número da Cláudia.
 */
function falaDoContato(texto: string): boolean {
  const t = normalizar(texto);
  return /\b(whats ?app|zap|numero|por aqui|aqui (mesmo|pelo|no|nesta|neste|nessa|nesse)|nesta conversa|neste chat|links?)\b/.test(t);
}

/** Link, URL ou outro canal (vídeo, presencial) contradizem o atendimento pelo WhatsApp. */
function citaOutroCanal(texto: string): boolean {
  const t = normalizar(texto);
  if (/https?:\/\/|www\./.test(t)) return true;
  if (/\b(meet|zoom|teams|videochamada|video ?conferencia|chamada de video|presencial|endereco)\b/.test(t)) return true;
  // "link" só é aceito em frase que nega a necessidade dele.
  return /\blinks?\b/.test(t) && !/\b(nao|sem|nenhum)\b[^.!?]{0,60}\blinks?\b/.test(t);
}

/** Confirmação padrão da reunião, usada quando a resposta do modelo não traz os dados retornados pelo CRM. */
export function confirmacaoReuniao(nomeLead: string | null, reuniao: ReuniaoConfirmada): string {
  const nome = primeiroNome(nomeLead);
  const quando = reuniao.exibicao ?? "o horário combinado";
  const com = reuniao.advogado_nome ? `com ${reuniao.advogado_nome}` : "com um dos advogados do escritório";
  return `Perfeito${nome ? `, ${nome}` : ""}! Sua reunião ${com} está agendada para ${quando}. ${AVISO_ATENDIMENTO_WHATSAPP} Até lá!`;
}

/**
 * Texto final da confirmação: a resposta do modelo (se cita data, hora e advogado do CRM no horário de
 * Brasília e não fala de canal, número ou link) seguida do aviso fixo; senão, a confirmação padrão, que já
 * traz o aviso e o exibicao do CRM ("… (horário de Brasília)").
 */
export function textoConfirmacaoReuniao(
  nomeLead: string | null,
  reuniao: ReuniaoConfirmada,
  respostaModelo: string | null,
): string {
  if (!respostaModelo || falaDoContato(respostaModelo) || !respostaConfirmaReuniao(respostaModelo, reuniao)) {
    return confirmacaoReuniao(nomeLead, reuniao);
  }
  return `${respostaModelo.trim()} ${AVISO_ATENDIMENTO_WHATSAPP}`;
}

/** Rótulo obrigatório de toda confirmação: a reunião é sempre no horário de Brasília. */
const ROTULO_BRASILIA = /\bbrasilia\b/;
/** Outro fuso na confirmação contradiz o horário de Brasília do CRM. */
const OUTRO_FUSO = /\b(cuiaba|mato grosso|manaus|utc|gmt)\b/;

/**
 * A resposta do modelo cita a data, a hora e o advogado que o CRM confirmou, no horário de Brasília
 * (com o rótulo e sem outro fuso), sem link nem outro canal?
 */
export function respostaConfirmaReuniao(resposta: string, reuniao: ReuniaoConfirmada): boolean {
  if (citaOutroCanal(resposta)) return false;
  const semAcento = normalizar(resposta);
  if (!ROTULO_BRASILIA.test(semAcento) || OUTRO_FUSO.test(semAcento)) return false;
  const texto = resposta.toLowerCase();
  const exibicao = reuniao.exibicao ?? "";
  const data = /\b(\d{2})\/(\d{2})\b/.exec(exibicao);
  const hora = /\b(\d{2}):(\d{2})\b/.exec(exibicao);
  if (!data || !hora) return false;
  const dia = Number(data[1]);
  const okData = texto.includes(data[0]) || new RegExp(`\\b${dia}/${data[2]}\\b`).test(texto);
  const h = Number(hora[1]);
  const okHora = texto.includes(hora[0]) ||
    new RegExp(`\\b0?${h}(:${hora[2]}|h${hora[2] === "00" ? "" : hora[2]})`).test(texto);
  const advogado = (reuniao.advogado_nome ?? "")
    .toLowerCase()
    .split(/\s+/)
    .find((p) => p && !/^(dr|dra|doutor|doutora)\.?$/.test(p)) ?? "";
  const okAdvogado = !advogado || texto.includes(advogado);
  return okData && okHora && okAdvogado;
}

// ----------------------------------------------------------------------------
// Dúvida sobre o atendimento depois da reunião agendada (IA pausada)
// ----------------------------------------------------------------------------

/** Motivo de pausa gravado quando a Cláudia agenda a reunião. */
export const MOTIVO_PAUSA_REUNIAO = "reuniao_agendada";

const TEMA_ATENDIMENTO =
  /\b(links?|video|videochamada|chamada|ligacao|ligar|liga|meet|zoom|teams|presencial|online|remot[oa]|escritorio|endereco|whatsapp|zap)\b/;
const PERGUNTA_COMO =
  /\b(como|onde|de que (jeito|forma|maneira)|qual (o )?(jeito|forma|meio))\b[^.!?]{0,60}\b(vai ser|sera|seria|vai funcionar|funciona|acontece|vai acontecer|ocorre|vai ocorrer|e feit[oa]|vai ser feit[oa]|faco|entro|acesso|participo|falo|fica|vou falar|me conecto|conecto)\b/;
const INICIO_PERGUNTA = /^(vai|sera|e|eh|seria|vou|voces|vcs|o advogado|a advogada|ele|ela|preciso|tenho que|tem|precisa)\b/;

/**
 * A mensagem pergunta como será feito o atendimento/reunião (link, vídeo, ligação, presencial...)?
 * Detecção determinística: com a IA pausada, só essa dúvida recebe resposta automática.
 */
export function perguntaSobreFormatoAtendimento(mensagem: string): boolean {
  const t = normalizar(mensagem).replace(/\s+/g, " ").trim();
  if (!t || t.length > 300) return false;
  if (PERGUNTA_COMO.test(t)) return true;
  const pergunta = t.includes("?") || INICIO_PERGUNTA.test(t);
  return pergunta && TEMA_ATENDIMENTO.test(t);
}

const DATA_HORA_CONFIRMADA =
  /((?:segunda|terça|terca|quarta|quinta|sexta)(?:-feira)?|sábado|sabado|domingo)?,?\s*(\d{1,2})\/(\d{2})\s+às\s+(\d{1,2})(?::(\d{2})|h(\d{2})?)/i;

/**
 * Confirmações enviadas antes da padronização no horário de Brasília (sem o rótulo "horário de Brasília",
 * que toda confirmação atual traz) estão no fuso UTC-4, 1 h atrás de Brasília (UTC-3); nenhum dos dois
 * tem horário de verão. Só o texto é convertido: o instante da reunião no CRM é o mesmo.
 */
const HORAS_ATE_BRASILIA_CONFIRMACAO_ANTIGA = 1;
const DIAS_SEMANA = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];
const dois = (n: number) => String(n).padStart(2, "0");

/**
 * Dia e hora da reunião, no horário de Brasília, citados na confirmação enviada pela IA (null se não
 * encontrados). `enviadaEm` (data da mensagem) define o ano, para recalcular o dia da semana quando a
 * conversão de uma confirmação antiga muda o dia.
 */
export function quandoDaReuniaoConfirmada(
  confirmacao: string | null | undefined,
  enviadaEm?: Date | string | null,
): string | null {
  const m = confirmacao ? DATA_HORA_CONFIRMADA.exec(confirmacao) : null;
  if (!m) return null;
  const [diaSemana, dia, mes, hora, minuto] = [m[1] ?? null, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5] ?? m[6] ?? 0)];
  if (dia < 1 || dia > 31 || mes < 1 || mes > 12 || hora > 23 || minuto > 59) return null;
  const doisDigitos = `${dois(dia)}/${dois(mes)}`;
  if (ROTULO_BRASILIA.test(normalizar(confirmacao!))) {
    return `${diaSemana ? `${diaSemana}, ` : ""}${doisDigitos} às ${dois(hora)}:${dois(minuto)}`;
  }
  // Confirmação antiga: converte para o horário de Brasília (pode virar o dia).
  const ref = enviadaEm ? new Date(enviadaEm) : new Date();
  const refValida = Number.isNaN(ref.getTime()) ? new Date() : ref;
  let ano = refValida.getUTCFullYear();
  if (mes < refValida.getUTCMonth() + 1 - 6) ano += 1; // reunião em janeiro marcada em dezembro
  const d = new Date(Date.UTC(ano, mes - 1, dia, hora + HORAS_ATE_BRASILIA_CONFIRMACAO_ANTIGA, minuto));
  const data = `${dois(d.getUTCDate())}/${dois(d.getUTCMonth() + 1)}`;
  return `${diaSemana ? `${DIAS_SEMANA[d.getUTCDay()]}, ` : ""}${data} às ${dois(d.getUTCHours())}:${dois(d.getUTCMinutes())}`;
}

/** Resposta informativa para quem pergunta como será o atendimento depois de agendar. */
export function respostaFormatoAtendimento(nomeLead: string | null, quando: string | null): string {
  const nome = primeiroNome(nomeLead);
  const horario = quando ? `no horário agendado (${quando}, horário de Brasília)` : "no horário agendado";
  return `Oi${nome ? `, ${nome}` : ""}! O atendimento vai ser pelo WhatsApp: ${horario}, o próprio advogado vai entrar em contato com você, possivelmente de outro número. Não é preciso acessar nenhum link, é só ficar atento às mensagens.`;
}

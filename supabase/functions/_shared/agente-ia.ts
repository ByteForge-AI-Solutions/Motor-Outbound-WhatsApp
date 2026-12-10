// Agente conversacional (OpenAI Chat Completions + tool calling) que faz o
// atendimento inicial dos leads que respondem dentro da janela de 24h.

import { z } from "zod";
import { primeiroNome } from "./catalogo-templates.ts";
import type { LeadComCampanha, MensagemInbox } from "./tipos.ts";

export const MODELO_AGENTE_PADRAO = "gpt-4o-mini";
export const URL_OPENAI_CHAT = "https://api.openai.com/v1/chat/completions";
const NOME_FERRAMENTA = "registrar_turno";
const MAX_MENSAGENS_CONTEXTO = 30;
const MAX_CARACTERES_MENSAGEM = 1500;
const MAX_CARACTERES_RESPOSTA = 700;

export type ClassificacaoTurno = "continuar" | "opt_out" | "encaminhar_crm";

export interface TurnoAgente {
  resposta: string;
  classificacao: ClassificacaoTurno;
  responsavel_tributario: "sim" | "nao" | "indefinido";
  resumo_qualificacao: string | null;
}

const turnoSchema = z.object({
  resposta: z.string().trim().min(1),
  classificacao: z.enum(["continuar", "opt_out", "encaminhar_crm"]),
  responsavel_tributario: z.enum(["sim", "nao", "indefinido"]),
  resumo_qualificacao: z.string().trim().nullable(),
});

export interface ContextoAgente {
  nomeAgente: string;
  escritorio: string;
  lead: Pick<LeadComCampanha, "nome" | "empresa">;
  mensagens: MensagemInbox[];
}

export function montarPromptSistema(ctx: Omit<ContextoAgente, "mensagens">): string {
  const contato = primeiroNome(ctx.lead.nome) || "o contato";
  const empresa = ctx.lead.empresa?.trim();
  return [
    `Você é ${ctx.nomeAgente}, atendente do escritório ${ctx.escritorio}. Você conversa pelo WhatsApp com pessoas de empresas que receberam uma mensagem do escritório sobre execução fiscal e questões tributárias.`,
    `Contato atual: ${contato}${empresa ? `, da empresa ${empresa}` : ""}.`,
    "",
    "Objetivo da conversa:",
    "1. Confirmar se a pessoa é quem cuida da parte tributária/fiscal da empresa (ou descobrir quem cuida).",
    "2. Tirar dúvidas básicas sobre o contato e sobre como o escritório atua, sem emitir parecer jurídico.",
    "3. Encaminhar para uma conversa com um dos advogados do escritório.",
    "",
    "Como escrever:",
    "- Mensagens curtas de WhatsApp: 1 a 3 frases, em português do Brasil, com tom natural, educado e direto.",
    "- Nada de listas, markdown ou frases prontas de atendimento automático. No máximo uma pergunta por mensagem.",
    "- Não se apresente como assistente virtual, robô ou IA. Se a pessoa perguntar diretamente se está falando com um robô, não minta: diga que é o atendimento digital do escritório e que um advogado da equipe assume a conversa em seguida.",
    "- Não emita parecer ou opinião jurídica, não estime valores, prazos ou chances de êxito e não peça documentos ou dados sensíveis (CPF, senhas, dados bancários). Para perguntas técnicas, diga que é justamente isso que o advogado avalia na conversa.",
    "- Não invente informações sobre o escritório, preços, nomes de advogados, processos ou débitos.",
    "- Se a mensagem for áudio, imagem ou outro anexo (aparece como [audio], [image] etc.), peça com gentileza que a pessoa escreva em texto.",
    '- Linhas entre colchetes como "[Template ...]" resumem mensagens que o escritório já enviou. Nunca escreva nesse formato.',
    "",
    `Sempre chame a ferramenta ${NOME_FERRAMENTA}. Classificação do turno:`,
    '- "opt_out": a pessoa pede para parar, sair ou não receber mais mensagens, diz que não tem interesse ou que é engano/número errado. Responda com uma despedida curta e educada, sem insistir.',
    '- "encaminhar_crm": a pessoa confirma que é a responsável pela parte tributária, demonstra interesse ou pede para falar ou agendar com um advogado. Agradeça e avise que um dos advogados do escritório vai chamar por aqui em breve para combinar o melhor horário.',
    '- "continuar": qualquer outro caso. Responda e conduza a conversa para o objetivo.',
    'resumo_qualificacao: só quando a classificação for "encaminhar_crm" (caso contrário, null). Em 1 a 3 frases para o advogado: quem é a pessoa, se cuida do tributário, o interesse demonstrado e as dúvidas levantadas.',
  ].join("\n");
}

type MensagemChat = { role: "system" | "user" | "assistant"; content: string };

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
        classificacao: { type: "string", enum: ["continuar", "opt_out", "encaminhar_crm"] },
        responsavel_tributario: {
          type: "string",
          enum: ["sim", "nao", "indefinido"],
          description: "Se o contato é o responsável pela parte tributária da empresa.",
        },
        resumo_qualificacao: {
          type: ["string", "null"],
          description: "Resumo para o advogado quando classificacao = encaminhar_crm; caso contrário null.",
        },
      },
    },
  },
} as const;

export type ResultadoAgente = { ok: true; turno: TurnoAgente } | { ok: false; motivo: string };

export async function gerarTurnoAgente(
  fetchFn: typeof fetch,
  opcoes: { apiKey: string; modelo?: string; timeoutMs?: number },
  ctx: ContextoAgente,
): Promise<ResultadoAgente> {
  let resp: Response;
  try {
    resp = await fetchFn(URL_OPENAI_CHAT, {
      method: "POST",
      headers: { Authorization: `Bearer ${opcoes.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: opcoes.modelo ?? MODELO_AGENTE_PADRAO,
        temperature: 0.4,
        max_tokens: 500,
        messages: montarMensagensChat(ctx),
        tools: [FERRAMENTA],
        tool_choice: { type: "function", function: { name: NOME_FERRAMENTA } },
        parallel_tool_calls: false,
      }),
      signal: AbortSignal.timeout(opcoes.timeoutMs ?? 20_000),
    });
  } catch (e) {
    return { ok: false, motivo: `Falha de rede na OpenAI: ${(e as Error).message}` };
  }

  let corpo: unknown = null;
  try {
    corpo = await resp.json();
  } catch {
    corpo = null;
  }
  if (!resp.ok) {
    const mensagem = (corpo as { error?: { message?: string } } | null)?.error?.message ?? "";
    return { ok: false, motivo: `OpenAI respondeu HTTP ${resp.status} ${mensagem}`.trim().slice(0, 300) };
  }

  const chamada = (corpo as {
    choices?: Array<{ message?: { tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> } }>;
  } | null)?.choices?.[0]?.message?.tool_calls?.find((t) => t.function?.name === NOME_FERRAMENTA);
  if (!chamada?.function?.arguments) return { ok: false, motivo: "OpenAI não retornou a chamada de ferramenta" };

  let argumentos: unknown;
  try {
    argumentos = JSON.parse(chamada.function.arguments);
  } catch {
    return { ok: false, motivo: "Argumentos da ferramenta não são JSON válido" };
  }
  const r = turnoSchema.safeParse(argumentos);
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

/** Despedida usada quando o opt-out é detectado por palavra-chave/botão, sem chamar a OpenAI. */
export function despedidaOptout(nomeLead: string | null): string {
  const nome = primeiroNome(nomeLead);
  return `Tudo bem${nome ? `, ${nome}` : ""}! Não vamos mais te enviar mensagens. Obrigada pela atenção e um ótimo dia.`;
}

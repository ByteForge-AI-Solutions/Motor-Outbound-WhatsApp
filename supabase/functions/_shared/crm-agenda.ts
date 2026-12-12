// Agenda dos advogados no CRM do escritório, usada pelo agente de IA (Cláudia)
// para oferecer horários reais e marcar a reunião direto com o advogado.
//
//   GET  {base}/api/outbound/horarios-disponiveis?area_caso=&telefone=&dias=&por_dia=
//   POST {base}/api/outbound/agendar-reuniao
//
// Autenticação: cabeçalho x-outbound-webhook-token = organizacoes.crm_webhook_token
// (o mesmo do webhook receber-lead-outbound). Todos os horários vêm no horário de Brasília (America/Sao_Paulo).

import { FUSO_AGENTE, type ArgsAgendamento, type ArgsConsultaHorarios, type FerramentasAgenda, type TurnoDoDia } from "./agente-ia.ts";
import { dadosExtrasDoLead } from "./crm.ts";
import type { LeadComCampanha, Organizacao } from "./tipos.ts";

export const ROTA_HORARIOS = "/api/outbound/horarios-disponiveis";
export const ROTA_AGENDAR = "/api/outbound/agendar-reuniao";
const TIMEOUT_PADRAO_MS = 15_000;
/** Formato aceito pelo CRM para o telefone do lead (celular BR com 9º dígito). */
const TELEFONE_CRM = /^55[1-9][0-9]9[0-9]{8}$/;
const AREA_CASO = /^[a-z_]{2,64}$/;

export interface DestinoAgenda {
  /** URL base do CRM, sem barra final (ex.: https://sistema-advocacia-fernanda.vercel.app). */
  base: string;
  token: string;
}

function urlHttps(valor: string | null | undefined): URL | null {
  if (!valor?.trim()) return null;
  try {
    const url = new URL(valor.trim());
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * URL base do CRM para as rotas de agenda:
 * 1. a origem de `crm_webhook_url`, quando o webhook já é servido pelo próprio CRM (ex.: Vercel);
 * 2. senão, a variável de ambiente CRM_BASE_URL (caso do webhook hospedado numa Edge Function do
 *    Supabase do CRM, cuja origem não expõe /api/outbound/*).
 * Sem token da organização, a agenda fica desligada (o CRM recusa a chamada).
 */
export function resolverDestinoAgenda(
  org: Pick<Organizacao, "crm_webhook_url" | "crm_webhook_token">,
  crmBaseUrlEnv?: string | null,
): DestinoAgenda | null {
  const token = org.crm_webhook_token?.trim();
  if (!token) return null;
  const webhook = urlHttps(org.crm_webhook_url);
  if (webhook && !webhook.hostname.endsWith(".supabase.co")) return { base: webhook.origin, token };
  const env = urlHttps(crmBaseUrlEnv);
  if (env) return { base: `${env.origin}${env.pathname}`.replace(/\/+$/, ""), token };
  return null;
}

// ----------------------------------------------------------------------------
// Tipos das respostas do CRM
// ----------------------------------------------------------------------------

export interface HorarioCrm {
  /** ISO com o fuso de Brasília, ex.: 2026-12-14T09:00:00-03:00 (valor a enviar em data_hora_inicio). */
  inicio: string;
  fim: string;
  /** AAAA-MM-DD no horário de Brasília. */
  data: string;
  dia_semana: string;
  /** HH:MM no horário de Brasília. */
  hora: string;
  /** Ex.: "segunda-feira, 14/12 às 09:00 (horário de Brasília)". */
  exibicao: string;
}

export interface RespostaHorariosCrm {
  advogado_id: string | null;
  advogado_nome: string | null;
  area: string | null;
  tipo_caso: string | null;
  horarios: HorarioCrm[];
  instrucao: string | null;
}

export interface RespostaAgendamentoCrm {
  duplicado: boolean;
  advogado_id: string | null;
  advogado_nome: string | null;
  inicio: string | null;
  exibicao: string | null;
  link_reuniao: string | null;
  ficha_id: string | null;
  agenda_id: string | null;
}

export interface FalhaCrm {
  ok: false;
  /** HTTP do CRM (0 = falha de rede/timeout). */
  status: number;
  motivo: string;
  mensagem: string;
}

const texto = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

async function chamarCrm(
  fetchFn: typeof fetch,
  destino: DestinoAgenda,
  caminho: string,
  init: { method: "GET" | "POST"; body?: unknown },
  timeoutMs: number,
): Promise<{ ok: true; status: number; corpo: Record<string, unknown> } | FalhaCrm> {
  let resp: Response;
  try {
    resp = await fetchFn(`${destino.base}${caminho}`, {
      method: init.method,
      headers: {
        "x-outbound-webhook-token": destino.token,
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch (e) {
    return { ok: false, status: 0, motivo: "indisponivel_temporario", mensagem: `Falha ao chamar o CRM: ${(e as Error).message}` };
  }
  let corpo: Record<string, unknown> = {};
  try {
    const json = await resp.json();
    if (json && typeof json === "object" && !Array.isArray(json)) corpo = json as Record<string, unknown>;
  } catch {
    // corpo vazio ou não-JSON
  }
  if (!resp.ok || corpo.ok === false) {
    return {
      ok: false,
      status: resp.status,
      motivo: texto(corpo.motivo) ?? `http_${resp.status}`,
      mensagem: (texto(corpo.mensagem) ?? `CRM respondeu HTTP ${resp.status}`).slice(0, 300),
    };
  }
  return { ok: true, status: resp.status, corpo };
}

// ----------------------------------------------------------------------------
// GET /api/outbound/horarios-disponiveis
// ----------------------------------------------------------------------------

/** Área / tipo de caso do lead, gravado pelo CRM em dados_extras na importação. */
export function areaCasoDoLead(lead: Pick<LeadComCampanha, "dados_extras">): string | null {
  const extras = dadosExtrasDoLead(lead);
  for (const chave of ["tipo_caso", "area_juridica", "area_caso", "area"]) {
    const v = extras[chave];
    if (typeof v === "string" && AREA_CASO.test(v.trim().toLowerCase())) return v.trim().toLowerCase();
  }
  return null;
}

export function telefoneParaCrm(telefone: string): string | null {
  const digitos = telefone.replace(/\D/g, "");
  return TELEFONE_CRM.test(digitos) ? digitos : null;
}

export interface FiltroHorarios {
  area_caso?: string | null;
  telefone?: string | null;
  /** Dias com vaga a consultar (CRM: 1 a 10; padrão 5). */
  dias?: number;
  /** Horários por dia (CRM: 1 a 12; padrão 4). */
  por_dia?: number;
}

export function parametrosHorarios(filtro: FiltroHorarios): URLSearchParams {
  const q = new URLSearchParams();
  if (filtro.area_caso) q.set("area_caso", filtro.area_caso);
  if (filtro.telefone) q.set("telefone", filtro.telefone);
  if (filtro.dias) q.set("dias", String(filtro.dias));
  if (filtro.por_dia) q.set("por_dia", String(filtro.por_dia));
  return q;
}

function lerHorario(v: unknown): HorarioCrm | null {
  if (!v || typeof v !== "object") return null;
  const h = v as Record<string, unknown>;
  const inicio = texto(h.inicio);
  const exibicao = texto(h.exibicao);
  if (!inicio || !exibicao) return null;
  return {
    inicio,
    fim: texto(h.fim) ?? "",
    data: texto(h.data) ?? inicio.slice(0, 10),
    dia_semana: texto(h.dia_semana) ?? "",
    hora: texto(h.hora) ?? inicio.slice(11, 16),
    exibicao,
  };
}

export async function consultarHorariosCrm(
  fetchFn: typeof fetch,
  destino: DestinoAgenda,
  filtro: FiltroHorarios,
  timeoutMs = TIMEOUT_PADRAO_MS,
): Promise<{ ok: true; dados: RespostaHorariosCrm } | FalhaCrm> {
  const q = parametrosHorarios(filtro).toString();
  const r = await chamarCrm(fetchFn, destino, `${ROTA_HORARIOS}${q ? `?${q}` : ""}`, { method: "GET" }, timeoutMs);
  if (!r.ok) return r;
  const horarios = (Array.isArray(r.corpo.horarios) ? r.corpo.horarios : [])
    .map(lerHorario)
    .filter((h): h is HorarioCrm => h !== null);
  return {
    ok: true,
    dados: {
      advogado_id: texto(r.corpo.advogado_id),
      advogado_nome: texto(r.corpo.advogado_nome),
      area: texto(r.corpo.area),
      tipo_caso: texto(r.corpo.tipo_caso),
      horarios,
      instrucao: texto(r.corpo.instrucao),
    },
  };
}

// ----------------------------------------------------------------------------
// POST /api/outbound/agendar-reuniao
// ----------------------------------------------------------------------------

export interface PayloadAgendamentoCrm {
  lead_id: string;
  telefone: string;
  nome: string;
  empresa: string | null;
  /** ISO 8601 com fuso (o inicio devolvido pelo CRM); sem fuso, o CRM lê como horário de Brasília. */
  data_hora_inicio: string;
  resumo_conversa: string | null;
  /** dados_extras do lead, repassados integralmente (área e tipo de caso incluídos). */
  dados_extras: Record<string, unknown>;
  /**
   * Sempre "": o atendimento é pelo WhatsApp, sem videoconferência. O CRM só lê
   * dados_extras.link_reuniao quando este campo é null/ausente; "" o anula sem tirar nada de dados_extras.
   */
  link_reuniao: "";
  area_caso?: string;
  advogado_id?: string;
}

export function montarPayloadAgendamento(params: {
  lead: LeadComCampanha;
  dataHoraInicio: string;
  resumoConversa: string | null;
  advogadoId?: string | null;
}): PayloadAgendamentoCrm {
  const { lead } = params;
  const area = areaCasoDoLead(lead);
  return {
    lead_id: lead.id,
    telefone: lead.telefone_e164,
    nome: lead.nome,
    empresa: lead.empresa,
    data_hora_inicio: params.dataHoraInicio,
    resumo_conversa: params.resumoConversa?.trim() || null,
    dados_extras: dadosExtrasDoLead(lead),
    link_reuniao: "",
    ...(area ? { area_caso: area } : {}),
    ...(params.advogadoId ? { advogado_id: params.advogadoId } : {}),
  };
}

export async function agendarReuniaoCrm(
  fetchFn: typeof fetch,
  destino: DestinoAgenda,
  payload: PayloadAgendamentoCrm,
  timeoutMs = 20_000,
): Promise<{ ok: true; dados: RespostaAgendamentoCrm } | FalhaCrm> {
  const r = await chamarCrm(fetchFn, destino, ROTA_AGENDAR, { method: "POST", body: payload }, timeoutMs);
  if (!r.ok) return r;
  return {
    ok: true,
    dados: {
      duplicado: r.corpo.duplicado === true,
      advogado_id: texto(r.corpo.advogado_id),
      advogado_nome: texto(r.corpo.advogado_nome),
      inicio: texto(r.corpo.inicio),
      exibicao: texto(r.corpo.exibicao),
      link_reuniao: texto(r.corpo.link_reuniao),
      ficha_id: texto(r.corpo.ficha_id),
      agenda_id: texto(r.corpo.agenda_id),
    },
  };
}

// ----------------------------------------------------------------------------
// Ferramentas da Cláudia (consultar_horarios_disponiveis / agendar_reuniao_advogado)
// ----------------------------------------------------------------------------

const MAX_HORARIOS_AO_MODELO = 8;
const DATA_HORA_ISO = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:?\d{2})?$/;

function noTurno(hora: string, turno: TurnoDoDia | null): boolean {
  if (!turno) return true;
  if (turno === "manha") return hora < "12:00";
  if (turno === "tarde") return hora >= "12:00" && hora < "18:00";
  return hora >= "18:00";
}

export interface FerramentasAgendaLead extends FerramentasAgenda {
  /** Reunião marcada neste turno (null se nenhuma). */
  agendamento(): RespostaAgendamentoCrm | null;
}

/**
 * Executores das ferramentas de agenda para um lead. A área / tipo de caso e o telefone saem do lead
 * (nunca do modelo); o resultado volta ao modelo em JSON curto, com instruções do próximo passo.
 */
export function criarFerramentasAgenda(params: {
  fetchFn: typeof fetch;
  destino: DestinoAgenda;
  lead: LeadComCampanha;
  log?: (msg: string, dados?: Record<string, unknown>) => void;
}): FerramentasAgendaLead {
  const { fetchFn, destino, lead } = params;
  const log = params.log ?? (() => {});
  const area = areaCasoDoLead(lead);
  const telefone = telefoneParaCrm(lead.telefone_e164);
  /** inicio -> advogado_id dos horários consultados neste turno. */
  const advogadoDoHorario = new Map<string, string>();
  let agendamento: RespostaAgendamentoCrm | null = null;

  async function consultarHorarios(args: ArgsConsultaHorarios): Promise<Record<string, unknown>> {
    if (!area && !telefone) {
      return {
        ok: false,
        erro: "Lead sem área do caso e sem celular válido para consultar a agenda.",
        instrucao: "Não invente horários. Classifique como encaminhar_crm.",
      };
    }
    const comFiltro = Boolean(args.a_partir_de || args.turno);
    const r = await consultarHorariosCrm(fetchFn, destino, {
      area_caso: area,
      telefone,
      dias: comFiltro ? 10 : 5,
      por_dia: comFiltro ? 12 : 4,
    });
    if (!r.ok) {
      log("falha ao consultar horários no CRM", { lead_id: lead.id, status: r.status, motivo: r.motivo });
      return {
        ok: false,
        erro: r.mensagem,
        instrucao: "A agenda não respondeu. Não invente horários: classifique como encaminhar_crm.",
      };
    }
    const todos = r.dados.horarios;
    for (const h of todos) if (r.dados.advogado_id) advogadoDoHorario.set(h.inicio, r.dados.advogado_id);
    if (todos.length === 0) {
      return {
        ok: true,
        horarios: [],
        instrucao: "Sem horário livre nos próximos dias: classifique como encaminhar_crm.",
      };
    }
    const filtrados = todos.filter((h) => (!args.a_partir_de || h.data >= args.a_partir_de) && noTurno(h.hora, args.turno));
    const encontrou = filtrados.length > 0;
    return {
      ok: true,
      fuso: FUSO_AGENTE,
      advogado_nome: r.dados.advogado_nome,
      encontrou_no_periodo_pedido: encontrou,
      horarios: (encontrou ? filtrados : todos)
        .slice(0, MAX_HORARIOS_AO_MODELO)
        .map((h) => ({ inicio: h.inicio, exibicao: h.exibicao })),
      instrucao: encontrou
        ? "Ofereça de 2 a 3 destas opções (texto de exibicao). Para agendar, envie o campo inicio em data_hora_inicio."
        : "Não há horário livre no dia/turno pedido. Diga isso e ofereça de 2 a 3 destas opções mais próximas.",
    };
  }

  async function agendarReuniao(args: ArgsAgendamento): Promise<Record<string, unknown>> {
    if (agendamento) {
      return {
        ok: true,
        exibicao: agendamento.exibicao,
        advogado_nome: agendamento.advogado_nome,
        instrucao: "A reunião já foi agendada nesta conversa. Confirme ao contato e classifique como reuniao_agendada.",
      };
    }
    const inicio = args.data_hora_inicio.trim();
    if (!DATA_HORA_ISO.test(inicio)) {
      return {
        ok: false,
        erro: "data_hora_inicio fora do formato ISO 8601.",
        instrucao: "Chame consultar_horarios_disponiveis e use exatamente o campo inicio do horário escolhido.",
      };
    }
    const r = await agendarReuniaoCrm(
      fetchFn,
      destino,
      montarPayloadAgendamento({
        lead,
        dataHoraInicio: inicio,
        resumoConversa: args.resumo_conversa,
        advogadoId: advogadoDoHorario.get(inicio) ?? null,
      }),
    );
    if (!r.ok) {
      log("falha ao agendar reunião no CRM", { lead_id: lead.id, status: r.status, motivo: r.motivo });
      if (r.status === 409 || (r.status === 422 && r.motivo === "horario_invalido")) {
        return {
          ok: false,
          motivo: r.motivo,
          erro: r.mensagem,
          instrucao:
            "Esse horário não está mais disponível. Não confirme a reunião: chame consultar_horarios_disponiveis e ofereça outras opções.",
        };
      }
      return {
        ok: false,
        motivo: r.motivo,
        erro: r.mensagem,
        instrucao: "Não foi possível agendar. Não confirme a reunião: classifique como encaminhar_crm.",
      };
    }
    agendamento = r.dados;
    return {
      ok: true,
      exibicao: r.dados.exibicao,
      advogado_nome: r.dados.advogado_nome,
      instrucao:
        "Reunião agendada. Confirme ao contato o dia e horário (exibicao) e o nome do advogado (advogado_nome), sem falar em WhatsApp, número ou link (o aviso sobre o contato do advogado é acrescentado automaticamente), e classifique como reuniao_agendada.",
    };
  }

  return { consultarHorarios, agendarReuniao, agendamento: () => agendamento };
}

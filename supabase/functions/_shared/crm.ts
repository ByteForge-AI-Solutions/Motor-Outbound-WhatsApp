// Handoff do lead para o CRM do escritório (endpoint receber-lead-outbound,
// configurado em organizacoes.crm_webhook_url).

import type { AutorMensagem, LeadComCampanha, MensagemInbox } from "./tipos.ts";

export type OrigemHandoff = "resposta_lead" | "agente_ia" | "falha_agente_ia" | "reenvio_manual";

export interface MensagemHistoricoCrm {
  direcao: "entrada" | "saida";
  autor: AutorMensagem | null;
  template_nome: string | null;
  conteudo: string;
  created_at: string;
}

export interface PayloadHandoffCrm {
  lead_id: string;
  nome: string;
  telefone: string;
  empresa: string | null;
  segmento: string | null;
  campanha_nome: string;
  primeira_resposta: string;
  dados_extras: Record<string, unknown>;
  origem: OrigemHandoff;
  /** Resumo da qualificação feito pelo agente de IA (null fora desse fluxo). */
  resumo_qualificacao: string | null;
  /** Conversa completa, em ordem cronológica. */
  historico: MensagemHistoricoCrm[];
}

export interface DestinoCrm {
  crm_webhook_url: string | null;
  crm_webhook_token: string | null;
}

export type ResultadoHandoff = { ok: true } | { ok: false; motivo: string };

/**
 * dados_extras do lead como estão em leads_outbound (cópia rasa, todas as chaves), para o CRM
 * aplicar o selo de área / tipo de caso na ficha. Valor que não é objeto vira {}.
 */
export function dadosExtrasDoLead(lead: { dados_extras: unknown }): Record<string, unknown> {
  const extras = lead.dados_extras;
  return extras && typeof extras === "object" && !Array.isArray(extras) ? { ...(extras as Record<string, unknown>) } : {};
}

export function montarPayloadHandoff(params: {
  lead: LeadComCampanha;
  mensagens: MensagemInbox[];
  origem: OrigemHandoff;
  resumoQualificacao?: string | null;
  /** Usado quando a mensagem do lead ainda não aparece em `mensagens`. */
  primeiraRespostaPadrao?: string;
}): PayloadHandoffCrm {
  const { lead, mensagens } = params;
  const primeira = mensagens.find((m) => m.direcao === "entrada")?.conteudo ?? params.primeiraRespostaPadrao ?? "";
  return {
    lead_id: lead.id,
    nome: lead.nome,
    telefone: lead.telefone_e164,
    empresa: lead.empresa,
    segmento: lead.segmento,
    campanha_nome: lead.campanha_nome,
    primeira_resposta: primeira,
    dados_extras: dadosExtrasDoLead(lead),
    origem: params.origem,
    resumo_qualificacao: params.resumoQualificacao ?? null,
    historico: mensagens.map((m) => ({
      direcao: m.direcao,
      autor: m.autor,
      template_nome: m.template_nome,
      conteudo: m.conteudo,
      created_at: m.created_at,
    })),
  };
}

export async function enviarParaCrm(
  fetchFn: typeof fetch,
  destino: DestinoCrm,
  payload: PayloadHandoffCrm,
  timeoutMs = 10_000,
): Promise<ResultadoHandoff> {
  if (!destino.crm_webhook_url) return { ok: false, motivo: "crm_webhook_url não configurada" };
  try {
    const resp = await fetchFn(destino.crm_webhook_url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(destino.crm_webhook_token ? { "x-outbound-webhook-token": destino.crm_webhook_token } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    // Descarta o corpo para liberar a conexão.
    await resp.body?.cancel();
    return resp.ok ? { ok: true } : { ok: false, motivo: `CRM respondeu HTTP ${resp.status}` };
  } catch (e) {
    return { ok: false, motivo: `Falha ao chamar o CRM: ${(e as Error).message}` };
  }
}

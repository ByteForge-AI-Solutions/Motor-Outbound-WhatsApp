// Handoff do lead que respondeu para o CRM do escritório.

export interface PayloadHandoffCrm {
  nome: string;
  telefone: string;
  empresa: string | null;
  segmento: string | null;
  campanha_nome: string;
  primeira_resposta: string;
  dados_extras: Record<string, unknown>;
}

export interface DestinoCrm {
  crm_webhook_url: string | null;
  crm_webhook_token: string | null;
}

export type ResultadoHandoff = { ok: true } | { ok: false; motivo: string };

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

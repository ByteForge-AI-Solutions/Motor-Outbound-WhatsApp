import { ErroHttp } from "./http.ts";
import type { ControleProspeccao, Repositorio } from "./tipos.ts";

/**
 * Suspensão da prospecção ativa (migração 005). Falha fechada: sem a linha de controle_prospeccao,
 * com erro de leitura ou com valor diferente de `true`, tudo fica suspenso.
 *
 * Bloqueia: criar/alterar/ativar/retomar campanha e importar leads (operacoes_liberadas), primeiro
 * contato, follow-up e template avulso (envios_liberados). NÃO bloqueia o atendimento receptivo
 * (webhook da Meta, Cláudia, handoff ao CRM, /responder dentro da janela de 24 h), opt-out, leitura
 * (/resumo, /templates, /historico, /inbox) nem a agenda.
 */
export const SUSPENSO: Readonly<ControleProspeccao> = Object.freeze({ operacoes_liberadas: false, envios_liberados: false });

export const CODIGO_OPERACOES_SUSPENSAS = "operacoes_suspensas";
export const CODIGO_ENVIOS_SUSPENSOS = "envios_suspensos";
/** 423 Locked: o recurso existe, mas está travado até a liberação expressa. */
export const STATUS_SUSPENSO = 423;

export async function lerControleSeguro(
  repo: Repositorio,
  log?: (msg: string, dados?: Record<string, unknown>) => void,
): Promise<ControleProspeccao> {
  try {
    const c = await repo.lerControleProspeccao();
    return { operacoes_liberadas: c?.operacoes_liberadas === true, envios_liberados: c?.envios_liberados === true };
  } catch (e) {
    log?.("controle da prospecção ilegível; tratando como suspenso", { erro: (e as Error).message });
    return { ...SUSPENSO };
  }
}

/** O que cada rota da api-crm-bridge exige. Rotas fora do mapa (leitura, receptivo, opt-out) não são travadas. */
export const EXIGENCIA_ROTA: Readonly<Record<string, keyof ControleProspeccao>> = Object.freeze({
  "POST /campanhas": "operacoes_liberadas",
  "PATCH /campanhas": "operacoes_liberadas",
  "POST /importar-lote": "operacoes_liberadas",
  "POST /templates/enviar": "envios_liberados",
});

/** Lança 423 se a rota estiver travada. Chamada antes de autenticar, ler o corpo, gravar ou chamar a Meta. */
export async function exigirLiberacao(
  chaveRota: string,
  repo: Repositorio,
  log?: (msg: string, dados?: Record<string, unknown>) => void,
): Promise<void> {
  const exigencia = EXIGENCIA_ROTA[chaveRota];
  if (!exigencia) return;
  const controle = await lerControleSeguro(repo, log);
  if (controle[exigencia]) return;
  if (exigencia === "envios_liberados") {
    throw new ErroHttp(STATUS_SUSPENSO, CODIGO_ENVIOS_SUSPENSOS, "Prospecção suspensa: envios de template desativados até liberação expressa.");
  }
  throw new ErroHttp(
    STATUS_SUSPENSO,
    CODIGO_OPERACOES_SUSPENSAS,
    "Prospecção suspensa: campanhas e importação de leads desativadas até liberação expressa.",
  );
}

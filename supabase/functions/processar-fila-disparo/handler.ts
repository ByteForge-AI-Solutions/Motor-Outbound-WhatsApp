import { comparacaoSegura } from "../_shared/crypto.ts";
import { erro, json } from "../_shared/http.ts";
import {
  classificarErroMeta,
  enviarMensagemMeta,
  ErroMapeamento,
  montarPayloadTemplate,
  type ErroMeta,
} from "../_shared/meta.ts";
import type { LeadReservado, Repositorio } from "../_shared/tipos.ts";

export const TAMANHO_MINIMO_CRON_TOKEN = 32;
const MAX_TENTATIVAS = 3;

export interface DependenciasFila {
  repo: Repositorio;
  fetch: typeof fetch;
  cronToken: string | undefined;
  graphVersion: string;
  loteMaximo: number;
  log?: (msg: string, dados?: Record<string, unknown>) => void;
}

function descreverErro(e: ErroMeta): string {
  return `HTTP ${e.httpStatus}${e.codigo !== null ? ` / código ${e.codigo}` : ""}: ${e.mensagem}`;
}

export async function processarFila(req: Request, deps: DependenciasFila): Promise<Response> {
  if (req.method !== "POST") return erro(405, "metodo_nao_permitido", "Use POST");

  const configurado = deps.cronToken ?? "";
  if (configurado.length < TAMANHO_MINIMO_CRON_TOKEN) {
    return erro(500, "cron_token_mal_configurado", `CRON_TOKEN precisa ter ao menos ${TAMANHO_MINIMO_CRON_TOKEN} caracteres`);
  }
  const recebido = req.headers.get("x-cron-token") ?? "";
  // A comparação roda sempre (mesmo com header curto) para não vazar tempo.
  const valido = await comparacaoSegura(recebido, configurado);
  if (!valido || recebido.length < TAMANHO_MINIMO_CRON_TOKEN) {
    return erro(401, "nao_autorizado", "x-cron-token inválido");
  }

  const limiteParam = Number(new URL(req.url).searchParams.get("limite"));
  const limite = Number.isInteger(limiteParam) && limiteParam > 0
    ? Math.min(limiteParam, deps.loteMaximo)
    : deps.loteMaximo;

  const lote = await deps.repo.reservarLote(limite);
  const log = deps.log ?? (() => {});

  const resumo = {
    reservados: lote.length,
    enviados: 0,
    falhas: 0,
    devolvidos_fila: 0,
    campanhas_pausadas: [] as Array<{ campanha_id: string; motivo: string }>,
  };

  const campanhasPausadas = new Set<string>();
  // Rate limit é por número de WhatsApp: se um número estourou, não insiste
  // com outros leads desse número neste ciclo.
  const numerosLimitados = new Set<string>();
  // Leads que nem chegaram a ser tentados (pausa/rate limit): estorna a tentativa.
  const devolverSemTentativa: string[] = [];
  // Leads que tiveram erro transitório: voltam para a fila contando a tentativa.
  const devolverComTentativa: string[] = [];

  const pausar = async (lead: LeadReservado, motivo: string) => {
    if (campanhasPausadas.has(lead.campanha_id)) return;
    campanhasPausadas.add(lead.campanha_id);
    await deps.repo.pausarCampanhaPorSistema(lead.campanha_id, motivo);
    resumo.campanhas_pausadas.push({ campanha_id: lead.campanha_id, motivo });
    log("campanha pausada", { campanha_id: lead.campanha_id, motivo });
  };

  for (const lead of lote) {
    if (campanhasPausadas.has(lead.campanha_id) || numerosLimitados.has(lead.whatsapp_phone_number_id)) {
      devolverSemTentativa.push(lead.lead_id);
      continue;
    }

    let payload;
    try {
      payload = montarPayloadTemplate({
        telefone: lead.telefone_e164,
        templateNome: lead.template_nome,
        templateIdioma: lead.template_idioma,
        mapeamento: lead.variaveis_mapeamento,
        lead: {
          nome: lead.nome,
          telefone_e164: lead.telefone_e164,
          empresa: lead.empresa,
          segmento: lead.segmento,
          dados_extras: lead.dados_extras,
        },
      });
    } catch (e) {
      if (!(e instanceof ErroMapeamento)) throw e;
      await deps.repo.marcarFalha(lead.lead_id, "mapeamento_invalido", e.message);
      resumo.falhas++;
      continue;
    }

    const resultado = await enviarMensagemMeta(deps.fetch, {
      phoneNumberId: lead.whatsapp_phone_number_id,
      token: lead.whatsapp_access_token,
      versao: deps.graphVersion,
      payload,
    });

    if (resultado.ok) {
      await deps.repo.marcarEnviado(lead.lead_id, resultado.wamid);
      resumo.enviados++;
      continue;
    }

    const classe = classificarErroMeta(resultado.erro);
    const descricao = descreverErro(resultado.erro);
    switch (classe) {
      case "rate_limit":
        numerosLimitados.add(lead.whatsapp_phone_number_id);
        await pausar(lead, `Limite de envio da Meta atingido (${descricao})`);
        devolverSemTentativa.push(lead.lead_id);
        break;
      case "campanha":
        await pausar(lead, `Erro de configuração na Meta (${descricao})`);
        devolverSemTentativa.push(lead.lead_id);
        break;
      case "transitorio":
        if (lead.tentativas >= MAX_TENTATIVAS) {
          await deps.repo.marcarFalha(lead.lead_id, String(resultado.erro.codigo ?? resultado.erro.httpStatus), descricao);
          resumo.falhas++;
        } else {
          devolverComTentativa.push(lead.lead_id);
        }
        break;
      case "lead":
        await deps.repo.marcarFalha(lead.lead_id, String(resultado.erro.codigo ?? resultado.erro.httpStatus), descricao);
        resumo.falhas++;
        break;
    }
  }

  await deps.repo.liberarLeads(devolverSemTentativa, true);
  await deps.repo.liberarLeads(devolverComTentativa, false);
  resumo.devolvidos_fila = devolverSemTentativa.length + devolverComTentativa.length;
  return json(resumo);
}

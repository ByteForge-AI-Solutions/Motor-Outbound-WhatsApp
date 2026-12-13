import { descreverEnvioTemplate, resolverVariaveis, templateDaEtapa } from "../_shared/catalogo-templates.ts";
import { comparacaoSegura } from "../_shared/crypto.ts";
import { erro, json } from "../_shared/http.ts";
import { CODIGO_ENVIOS_SUSPENSOS, lerControleSeguro } from "../_shared/suspensao.ts";
import {
  classificarErroMeta,
  enviarMensagemMeta,
  ErroMapeamento,
  type ErroMeta,
  montarPayloadTemplate,
  montarPayloadTemplateComValores,
  type PayloadTemplate,
  valoresDoPayload,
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

/** O que fazer com um envio que a Meta recusou. */
type Desfecho = "devolver_sem_tentativa" | "retentar" | "falha";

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

  const log = deps.log ?? (() => {});

  // 005: prospecção suspensa = nenhum primeiro contato nem follow-up. Confere ANTES de qualquer reserva
  // (as funções SQL de reserva têm a mesma trava). Sem controle legível, fica suspenso.
  const controle = await lerControleSeguro(deps.repo, log);
  if (!controle.envios_liberados) {
    log("envios suspensos: nada reservado", { codigo: CODIGO_ENVIOS_SUSPENSOS });
    return json({
      suspenso: true,
      codigo: CODIGO_ENVIOS_SUSPENSOS,
      reservados: 0,
      enviados: 0,
      falhas: 0,
      devolvidos_fila: 0,
      campanhas_pausadas: [],
      followups: { reservados: 0, enviados: 0, falhas: 0, devolvidos_fila: 0 },
    });
  }

  const lote = await deps.repo.reservarLote(limite);

  const resumo = {
    reservados: lote.length,
    enviados: 0,
    falhas: 0,
    devolvidos_fila: 0,
    campanhas_pausadas: [] as Array<{ campanha_id: string; motivo: string }>,
    followups: { reservados: 0, enviados: 0, falhas: 0, devolvidos_fila: 0 },
  };

  const campanhasPausadas = new Set<string>();
  // Rate limit é por número de WhatsApp: se um número estourou, não insiste
  // com outros leads desse número neste ciclo (nem com follow-ups).
  const numerosLimitados = new Set<string>();

  const pausar = async (campanhaId: string, motivo: string) => {
    if (campanhasPausadas.has(campanhaId)) return;
    campanhasPausadas.add(campanhaId);
    await deps.repo.pausarCampanhaPorSistema(campanhaId, motivo);
    resumo.campanhas_pausadas.push({ campanha_id: campanhaId, motivo });
    log("campanha pausada", { campanha_id: campanhaId, motivo });
  };

  const bloqueado = (item: { campanha_id: string; whatsapp_phone_number_id: string }) =>
    campanhasPausadas.has(item.campanha_id) || numerosLimitados.has(item.whatsapp_phone_number_id);

  const tratarErro = async (
    item: { campanha_id: string; whatsapp_phone_number_id: string; tentativas: number },
    erroMeta: ErroMeta,
  ): Promise<Desfecho> => {
    const descricao = descreverErro(erroMeta);
    switch (classificarErroMeta(erroMeta)) {
      case "rate_limit":
        numerosLimitados.add(item.whatsapp_phone_number_id);
        await pausar(item.campanha_id, `Limite de envio da Meta atingido (${descricao})`);
        return "devolver_sem_tentativa";
      case "campanha":
        await pausar(item.campanha_id, `Erro de configuração na Meta (${descricao})`);
        return "devolver_sem_tentativa";
      case "transitorio":
        return item.tentativas >= MAX_TENTATIVAS ? "falha" : "retentar";
      case "lead":
        return "falha";
    }
  };

  // ------------------------------------------------------------ primeiro contato
  // Leads que nem chegaram a ser tentados (pausa/rate limit): estorna a tentativa.
  const devolverSemTentativa: string[] = [];
  // Leads que tiveram erro transitório: voltam para a fila contando a tentativa.
  const devolverComTentativa: string[] = [];

  for (const lead of lote) {
    if (bloqueado(lead)) {
      devolverSemTentativa.push(lead.lead_id);
      continue;
    }

    let payload: PayloadTemplate;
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
      await registrarPrimeiroContato(deps, lead, payload, resultado.wamid);
      continue;
    }

    switch (await tratarErro(lead, resultado.erro)) {
      case "devolver_sem_tentativa":
        devolverSemTentativa.push(lead.lead_id);
        break;
      case "retentar":
        devolverComTentativa.push(lead.lead_id);
        break;
      case "falha":
        await deps.repo.marcarFalha(
          lead.lead_id,
          String(resultado.erro.codigo ?? resultado.erro.httpStatus),
          descreverErro(resultado.erro),
        );
        resumo.falhas++;
        break;
    }
  }

  await deps.repo.liberarLeads(devolverSemTentativa, true);
  await deps.repo.liberarLeads(devolverComTentativa, false);
  resumo.devolvidos_fila = devolverSemTentativa.length + devolverComTentativa.length;

  // --------------------------------------------------------- cadência de follow-up
  // Usa a capacidade que sobrou neste ciclo.
  const restante = limite - lote.length;
  const followups = restante > 0 ? await deps.repo.reservarFollowups(restante) : [];
  resumo.followups.reservados = followups.length;
  const fupSemTentativa: string[] = [];
  const fupComTentativa: string[] = [];

  for (const f of followups) {
    if (bloqueado(f)) {
      fupSemTentativa.push(f.lead_id);
      continue;
    }

    const template = templateDaEtapa(f.etapa);
    let valores: string[];
    let payload: PayloadTemplate;
    try {
      if (!template) throw new ErroMapeamento(`Etapa ${f.etapa} da cadência sem template no catálogo`);
      valores = resolverVariaveis(template, {}, { nome: f.nome, empresa: f.empresa });
      payload = montarPayloadTemplateComValores({
        telefone: f.telefone_e164,
        templateNome: template.nome,
        templateIdioma: template.idioma,
        valores,
      });
    } catch (e) {
      await deps.repo.encerrarCadenciaPorFalha(f.lead_id, (e as Error).message);
      resumo.followups.falhas++;
      continue;
    }

    const resultado = await enviarMensagemMeta(deps.fetch, {
      phoneNumberId: f.whatsapp_phone_number_id,
      token: f.whatsapp_access_token,
      versao: deps.graphVersion,
      payload,
    });

    if (resultado.ok) {
      await deps.repo.registrarFollowupEnviado({
        leadId: f.lead_id,
        etapa: f.etapa,
        wamid: resultado.wamid,
        templateNome: template!.nome,
        conteudo: descreverEnvioTemplate(template!.nome, valores),
      });
      resumo.followups.enviados++;
      continue;
    }

    switch (await tratarErro(f, resultado.erro)) {
      case "devolver_sem_tentativa":
        fupSemTentativa.push(f.lead_id);
        break;
      case "retentar":
        fupComTentativa.push(f.lead_id);
        break;
      case "falha":
        await deps.repo.encerrarCadenciaPorFalha(f.lead_id, descreverErro(resultado.erro));
        resumo.followups.falhas++;
        break;
    }
  }

  await deps.repo.liberarFollowups(fupSemTentativa, true);
  await deps.repo.liberarFollowups(fupComTentativa, false);
  resumo.followups.devolvidos_fila = fupSemTentativa.length + fupComTentativa.length;

  return json(resumo);
}

/** Grava o template do primeiro contato no histórico. Falha aqui não desfaz o envio. */
async function registrarPrimeiroContato(
  deps: DependenciasFila,
  lead: LeadReservado,
  payload: PayloadTemplate,
  wamid: string,
): Promise<void> {
  try {
    await deps.repo.registrarSaida({
      organizacaoId: lead.organizacao_id,
      leadId: lead.lead_id,
      campanhaId: lead.campanha_id,
      conteudo: descreverEnvioTemplate(lead.template_nome, valoresDoPayload(payload)),
      wamid,
      autor: "campanha",
      templateNome: lead.template_nome,
    });
  } catch (e) {
    deps.log?.("falha ao gravar primeiro contato no histórico", { lead_id: lead.lead_id, erro: (e as Error).message });
  }
}

import {
  buscarTemplate,
  CATALOGO_TEMPLATES,
  descreverEnvioTemplate,
  ErroVariaveisTemplate,
  mapeamentoPadrao,
  resolverVariaveis,
  TEMPLATE_PRIMEIRO_CONTATO,
  templateDaEtapa,
} from "../_shared/catalogo-templates.ts";
import { extrairOrganizacaoDaChave, HASH_FICTICIO, validarApiKey } from "../_shared/crypto.ts";
import { enviarParaCrm, montarPayloadHandoff } from "../_shared/crm.ts";
import { erro, ErroHttp, json, lerJson } from "../_shared/http.ts";
import {
  enviarMensagemMeta,
  ErroMapeamento,
  montarPayloadTemplateComValores,
  montarPayloadTexto,
  type ResultadoEnvio,
} from "../_shared/meta.ts";
import { exigirLiberacao } from "../_shared/suspensao.ts";
import { higienizarTelefoneBR } from "../_shared/telefone.ts";
import type {
  AtualizacaoCampanha,
  Campanha,
  LeadComCampanha,
  NovoLead,
  Organizacao,
  Repositorio,
} from "../_shared/tipos.ts";
import {
  atualizarCampanhaSchema,
  enviarTemplateSchema,
  formatarErrosZod,
  importarLoteSchema,
  leadImportacaoSchema,
  novaCampanhaSchema,
  responderSchema,
} from "../_shared/validacao.ts";
import type { z } from "zod";

export interface DependenciasBridge {
  repo: Repositorio;
  fetch: typeof fetch;
  graphVersion: string;
  origensPermitidas: string[];
  agora?: () => Date;
  log?: (msg: string, dados?: Record<string, unknown>) => void;
}

const NOME_FUNCAO = "api-crm-bridge";
const JANELA_ATENDIMENTO_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function rota(req: Request): string {
  const partes = new URL(req.url).pathname.split("/").filter(Boolean);
  const i = partes.lastIndexOf(NOME_FUNCAO);
  return "/" + (i >= 0 ? partes.slice(i + 1) : partes).join("/");
}

function cabecalhosCors(req: Request, origens: string[]): Record<string, string> {
  const origem = req.headers.get("origin");
  if (!origem || !origens.includes(origem)) return {};
  return {
    "Access-Control-Allow-Origin": origem,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-org-api-key",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

function validar<T extends z.ZodType>(schema: T, dados: unknown): z.infer<T> {
  const r = schema.safeParse(dados);
  if (!r.success) throw new ErroHttp(422, "validacao", "Dados inválidos", { detalhes: formatarErrosZod(r.error) });
  return r.data;
}

async function autenticar(req: Request, repo: Repositorio): Promise<Organizacao> {
  const chave = req.headers.get("x-org-api-key")?.trim() ?? "";
  const orgId = extrairOrganizacaoDaChave(chave);
  const org = orgId ? await repo.buscarOrganizacaoPorId(orgId) : null;
  // Sempre executa a comparação (com hash fictício se a organização não existir)
  // para que o tempo de resposta não revele quais organizações existem.
  const valida = await validarApiKey(chave, org?.api_key_hash ?? HASH_FICTICIO);
  if (!org || !valida || !org.ativo) throw new ErroHttp(401, "nao_autorizado", "x-org-api-key inválida");
  return org;
}

export async function processarBridge(req: Request, deps: DependenciasBridge): Promise<Response> {
  const cors = cabecalhosCors(req, deps.origensPermitidas);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  let resp: Response;
  try {
    // 005: rota de prospecção suspensa responde 423 antes de autenticar, ler o corpo, gravar ou chamar a Meta.
    await exigirLiberacao(`${req.method} ${rota(req)}`, deps.repo, deps.log);
    const org = await autenticar(req, deps.repo);
    resp = await rotear(req, org, deps);
  } catch (e) {
    if (e instanceof ErroHttp) {
      resp = erro(e.status, e.codigo, e.message, e.extra);
    } else {
      deps.log?.("erro inesperado na api-crm-bridge", { erro: (e as Error).message });
      resp = erro(500, "erro_interno", "Erro interno");
    }
  }
  for (const [k, v] of Object.entries(cors)) resp.headers.set(k, v);
  return resp;
}

async function rotear(req: Request, org: Organizacao, deps: DependenciasBridge): Promise<Response> {
  const caminho = rota(req);
  const chave = `${req.method} ${caminho}`;
  switch (chave) {
    case "GET /resumo":
      return resumo(org, deps);
    case "POST /campanhas":
      return criarCampanha(req, org, deps);
    case "PATCH /campanhas":
      return atualizarCampanha(req, org, deps);
    case "POST /importar-lote":
      return importarLote(req, org, deps);
    case "GET /inbox":
      return inbox(req, org, deps);
    case "POST /responder":
      return responder(req, org, deps);
    case "GET /templates":
      return json({ templates: CATALOGO_TEMPLATES });
    case "POST /templates/enviar":
      return enviarTemplate(req, org, deps);
    case "GET /historico":
      return historico(req, org, deps);
    default:
      return erro(404, "rota_nao_encontrada", `${chave} não existe`);
  }
}

// --------------------------------------------------------------------- resumo
async function resumo(org: Organizacao, { repo }: DependenciasBridge): Promise<Response> {
  const [campanhas, optouts, naoLidas] = await Promise.all([
    repo.listarCampanhas(org.id),
    repo.contarOptouts(org.id),
    repo.contarNaoLidas(org.id),
  ]);
  const soma = (k: keyof Campanha) => campanhas.reduce((t, c) => t + (Number(c[k]) || 0), 0);
  const enviados = soma("enviados");
  const respondidos = soma("respondidos");
  return json({
    organizacao: {
      id: org.id,
      nome: org.nome,
      slug: org.slug,
      whatsapp_configurado: Boolean(org.whatsapp_phone_number_id && org.whatsapp_access_token),
      crm_configurado: Boolean(org.crm_webhook_url),
    },
    metricas: {
      campanhas_total: campanhas.length,
      campanhas_ativas: campanhas.filter((c) => c.status === "ativa").length,
      total_leads: soma("total_leads"),
      enviados,
      entregues: soma("entregues"),
      lidos: soma("lidos"),
      respondidos,
      falhas: soma("falhas"),
      optouts,
      mensagens_nao_lidas: naoLidas,
      taxa_resposta: enviados ? Number((respondidos / enviados).toFixed(4)) : 0,
    },
    campanhas,
  });
}

// ------------------------------------------------------------------ campanhas
async function criarCampanha(req: Request, org: Organizacao, { repo }: DependenciasBridge): Promise<Response> {
  const dados = validar(novaCampanhaSchema, await lerJson(req));
  // Templates do catálogo: preenche o mapeamento padrão ou confere a quantidade de variáveis.
  const doCatalogo = buscarTemplate(dados.template_nome);
  if (doCatalogo) {
    if (dados.variaveis_mapeamento.length === 0) {
      dados.variaveis_mapeamento = mapeamentoPadrao(doCatalogo) ?? [];
    }
    if (dados.variaveis_mapeamento.length !== doCatalogo.variaveis.length) {
      throw new ErroHttp(
        422,
        "validacao",
        `O template ${doCatalogo.nome} tem ${doCatalogo.variaveis.length} variável(is); informe variaveis_mapeamento com a mesma quantidade`,
      );
    }
  }
  const campanha = await repo.criarCampanha(org.id, dados);
  return json({ campanha }, 201);
}

async function atualizarCampanha(req: Request, org: Organizacao, { repo }: DependenciasBridge): Promise<Response> {
  const dados = validar(atualizarCampanhaSchema, await lerJson(req));
  const atual = await repo.buscarCampanha(org.id, dados.id);
  if (!atual) throw new ErroHttp(404, "campanha_nao_encontrada", "Campanha não encontrada");

  const patch: AtualizacaoCampanha = {};
  if (dados.limite_diario !== undefined) patch.limite_diario = dados.limite_diario;
  if (dados.lote_por_minuto !== undefined) patch.lote_por_minuto = dados.lote_por_minuto;
  if (dados.handoff_automatico !== undefined) patch.handoff_automatico = dados.handoff_automatico;

  if (atual.status === "concluida" && dados.acao !== undefined) {
    throw new ErroHttp(409, "campanha_concluida", "Campanha concluída não pode mudar de status");
  }
  switch (dados.acao) {
    case "iniciar":
      if (!org.whatsapp_phone_number_id || !org.whatsapp_access_token) {
        throw new ErroHttp(409, "whatsapp_nao_configurado", "Organização sem Phone Number ID/token da Meta");
      }
      patch.status = "ativa";
      patch.pausa_motivo = null;
      break;
    case "pausar":
      patch.status = "pausada";
      patch.pausa_motivo = "Pausada manualmente pelo CRM";
      break;
    case "concluir":
      patch.status = "concluida";
      patch.pausa_motivo = null;
      break;
  }

  const campanha = await repo.atualizarCampanha(org.id, dados.id, patch);
  if (!campanha) throw new ErroHttp(404, "campanha_nao_encontrada", "Campanha não encontrada");
  return json({ campanha });
}

// ------------------------------------------------------------- importar-lote
async function importarLote(req: Request, org: Organizacao, { repo }: DependenciasBridge): Promise<Response> {
  const corpo = validar(importarLoteSchema, await lerJson(req, 10 * 1024 * 1024));
  const campanha = await repo.buscarCampanha(org.id, corpo.campanha_id);
  if (!campanha) throw new ErroHttp(404, "campanha_nao_encontrada", "Campanha não encontrada");
  if (campanha.status === "concluida") {
    throw new ErroHttp(409, "campanha_concluida", "Não é possível importar leads em campanha concluída");
  }

  const invalidos: Array<{ indice: number; motivo: string }> = [];
  const porTelefone = new Map<string, NovoLead>();
  let duplicadosNoLote = 0;

  corpo.leads.forEach((bruto, indice) => {
    const r = leadImportacaoSchema.safeParse(bruto);
    if (!r.success) {
      invalidos.push({ indice, motivo: formatarErrosZod(r.error).map((e) => `${e.caminho}: ${e.mensagem}`).join("; ") });
      return;
    }
    const tel = higienizarTelefoneBR(r.data.telefone);
    if (!tel.ok) {
      invalidos.push({ indice, motivo: `telefone ${tel.motivo}` });
      return;
    }
    if (porTelefone.has(tel.telefone)) {
      duplicadosNoLote++;
      return;
    }
    porTelefone.set(tel.telefone, {
      nome: r.data.nome,
      telefone_e164: tel.telefone,
      empresa: r.data.empresa || null,
      segmento: r.data.segmento || null,
      dados_extras: r.data.dados_extras ?? {},
    });
  });

  const bloqueados = await repo.telefonesBloqueados(org.id, [...porTelefone.keys()]);
  const aImportar = [...porTelefone.values()].filter((l) => !bloqueados.has(l.telefone_e164));
  const importados = await repo.inserirLeads(org.id, campanha.id, aImportar);
  const jaExistentes = aImportar.length - importados;

  return json({
    campanha_id: campanha.id,
    recebidos: corpo.leads.length,
    importados,
    ignorados: duplicadosNoLote + jaExistentes + bloqueados.size + invalidos.length,
    detalhes_ignorados: {
      duplicados: duplicadosNoLote + jaExistentes,
      optout: bloqueados.size,
      invalidos: invalidos.length,
    },
    invalidos: invalidos.slice(0, 100),
  });
}

// ---------------------------------------------------------------------- inbox
async function inbox(req: Request, org: Organizacao, { repo }: DependenciasBridge): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const leadId = p.get("lead_id");
  if (leadId) {
    if (!UUID.test(leadId)) throw new ErroHttp(422, "validacao", "lead_id inválido");
    const lead = await repo.buscarLead(org.id, leadId);
    if (!lead) throw new ErroHttp(404, "lead_nao_encontrado", "Lead não encontrado");
    const mensagens = await repo.listarMensagens(org.id, leadId);
    return json({ lead, mensagens });
  }

  const campanhaId = p.get("campanha_id");
  if (campanhaId && !UUID.test(campanhaId)) throw new ErroHttp(422, "validacao", "campanha_id inválido");
  const limite = Math.min(Math.max(Number(p.get("limite")) || 50, 1), 100);
  const pagina = Math.max(Number(p.get("pagina")) || 1, 1);
  const itens = await repo.listarInbox(org.id, { campanhaId, limite, offset: (pagina - 1) * limite });
  return json({ pagina, limite, itens });
}

// ------------------------------------------------------------------ responder
async function responder(req: Request, org: Organizacao, deps: DependenciasBridge): Promise<Response> {
  const { repo } = deps;
  const corpo = validar(responderSchema, await lerJson(req));
  const lead = await repo.buscarLead(org.id, corpo.lead_id);
  if (!lead) throw new ErroHttp(404, "lead_nao_encontrado", "Lead não encontrado");

  switch (corpo.acao) {
    case "marcar_lida":
      await repo.marcarMensagensLidas(org.id, lead.id);
      return json({ ok: true });

    case "bloquear_optout":
      await repo.registrarOptout(org.id, lead.telefone_e164, "manual");
      return json({ ok: true, status: "bloqueado_optout" });

    case "reenviar_crm": {
      if (!org.crm_webhook_url) throw new ErroHttp(409, "crm_nao_configurado", "Organização sem crm_webhook_url");
      const mensagens = await repo.listarMensagens(org.id, lead.id);
      if (!mensagens.some((m) => m.direcao === "entrada")) {
        throw new ErroHttp(409, "lead_sem_resposta", "Lead ainda não respondeu");
      }
      const envio = await enviarParaCrm(
        deps.fetch,
        org,
        montarPayloadHandoff({
          lead,
          mensagens,
          origem: "reenvio_manual",
          resumoQualificacao: lead.ia_resumo_qualificacao,
        }),
      );
      if (!envio.ok) throw new ErroHttp(502, "falha_crm", envio.motivo);
      await repo.marcarEnviadoCrm(org.id, lead.id);
      return json({ ok: true, enviado_crm: true });
    }

    case "mensagem": {
      if (lead.status === "bloqueado_optout") {
        throw new ErroHttp(409, "lead_optout", "Lead pediu para não receber mensagens");
      }
      if (!org.whatsapp_phone_number_id || !org.whatsapp_access_token) {
        throw new ErroHttp(409, "whatsapp_nao_configurado", "Organização sem Phone Number ID/token da Meta");
      }
      const mensagens = await repo.listarMensagens(org.id, lead.id);
      const ultimaEntrada = mensagens.filter((m) => m.direcao === "entrada").at(-1);
      const agora = (deps.agora ?? (() => new Date()))();
      if (!ultimaEntrada || agora.getTime() - new Date(ultimaEntrada.created_at).getTime() > JANELA_ATENDIMENTO_MS) {
        throw new ErroHttp(
          409,
          "janela_24h_expirada",
          "Fora da janela de 24h desde a última mensagem do lead; só é possível enviar template",
        );
      }
      const envio = await enviarMensagemMeta(deps.fetch, {
        phoneNumberId: org.whatsapp_phone_number_id,
        token: org.whatsapp_access_token,
        versao: deps.graphVersion,
        payload: montarPayloadTexto(lead.telefone_e164, corpo.texto),
      });
      falharSeMetaRecusou(envio);
      await repo.registrarSaida({
        organizacaoId: org.id,
        leadId: lead.id,
        campanhaId: lead.campanha_id,
        conteudo: corpo.texto,
        wamid: envio.wamid,
        autor: "operador",
      });
      await repo.marcarMensagensLidas(org.id, lead.id);
      // Um humano assumiu a conversa: o agente de IA para de responder este lead.
      if (!lead.ia_pausada) await repo.pausarIa(org.id, lead.id, "operador");
      return json({ ok: true, wamid: envio.wamid });
    }
  }
}

function falharSeMetaRecusou(envio: ResultadoEnvio): asserts envio is { ok: true; wamid: string } {
  if (!envio.ok) {
    throw new ErroHttp(502, "falha_meta", envio.erro.mensagem, {
      meta_codigo: envio.erro.codigo,
      http_status: envio.erro.httpStatus,
    });
  }
}

/** Lead por ?lead_id= ou ?telefone= (o mais recente da organização com esse número). */
async function localizarLead(
  org: Organizacao,
  repo: Repositorio,
  ref: { lead_id?: string | null; telefone?: string | number | null },
): Promise<{ lead: LeadComCampanha | null; telefone: string }> {
  if (ref.lead_id) {
    if (!UUID.test(ref.lead_id)) throw new ErroHttp(422, "validacao", "lead_id inválido");
    const lead = await repo.buscarLead(org.id, ref.lead_id);
    if (!lead) throw new ErroHttp(404, "lead_nao_encontrado", "Lead não encontrado");
    return { lead, telefone: lead.telefone_e164 };
  }
  const tel = higienizarTelefoneBR(ref.telefone ?? null);
  if (!tel.ok) throw new ErroHttp(422, "validacao", `telefone ${tel.motivo}`);
  return { lead: await repo.buscarLeadPorTelefone(org.id, [tel.telefone]), telefone: tel.telefone };
}

// ------------------------------------------------------------ templates/enviar
async function enviarTemplate(req: Request, org: Organizacao, deps: DependenciasBridge): Promise<Response> {
  const { repo } = deps;
  const corpo = validar(enviarTemplateSchema, await lerJson(req));
  const template = buscarTemplate(corpo.template)!;

  const desconhecidas = Object.keys(corpo.variaveis).filter((k) => !template.variaveis.some((v) => v.nome === k));
  if (desconhecidas.length) {
    throw new ErroHttp(422, "variaveis_desconhecidas", `Variáveis não existem em ${template.nome}`, {
      desconhecidas,
      aceitas: template.variaveis.map((v) => v.nome),
    });
  }
  if (!org.whatsapp_phone_number_id || !org.whatsapp_access_token) {
    throw new ErroHttp(409, "whatsapp_nao_configurado", "Organização sem Phone Number ID/token da Meta");
  }

  const { lead, telefone } = await localizarLead(org, repo, corpo);
  const bloqueados = await repo.telefonesBloqueados(org.id, [telefone]);
  if (bloqueados.size > 0 || lead?.status === "bloqueado_optout") {
    throw new ErroHttp(409, "lead_optout", "Contato pediu para não receber mensagens");
  }

  let valores: string[];
  let payload;
  try {
    valores = resolverVariaveis(template, corpo.variaveis, lead);
    payload = montarPayloadTemplateComValores({
      telefone,
      templateNome: template.nome,
      templateIdioma: template.idioma,
      valores,
    });
  } catch (e) {
    if (e instanceof ErroVariaveisTemplate) {
      throw new ErroHttp(422, "variaveis_ausentes", e.message, { faltando: e.faltando });
    }
    if (e instanceof ErroMapeamento) throw new ErroHttp(422, "validacao", e.message);
    throw e;
  }

  const envio = await enviarMensagemMeta(deps.fetch, {
    phoneNumberId: org.whatsapp_phone_number_id,
    token: org.whatsapp_access_token,
    versao: deps.graphVersion,
    payload,
  });
  falharSeMetaRecusou(envio);

  // Sem lead (número que não veio de campanha) o envio acontece, mas não há histórico onde gravar.
  if (lead) {
    await repo.registrarSaida({
      organizacaoId: org.id,
      leadId: lead.id,
      campanhaId: lead.campanha_id,
      conteudo: descreverEnvioTemplate(template.nome, valores),
      wamid: envio.wamid,
      autor: "crm",
      templateNome: template.nome,
    });
  }

  return json({
    ok: true,
    wamid: envio.wamid,
    template: template.nome,
    categoria: template.categoria,
    telefone,
    lead_id: lead?.id ?? null,
    variaveis: Object.fromEntries(template.variaveis.map((v, i) => [v.nome, valores[i]])),
    historico_registrado: Boolean(lead),
  });
}

// ------------------------------------------------------------------- historico
async function historico(req: Request, org: Organizacao, { repo }: DependenciasBridge): Promise<Response> {
  const p = new URL(req.url).searchParams;
  if (!p.get("lead_id") && !p.get("telefone")) {
    throw new ErroHttp(422, "validacao", "Informe lead_id ou telefone");
  }
  const { lead } = await localizarLead(org, repo, { lead_id: p.get("lead_id"), telefone: p.get("telefone") });
  if (!lead) throw new ErroHttp(404, "lead_nao_encontrado", "Lead não encontrado");

  const mensagens = await repo.listarMensagens(org.id, lead.id);
  const emCadencia = lead.campanha_template_nome === TEMPLATE_PRIMEIRO_CONTATO &&
    !lead.cadencia_encerrada_motivo && !lead.respondido_em;
  const proxima = emCadencia ? templateDaEtapa(lead.cadencia_etapa + 1) : null;
  return json({
    lead,
    atendimento: {
      ia_pausada: lead.ia_pausada,
      ia_pausada_motivo: lead.ia_pausada_motivo,
      resumo_qualificacao: lead.ia_resumo_qualificacao,
      enviado_crm: lead.enviado_crm,
    },
    cadencia: {
      etapa: lead.cadencia_etapa,
      ultimo_envio_em: lead.cadencia_ultimo_envio_em,
      encerrada_motivo: lead.cadencia_encerrada_motivo,
      proximo_template: proxima?.nome ?? null,
    },
    mensagens,
  });
}

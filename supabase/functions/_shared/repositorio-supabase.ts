import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type {
  AtualizacaoCampanha,
  AutorMensagem,
  Campanha,
  ControleProspeccao,
  FollowupReservado,
  ItemInbox,
  LeadComCampanha,
  LeadReservado,
  MensagemInbox,
  NovaCampanha,
  NovoLead,
  Organizacao,
  Repositorio,
  ResultadoEntrada,
} from "./tipos.ts";
import type { MotivoOptout } from "./optout.ts";

const COLUNAS_CAMPANHA =
  "id, organizacao_id, nome, template_nome, template_idioma, variaveis_mapeamento, status, pausa_motivo, " +
  "limite_diario, lote_por_minuto, horario_inicio, horario_fim, dias_semana, handoff_automatico, " +
  "total_leads, enviados, entregues, lidos, respondidos, falhas, created_at";

const COLUNAS_LEAD =
  "id, organizacao_id, campanha_id, nome, telefone_e164, empresa, segmento, dados_extras, status, wamid, " +
  "enviado_crm, enviado_em, respondido_em, ia_pausada, ia_pausada_motivo, ia_resumo_qualificacao, " +
  "cadencia_etapa, cadencia_ultimo_envio_em, cadencia_encerrada_motivo, campanhas(nome, template_nome)";

const COLUNAS_ORG =
  "id, nome, slug, api_key_hash, whatsapp_phone_number_id, whatsapp_access_token, crm_webhook_url, crm_webhook_token, ativo, " +
  "agente_ia_ativo, agente_ia_nome, agente_ia_escritorio";

const COLUNAS_MENSAGEM = "id, direcao, autor, template_nome, conteudo, wamid, lida, created_at";

function falhar(contexto: string, error: { message: string } | null): void {
  if (error) throw new Error(`${contexto}: ${error.message}`);
}

type LinhaLead = Omit<LeadComCampanha, "campanha_nome" | "campanha_template_nome"> & {
  campanhas: { nome: string; template_nome: string } | null;
};

function paraLeadComCampanha(l: LinhaLead): LeadComCampanha {
  const { campanhas, ...resto } = l;
  return { ...resto, campanha_nome: campanhas?.nome ?? "", campanha_template_nome: campanhas?.template_nome ?? "" };
}

export function criarClienteServico(url: string, serviceRoleKey: string): SupabaseClient {
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

export class RepositorioSupabase implements Repositorio {
  constructor(private readonly db: SupabaseClient) {}

  // ------------------------------------------------------- trava (005)
  /** Só `true` explícito libera; linha ausente vale suspenso. Erro de leitura sobe (quem chama fecha). */
  async lerControleProspeccao(): Promise<ControleProspeccao> {
    const { data, error } = await this.db
      .from("controle_prospeccao")
      .select("operacoes_liberadas, envios_liberados")
      .eq("id", 1)
      .maybeSingle();
    falhar("lerControleProspeccao", error);
    const linha = data as Partial<ControleProspeccao> | null;
    return {
      operacoes_liberadas: linha?.operacoes_liberadas === true,
      envios_liberados: linha?.envios_liberados === true,
    };
  }

  // ----------------------------------------------------------------- fila
  async reservarLote(limite: number): Promise<LeadReservado[]> {
    const { data, error } = await this.db.rpc("claim_lote_disparo", { p_limite: limite });
    falhar("claim_lote_disparo", error);
    return (data ?? []) as LeadReservado[];
  }

  async marcarEnviado(leadId: string, wamid: string): Promise<void> {
    const { error } = await this.db
      .from("leads_outbound")
      .update({
        status: "enviado",
        wamid,
        enviado_em: new Date().toISOString(),
        reservado_em: null,
        erro_codigo: null,
        erro_detalhe: null,
      })
      .eq("id", leadId)
      .eq("status", "processando");
    falhar("marcarEnviado", error);
  }

  async marcarFalha(leadId: string, codigo: string, detalhe: string): Promise<void> {
    const { error } = await this.db
      .from("leads_outbound")
      .update({ status: "falhou", erro_codigo: codigo, erro_detalhe: detalhe.slice(0, 500), reservado_em: null })
      .eq("id", leadId)
      .eq("status", "processando");
    falhar("marcarFalha", error);
  }

  async liberarLeads(leadIds: string[], estornarTentativa: boolean): Promise<void> {
    if (!leadIds.length) return;
    const { error } = await this.db.rpc("liberar_leads", {
      p_lead_ids: leadIds,
      p_estornar_tentativa: estornarTentativa,
    });
    falhar("liberar_leads", error);
  }

  async pausarCampanhaPorSistema(campanhaId: string, motivo: string): Promise<void> {
    const { error } = await this.db
      .from("campanhas")
      .update({ status: "pausada", pausa_motivo: motivo.slice(0, 500) })
      .eq("id", campanhaId)
      .eq("status", "ativa");
    falhar("pausarCampanhaPorSistema", error);
  }

  // -------------------------------------------------------------- webhook
  async buscarOrganizacaoPorPhoneNumberId(phoneNumberId: string): Promise<Organizacao | null> {
    const { data, error } = await this.db
      .from("organizacoes")
      .select(COLUNAS_ORG)
      .eq("whatsapp_phone_number_id", phoneNumberId)
      .maybeSingle();
    falhar("buscarOrganizacaoPorPhoneNumberId", error);
    return (data as Organizacao | null) ?? null;
  }

  async registrarStatus(
    organizacaoId: string,
    e: { wamid: string; status: string; timestamp: Date; erroCodigo: string | null; erroDetalhe: string | null },
  ): Promise<{ lead_id: string; telefone_e164: string } | null> {
    const { data, error } = await this.db.rpc("registrar_status_whatsapp", {
      p_organizacao_id: organizacaoId,
      p_wamid: e.wamid,
      p_status: e.status,
      p_ts: e.timestamp.toISOString(),
      p_erro_codigo: e.erroCodigo,
      p_erro_detalhe: e.erroDetalhe?.slice(0, 500) ?? null,
    });
    falhar("registrar_status_whatsapp", error);
    const linhas = (data ?? []) as Array<{ lead_id: string; telefone_e164: string }>;
    return linhas[0] ?? null;
  }

  async localizarLeadParaResposta(
    organizacaoId: string,
    telefones: string[],
    contextoWamid: string | null,
  ): Promise<LeadComCampanha | null> {
    if (contextoWamid) {
      const { data, error } = await this.db
        .from("leads_outbound")
        .select(COLUNAS_LEAD)
        .eq("organizacao_id", organizacaoId)
        .eq("wamid", contextoWamid)
        .maybeSingle();
      falhar("localizarLeadParaResposta(wamid)", error);
      if (data) return paraLeadComCampanha(data as unknown as LinhaLead);
    }
    if (!telefones.length) return null;
    // Lead mais recentemente contatado com esse telefone dentro da organização.
    const { data, error } = await this.db
      .from("leads_outbound")
      .select(COLUNAS_LEAD)
      .eq("organizacao_id", organizacaoId)
      .in("telefone_e164", telefones)
      .not("enviado_em", "is", null)
      .order("enviado_em", { ascending: false })
      .limit(1);
    falhar("localizarLeadParaResposta(telefone)", error);
    const linha = (data ?? [])[0] as unknown as LinhaLead | undefined;
    return linha ? paraLeadComCampanha(linha) : null;
  }

  async registrarEntrada(d: {
    organizacaoId: string;
    leadId: string;
    conteudo: string;
    wamid: string;
    timestamp: Date;
    optout: MotivoOptout | null;
    atendimentoIa: boolean;
  }): Promise<ResultadoEntrada> {
    const { data, error } = await this.db.rpc("registrar_mensagem_entrada", {
      p_organizacao_id: d.organizacaoId,
      p_lead_id: d.leadId,
      p_conteudo: d.conteudo,
      p_wamid: d.wamid,
      p_ts: d.timestamp.toISOString(),
      p_optout_motivo: d.optout,
      p_atendimento_ia: d.atendimentoIa,
    });
    falhar("registrar_mensagem_entrada", error);
    const linha = ((data ?? []) as Array<{ duplicada: boolean; handoff: boolean; atender_com_ia: boolean }>)[0];
    if (!linha) return { duplicada: true, handoff: false, atenderComIa: false };
    return { duplicada: linha.duplicada, handoff: linha.handoff, atenderComIa: linha.atender_com_ia };
  }

  async reservarHandoff(organizacaoId: string, leadId: string): Promise<boolean> {
    const { data, error } = await this.db
      .from("leads_outbound")
      .update({ enviado_crm: true })
      .eq("organizacao_id", organizacaoId)
      .eq("id", leadId)
      .eq("enviado_crm", false)
      .neq("status", "bloqueado_optout")
      .select("id");
    falhar("reservarHandoff", error);
    return (data?.length ?? 0) > 0;
  }

  async pausarIa(organizacaoId: string, leadId: string, motivo: string, resumoQualificacao?: string | null) {
    const { error } = await this.db
      .from("leads_outbound")
      .update({
        ia_pausada: true,
        ia_pausada_em: new Date().toISOString(),
        ia_pausada_motivo: motivo,
        ...(resumoQualificacao ? { ia_resumo_qualificacao: resumoQualificacao.slice(0, 2000) } : {}),
      })
      .eq("organizacao_id", organizacaoId)
      .eq("id", leadId);
    falhar("pausarIa", error);
  }

  // ------------------------------------------------------------- cadência
  async reservarFollowups(limite: number): Promise<FollowupReservado[]> {
    const { data, error } = await this.db.rpc("claim_followups_cadencia", { p_limite: limite });
    falhar("claim_followups_cadencia", error);
    return (data ?? []) as FollowupReservado[];
  }

  async registrarFollowupEnviado(d: {
    leadId: string;
    etapa: number;
    wamid: string;
    templateNome: string;
    conteudo: string;
  }): Promise<boolean> {
    const { data, error } = await this.db.rpc("registrar_followup_enviado", {
      p_lead_id: d.leadId,
      p_etapa: d.etapa,
      p_wamid: d.wamid,
      p_template_nome: d.templateNome,
      p_conteudo: d.conteudo,
    });
    falhar("registrar_followup_enviado", error);
    return data === true;
  }

  async liberarFollowups(leadIds: string[], estornarTentativa: boolean): Promise<void> {
    if (!leadIds.length) return;
    const { error } = await this.db.rpc("liberar_followups", {
      p_lead_ids: leadIds,
      p_estornar_tentativa: estornarTentativa,
    });
    falhar("liberar_followups", error);
  }

  async encerrarCadenciaPorFalha(leadId: string, detalhe: string): Promise<void> {
    const { error } = await this.db
      .from("leads_outbound")
      .update({ cadencia_encerrada_motivo: "falha", cadencia_erro: detalhe.slice(0, 500), cadencia_reservado_em: null })
      .eq("id", leadId)
      .is("cadencia_encerrada_motivo", null);
    falhar("encerrarCadenciaPorFalha", error);
  }

  async desfazerReservaHandoff(organizacaoId: string, leadId: string): Promise<void> {
    const { error } = await this.db
      .from("leads_outbound")
      .update({ enviado_crm: false })
      .eq("organizacao_id", organizacaoId)
      .eq("id", leadId);
    falhar("desfazerReservaHandoff", error);
  }

  async registrarOptout(organizacaoId: string, telefone: string, motivo: MotivoOptout): Promise<void> {
    const { error } = await this.db.rpc("registrar_optout", {
      p_organizacao_id: organizacaoId,
      p_telefone: telefone,
      p_motivo: motivo,
    });
    falhar("registrar_optout", error);
  }

  // ------------------------------------------------------------ API do CRM
  async buscarOrganizacaoPorId(id: string): Promise<Organizacao | null> {
    const { data, error } = await this.db.from("organizacoes").select(COLUNAS_ORG).eq("id", id).maybeSingle();
    falhar("buscarOrganizacaoPorId", error);
    return (data as Organizacao | null) ?? null;
  }

  async listarCampanhas(organizacaoId: string): Promise<Campanha[]> {
    const { data, error } = await this.db
      .from("campanhas")
      .select(COLUNAS_CAMPANHA)
      .eq("organizacao_id", organizacaoId)
      .order("created_at", { ascending: false });
    falhar("listarCampanhas", error);
    return (data ?? []) as unknown as Campanha[];
  }

  async buscarCampanha(organizacaoId: string, campanhaId: string): Promise<Campanha | null> {
    const { data, error } = await this.db
      .from("campanhas")
      .select(COLUNAS_CAMPANHA)
      .eq("organizacao_id", organizacaoId)
      .eq("id", campanhaId)
      .maybeSingle();
    falhar("buscarCampanha", error);
    return (data as unknown as Campanha | null) ?? null;
  }

  async criarCampanha(organizacaoId: string, dados: NovaCampanha): Promise<Campanha> {
    const { data, error } = await this.db
      .from("campanhas")
      .insert({ ...dados, organizacao_id: organizacaoId })
      .select(COLUNAS_CAMPANHA)
      .single();
    falhar("criarCampanha", error);
    return data as unknown as Campanha;
  }

  async atualizarCampanha(
    organizacaoId: string,
    campanhaId: string,
    dados: AtualizacaoCampanha,
  ): Promise<Campanha | null> {
    const { data, error } = await this.db
      .from("campanhas")
      .update(dados)
      .eq("organizacao_id", organizacaoId)
      .eq("id", campanhaId)
      .select(COLUNAS_CAMPANHA)
      .maybeSingle();
    falhar("atualizarCampanha", error);
    return (data as unknown as Campanha | null) ?? null;
  }

  async contarOptouts(organizacaoId: string): Promise<number> {
    const { count, error } = await this.db
      .from("optouts_blacklist")
      .select("telefone_e164", { count: "exact", head: true })
      .eq("organizacao_id", organizacaoId);
    falhar("contarOptouts", error);
    return count ?? 0;
  }

  async contarNaoLidas(organizacaoId: string): Promise<number> {
    const { count, error } = await this.db
      .from("mensagens_inbox")
      .select("id", { count: "exact", head: true })
      .eq("organizacao_id", organizacaoId)
      .eq("direcao", "entrada")
      .eq("lida", false);
    falhar("contarNaoLidas", error);
    return count ?? 0;
  }

  async telefonesBloqueados(organizacaoId: string, telefones: string[]): Promise<Set<string>> {
    const bloqueados = new Set<string>();
    // Fatias de 200 para não estourar o tamanho da URL do PostgREST.
    for (let i = 0; i < telefones.length; i += 200) {
      const fatia = telefones.slice(i, i + 200);
      const { data, error } = await this.db
        .from("optouts_blacklist")
        .select("telefone_e164")
        .eq("organizacao_id", organizacaoId)
        .in("telefone_e164", fatia);
      falhar("telefonesBloqueados", error);
      for (const l of data ?? []) bloqueados.add((l as { telefone_e164: string }).telefone_e164);
    }
    return bloqueados;
  }

  async inserirLeads(organizacaoId: string, campanhaId: string, leads: NovoLead[]): Promise<number> {
    if (!leads.length) return 0;
    const { data, error } = await this.db
      .from("leads_outbound")
      .upsert(
        leads.map((l) => ({ ...l, organizacao_id: organizacaoId, campanha_id: campanhaId })),
        { onConflict: "campanha_id,telefone_e164", ignoreDuplicates: true },
      )
      .select("id");
    falhar("inserirLeads", error);
    return data?.length ?? 0;
  }

  async listarInbox(
    organizacaoId: string,
    f: { campanhaId: string | null; limite: number; offset: number },
  ): Promise<ItemInbox[]> {
    const { data, error } = await this.db.rpc("listar_inbox", {
      p_organizacao_id: organizacaoId,
      p_campanha_id: f.campanhaId,
      p_limite: f.limite,
      p_offset: f.offset,
    });
    falhar("listar_inbox", error);
    return (data ?? []) as ItemInbox[];
  }

  async buscarLead(organizacaoId: string, leadId: string): Promise<LeadComCampanha | null> {
    const { data, error } = await this.db
      .from("leads_outbound")
      .select(COLUNAS_LEAD)
      .eq("organizacao_id", organizacaoId)
      .eq("id", leadId)
      .maybeSingle();
    falhar("buscarLead", error);
    return data ? paraLeadComCampanha(data as unknown as LinhaLead) : null;
  }

  async buscarLeadPorTelefone(organizacaoId: string, telefones: string[]): Promise<LeadComCampanha | null> {
    if (!telefones.length) return null;
    const { data, error } = await this.db
      .from("leads_outbound")
      .select(COLUNAS_LEAD)
      .eq("organizacao_id", organizacaoId)
      .in("telefone_e164", telefones)
      .order("created_at", { ascending: false })
      .limit(1);
    falhar("buscarLeadPorTelefone", error);
    const linha = (data ?? [])[0] as unknown as LinhaLead | undefined;
    return linha ? paraLeadComCampanha(linha) : null;
  }

  async listarMensagens(organizacaoId: string, leadId: string): Promise<MensagemInbox[]> {
    const { data, error } = await this.db
      .from("mensagens_inbox")
      .select(COLUNAS_MENSAGEM)
      .eq("organizacao_id", organizacaoId)
      .eq("lead_id", leadId)
      .order("created_at", { ascending: true })
      .limit(500);
    falhar("listarMensagens", error);
    return (data ?? []) as MensagemInbox[];
  }

  async registrarSaida(d: {
    organizacaoId: string;
    leadId: string;
    campanhaId: string;
    conteudo: string;
    wamid: string;
    autor: AutorMensagem;
    templateNome?: string | null;
  }): Promise<void> {
    const { error } = await this.db.from("mensagens_inbox").insert({
      organizacao_id: d.organizacaoId,
      lead_id: d.leadId,
      campanha_id: d.campanhaId,
      direcao: "saida",
      autor: d.autor,
      template_nome: d.templateNome ?? null,
      conteudo: d.conteudo,
      wamid: d.wamid,
      lida: true,
    });
    falhar("registrarSaida", error);
  }

  async marcarMensagensLidas(organizacaoId: string, leadId: string): Promise<void> {
    const { error } = await this.db
      .from("mensagens_inbox")
      .update({ lida: true })
      .eq("organizacao_id", organizacaoId)
      .eq("lead_id", leadId)
      .eq("lida", false);
    falhar("marcarMensagensLidas", error);
  }

  async marcarEnviadoCrm(organizacaoId: string, leadId: string): Promise<void> {
    const { error } = await this.db
      .from("leads_outbound")
      .update({ enviado_crm: true })
      .eq("organizacao_id", organizacaoId)
      .eq("id", leadId);
    falhar("marcarEnviadoCrm", error);
  }
}

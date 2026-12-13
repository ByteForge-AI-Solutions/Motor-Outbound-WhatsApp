import { gerarApiKey } from "@shared/crypto.ts";
import type { MotivoOptout } from "@shared/optout.ts";
import type {
  AtualizacaoCampanha,
  AutorMensagem,
  Campanha,
  ControleProspeccao,
  FollowupReservado,
  ItemInbox,
  Lead,
  LeadComCampanha,
  LeadReservado,
  MensagemInbox,
  NovaCampanha,
  NovoLead,
  Organizacao,
  Repositorio,
} from "@shared/tipos.ts";

let seq = 0;
export function uuidTeste(): string {
  seq++;
  const hex = seq.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

interface MensagemArmazenada extends MensagemInbox {
  organizacao_id: string;
  lead_id: string;
  campanha_id: string;
}

/**
 * Implementação em memória do Repositorio. Assim como as queries reais, todo
 * acesso é filtrado pelo organizacaoId recebido: se um handler passar o id
 * errado, os testes de isolamento falham.
 */
export class RepositorioMemoria implements Repositorio {
  organizacoes: Organizacao[] = [];
  campanhas: Campanha[] = [];
  leads: Lead[] = [];
  optouts: Array<{ organizacao_id: string; telefone_e164: string; motivo: MotivoOptout }> = [];
  mensagens: MensagemArmazenada[] = [];
  lote: LeadReservado[] = [];
  followups: FollowupReservado[] = [];
  chamadas: Array<{ metodo: string; args: unknown[] }> = [];
  /**
   * Trava da prospecção (005). Liberada por padrão para que os testes antigos continuem descrevendo o
   * comportamento com envios liberados; os testes de suspensão travam explicitamente. Em produção a
   * linha nasce suspensa (migração 005) e a falta dela também vale suspenso.
   */
  controle: ControleProspeccao | null = { operacoes_liberadas: true, envios_liberados: true };
  /** Simula erro de leitura da trava (o código deve fechar). */
  falharControle = false;

  private registrar(metodo: string, ...args: unknown[]) {
    this.chamadas.push({ metodo, args });
  }

  // ------------------------------------------------------------ fixtures
  async criarOrganizacao(dados: Partial<Organizacao> = {}): Promise<{ org: Organizacao; apiKey: string }> {
    const id = dados.id ?? uuidTeste();
    const { chave, hash } = await gerarApiKey(id);
    const org: Organizacao = {
      id,
      nome: dados.nome ?? `Escritório ${id.slice(-4)}`,
      slug: dados.slug ?? `escritorio-${id.slice(-4)}`,
      api_key_hash: hash,
      whatsapp_phone_number_id: dados.whatsapp_phone_number_id ?? null,
      whatsapp_access_token: dados.whatsapp_access_token ?? null,
      crm_webhook_url: dados.crm_webhook_url ?? null,
      crm_webhook_token: dados.crm_webhook_token ?? null,
      ativo: dados.ativo ?? true,
      agente_ia_ativo: dados.agente_ia_ativo ?? false,
      agente_ia_nome: dados.agente_ia_nome ?? "Cláudia",
      agente_ia_escritorio: dados.agente_ia_escritorio ?? null,
    };
    this.organizacoes.push(org);
    return { org, apiKey: chave };
  }

  adicionarCampanha(organizacaoId: string, dados: Partial<Campanha> = {}): Campanha {
    const c: Campanha = {
      id: uuidTeste(),
      organizacao_id: organizacaoId,
      nome: "Campanha",
      template_nome: "prospeccao_v1",
      template_idioma: "pt_BR",
      variaveis_mapeamento: [],
      status: "rascunho",
      pausa_motivo: null,
      limite_diario: 250,
      lote_por_minuto: 15,
      horario_inicio: "08:30",
      horario_fim: "18:00",
      dias_semana: [1, 2, 3, 4, 5],
      handoff_automatico: true,
      total_leads: 0,
      enviados: 0,
      entregues: 0,
      lidos: 0,
      respondidos: 0,
      falhas: 0,
      created_at: new Date().toISOString(),
      ...dados,
    };
    this.campanhas.push(c);
    return c;
  }

  adicionarLead(campanha: Campanha, dados: Partial<Lead> = {}): Lead {
    const l: Lead = {
      id: uuidTeste(),
      organizacao_id: campanha.organizacao_id,
      campanha_id: campanha.id,
      nome: "Maria Souza",
      telefone_e164: "5565999990000",
      empresa: null,
      segmento: null,
      dados_extras: {},
      status: "enviado",
      wamid: null,
      enviado_crm: false,
      enviado_em: new Date().toISOString(),
      respondido_em: null,
      ia_pausada: false,
      ia_pausada_motivo: null,
      ia_resumo_qualificacao: null,
      cadencia_etapa: 0,
      cadencia_ultimo_envio_em: null,
      cadencia_encerrada_motivo: null,
      ...dados,
    };
    this.leads.push(l);
    return l;
  }

  private comCampanha(l: Lead): LeadComCampanha {
    const c = this.campanhas.find((x) => x.id === l.campanha_id);
    return { ...l, campanha_nome: c?.nome ?? "", campanha_template_nome: c?.template_nome ?? "" };
  }

  // ------------------------------------------------------------- trava
  async lerControleProspeccao(): Promise<ControleProspeccao> {
    this.registrar("lerControleProspeccao");
    if (this.falharControle) throw new Error("controle_prospeccao indisponível");
    return {
      operacoes_liberadas: this.controle?.operacoes_liberadas === true,
      envios_liberados: this.controle?.envios_liberados === true,
    };
  }

  // ---------------------------------------------------------------- fila
  async reservarLote(limite: number) {
    this.registrar("reservarLote", limite);
    return this.lote.splice(0, limite);
  }
  async marcarEnviado(leadId: string, wamid: string) {
    this.registrar("marcarEnviado", leadId, wamid);
  }
  async marcarFalha(leadId: string, codigo: string, detalhe: string) {
    this.registrar("marcarFalha", leadId, codigo, detalhe);
  }
  async liberarLeads(leadIds: string[], estornar: boolean) {
    this.registrar("liberarLeads", leadIds, estornar);
  }
  async pausarCampanhaPorSistema(campanhaId: string, motivo: string) {
    this.registrar("pausarCampanhaPorSistema", campanhaId, motivo);
  }

  // ------------------------------------------------------------- webhook
  async buscarOrganizacaoPorPhoneNumberId(pnid: string) {
    return this.organizacoes.find((o) => o.whatsapp_phone_number_id === pnid) ?? null;
  }
  async registrarStatus(organizacaoId: string, e: { wamid: string; status: string }) {
    const lead = this.leads.find((l) => l.wamid === e.wamid && l.organizacao_id === organizacaoId);
    if (!lead) return null;
    if (e.status === "failed") lead.status = "falhou";
    if (e.status === "read") lead.status = "lido";
    return { lead_id: lead.id, telefone_e164: lead.telefone_e164 };
  }
  async localizarLeadParaResposta(organizacaoId: string, telefones: string[], contexto: string | null) {
    const daOrg = this.leads.filter((l) => l.organizacao_id === organizacaoId);
    const porWamid = contexto ? daOrg.find((l) => l.wamid === contexto) : undefined;
    const lead = porWamid ?? daOrg.find((l) => telefones.includes(l.telefone_e164) && l.enviado_em);
    return lead ? this.comCampanha(lead) : null;
  }
  async registrarEntrada(d: {
    organizacaoId: string;
    leadId: string;
    conteudo: string;
    wamid: string;
    timestamp: Date;
    optout: MotivoOptout | null;
    atendimentoIa: boolean;
  }) {
    const lead = this.leads.find((l) => l.id === d.leadId && l.organizacao_id === d.organizacaoId);
    if (!lead) throw new Error("lead não pertence à organização");
    if (this.mensagens.some((m) => m.wamid === d.wamid)) return { duplicada: true, handoff: false, atenderComIa: false };
    const ia = d.atendimentoIa && !lead.ia_pausada && lead.status !== "bloqueado_optout";
    this.mensagens.push({
      id: uuidTeste(),
      organizacao_id: d.organizacaoId,
      lead_id: lead.id,
      campanha_id: lead.campanha_id,
      direcao: "entrada",
      autor: "lead",
      template_nome: null,
      conteudo: d.conteudo,
      wamid: d.wamid,
      lida: false,
      created_at: d.timestamp.toISOString(),
    });
    lead.respondido_em ??= d.timestamp.toISOString();
    if (lead.status !== "bloqueado_optout") lead.status = "respondido";
    lead.cadencia_encerrada_motivo ??= "resposta";
    if (d.optout) {
      await this.registrarOptout(d.organizacaoId, lead.telefone_e164, d.optout);
      return { duplicada: false, handoff: false, atenderComIa: ia };
    }
    const campanha = this.campanhas.find((c) => c.id === lead.campanha_id)!;
    if (!ia && campanha.handoff_automatico && !lead.enviado_crm && lead.status !== "bloqueado_optout") {
      lead.enviado_crm = true;
      return { duplicada: false, handoff: true, atenderComIa: false };
    }
    return { duplicada: false, handoff: false, atenderComIa: ia };
  }
  async reservarHandoff(organizacaoId: string, leadId: string) {
    this.registrar("reservarHandoff", organizacaoId, leadId);
    const l = this.leads.find((x) => x.id === leadId && x.organizacao_id === organizacaoId);
    if (!l || l.enviado_crm || l.status === "bloqueado_optout") return false;
    l.enviado_crm = true;
    return true;
  }
  async pausarIa(organizacaoId: string, leadId: string, motivo: string, resumo?: string | null) {
    this.registrar("pausarIa", organizacaoId, leadId, motivo);
    const l = this.leads.find((x) => x.id === leadId && x.organizacao_id === organizacaoId);
    if (!l) return;
    l.ia_pausada = true;
    l.ia_pausada_motivo = motivo;
    if (resumo) l.ia_resumo_qualificacao = resumo;
  }

  // ------------------------------------------------------------ cadência
  async reservarFollowups(limite: number) {
    this.registrar("reservarFollowups", limite);
    return this.followups.splice(0, limite);
  }
  async registrarFollowupEnviado(d: { leadId: string; etapa: number; wamid: string; templateNome: string; conteudo: string }) {
    this.registrar("registrarFollowupEnviado", d);
    return true;
  }
  async liberarFollowups(leadIds: string[], estornar: boolean) {
    this.registrar("liberarFollowups", leadIds, estornar);
  }
  async encerrarCadenciaPorFalha(leadId: string, detalhe: string) {
    this.registrar("encerrarCadenciaPorFalha", leadId, detalhe);
  }
  async desfazerReservaHandoff(organizacaoId: string, leadId: string) {
    const lead = this.leads.find((l) => l.id === leadId && l.organizacao_id === organizacaoId);
    if (lead) lead.enviado_crm = false;
  }
  async registrarOptout(organizacaoId: string, telefone: string, motivo: MotivoOptout) {
    if (!this.optouts.some((o) => o.organizacao_id === organizacaoId && o.telefone_e164 === telefone)) {
      this.optouts.push({ organizacao_id: organizacaoId, telefone_e164: telefone, motivo });
    }
    for (const l of this.leads) {
      if (l.organizacao_id === organizacaoId && l.telefone_e164 === telefone) {
        l.status = "bloqueado_optout";
        l.cadencia_encerrada_motivo ??= "optout";
      }
    }
  }

  // ------------------------------------------------------------ API do CRM
  async buscarOrganizacaoPorId(id: string) {
    return this.organizacoes.find((o) => o.id === id) ?? null;
  }
  async listarCampanhas(organizacaoId: string) {
    return this.campanhas.filter((c) => c.organizacao_id === organizacaoId);
  }
  async buscarCampanha(organizacaoId: string, id: string) {
    return this.campanhas.find((c) => c.id === id && c.organizacao_id === organizacaoId) ?? null;
  }
  async criarCampanha(organizacaoId: string, dados: NovaCampanha) {
    return this.adicionarCampanha(organizacaoId, dados);
  }
  async atualizarCampanha(organizacaoId: string, id: string, dados: AtualizacaoCampanha) {
    const c = await this.buscarCampanha(organizacaoId, id);
    if (!c) return null;
    Object.assign(c, dados);
    return c;
  }
  async contarOptouts(organizacaoId: string) {
    return this.optouts.filter((o) => o.organizacao_id === organizacaoId).length;
  }
  async contarNaoLidas(organizacaoId: string) {
    return this.mensagens.filter((m) => m.organizacao_id === organizacaoId && m.direcao === "entrada" && !m.lida).length;
  }
  async telefonesBloqueados(organizacaoId: string, telefones: string[]) {
    return new Set(
      this.optouts
        .filter((o) => o.organizacao_id === organizacaoId && telefones.includes(o.telefone_e164))
        .map((o) => o.telefone_e164),
    );
  }
  async inserirLeads(organizacaoId: string, campanhaId: string, novos: NovoLead[]) {
    const campanha = await this.buscarCampanha(organizacaoId, campanhaId);
    if (!campanha) throw new Error("campanha de outra organização");
    let inseridos = 0;
    for (const n of novos) {
      if (this.leads.some((l) => l.campanha_id === campanhaId && l.telefone_e164 === n.telefone_e164)) continue;
      this.adicionarLead(campanha, { ...n, status: "pendente", enviado_em: null });
      inseridos++;
    }
    campanha.total_leads += inseridos;
    return inseridos;
  }
  async listarInbox(organizacaoId: string): Promise<ItemInbox[]> {
    return this.leads
      .filter((l) => l.organizacao_id === organizacaoId && l.respondido_em)
      .map((l) => ({
        lead_id: l.id,
        campanha_id: l.campanha_id,
        campanha_nome: this.comCampanha(l).campanha_nome,
        nome: l.nome,
        telefone_e164: l.telefone_e164,
        empresa: l.empresa,
        segmento: l.segmento,
        status: l.status,
        enviado_crm: l.enviado_crm,
        respondido_em: l.respondido_em,
        ultima_mensagem: null,
        ultima_mensagem_em: null,
        ultima_direcao: null,
        nao_lidas: 0,
        janela_24h_aberta: false,
      }));
  }
  async buscarLead(organizacaoId: string, leadId: string) {
    const l = this.leads.find((x) => x.id === leadId && x.organizacao_id === organizacaoId);
    return l ? this.comCampanha(l) : null;
  }
  async listarMensagens(organizacaoId: string, leadId: string) {
    return this.mensagens.filter((m) => m.organizacao_id === organizacaoId && m.lead_id === leadId);
  }
  async buscarLeadPorTelefone(organizacaoId: string, telefones: string[]) {
    const l = [...this.leads].reverse().find((x) => x.organizacao_id === organizacaoId && telefones.includes(x.telefone_e164));
    return l ? this.comCampanha(l) : null;
  }
  async registrarSaida(d: {
    organizacaoId: string;
    leadId: string;
    campanhaId: string;
    conteudo: string;
    wamid: string;
    autor: AutorMensagem;
    templateNome?: string | null;
  }) {
    this.registrar("registrarSaida", d);
    this.mensagens.push({
      id: uuidTeste(),
      organizacao_id: d.organizacaoId,
      lead_id: d.leadId,
      campanha_id: d.campanhaId,
      direcao: "saida",
      autor: d.autor,
      template_nome: d.templateNome ?? null,
      conteudo: d.conteudo,
      wamid: d.wamid,
      lida: true,
      created_at: new Date().toISOString(),
    });
  }
  async marcarMensagensLidas(organizacaoId: string, leadId: string) {
    for (const m of this.mensagens) if (m.organizacao_id === organizacaoId && m.lead_id === leadId) m.lida = true;
  }
  async marcarEnviadoCrm(organizacaoId: string, leadId: string) {
    const l = this.leads.find((x) => x.id === leadId && x.organizacao_id === organizacaoId);
    if (l) l.enviado_crm = true;
  }
}

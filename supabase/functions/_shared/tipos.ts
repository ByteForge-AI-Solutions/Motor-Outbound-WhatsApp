import type { MotivoOptout } from "./optout.ts";

export type StatusCampanha = "rascunho" | "ativa" | "pausada" | "concluida";
export type StatusLead =
  | "pendente"
  | "processando"
  | "enviado"
  | "entregue"
  | "lido"
  | "respondido"
  | "falhou"
  | "bloqueado_optout";

export interface Organizacao {
  id: string;
  nome: string;
  slug: string;
  api_key_hash: string;
  whatsapp_phone_number_id: string | null;
  whatsapp_access_token: string | null;
  crm_webhook_url: string | null;
  crm_webhook_token: string | null;
  ativo: boolean;
  /** Agente conversacional (OpenAI) responde os leads desta organização. */
  agente_ia_ativo: boolean;
  agente_ia_nome: string;
  /** Nome do escritório usado pelo agente; se nulo, usa `nome`. */
  agente_ia_escritorio: string | null;
}

export interface Campanha {
  id: string;
  organizacao_id: string;
  nome: string;
  template_nome: string;
  template_idioma: string;
  variaveis_mapeamento: unknown[];
  status: StatusCampanha;
  pausa_motivo: string | null;
  limite_diario: number;
  lote_por_minuto: number;
  horario_inicio: string;
  horario_fim: string;
  dias_semana: number[];
  handoff_automatico: boolean;
  total_leads: number;
  enviados: number;
  entregues: number;
  lidos: number;
  respondidos: number;
  falhas: number;
  created_at: string;
}

export interface Lead {
  id: string;
  organizacao_id: string;
  campanha_id: string;
  nome: string;
  telefone_e164: string;
  empresa: string | null;
  segmento: string | null;
  dados_extras: Record<string, unknown>;
  status: StatusLead;
  wamid: string | null;
  enviado_crm: boolean;
  enviado_em: string | null;
  respondido_em: string | null;
  ia_pausada: boolean;
  ia_pausada_motivo: string | null;
  ia_resumo_qualificacao: string | null;
  cadencia_etapa: number;
  cadencia_ultimo_envio_em: string | null;
  cadencia_encerrada_motivo: MotivoEncerramentoCadencia | null;
}

export type MotivoEncerramentoCadencia = "concluida" | "resposta" | "optout" | "falha";

export interface LeadComCampanha extends Lead {
  campanha_nome: string;
  campanha_template_nome: string;
}

/** Linha retornada por claim_followups_cadencia. */
export interface FollowupReservado {
  lead_id: string;
  organizacao_id: string;
  campanha_id: string;
  nome: string;
  telefone_e164: string;
  empresa: string | null;
  segmento: string | null;
  dados_extras: Record<string, unknown> | null;
  /** Etapa a enviar agora (1..4). */
  etapa: number;
  tentativas: number;
  whatsapp_phone_number_id: string;
  whatsapp_access_token: string;
}

/** Linha retornada por claim_lote_disparo. */
export interface LeadReservado {
  lead_id: string;
  organizacao_id: string;
  campanha_id: string;
  nome: string;
  telefone_e164: string;
  empresa: string | null;
  segmento: string | null;
  dados_extras: Record<string, unknown> | null;
  tentativas: number;
  template_nome: string;
  template_idioma: string;
  variaveis_mapeamento: unknown;
  whatsapp_phone_number_id: string;
  whatsapp_access_token: string;
}

export interface NovaCampanha {
  nome: string;
  template_nome: string;
  template_idioma: string;
  variaveis_mapeamento: unknown[];
  limite_diario: number;
  lote_por_minuto: number;
  horario_inicio: string;
  horario_fim: string;
  dias_semana: number[];
  handoff_automatico: boolean;
}

export type AtualizacaoCampanha = Partial<
  Pick<Campanha, "status" | "pausa_motivo" | "limite_diario" | "lote_por_minuto" | "handoff_automatico">
>;

export interface NovoLead {
  nome: string;
  telefone_e164: string;
  empresa: string | null;
  segmento: string | null;
  dados_extras: Record<string, unknown>;
}

export interface ItemInbox {
  lead_id: string;
  campanha_id: string;
  campanha_nome: string;
  nome: string;
  telefone_e164: string;
  empresa: string | null;
  segmento: string | null;
  status: StatusLead;
  enviado_crm: boolean;
  respondido_em: string | null;
  ultima_mensagem: string | null;
  ultima_mensagem_em: string | null;
  ultima_direcao: "entrada" | "saida" | null;
  nao_lidas: number;
  janela_24h_aberta: boolean;
}

export type AutorMensagem = "lead" | "ia" | "operador" | "campanha" | "cadencia" | "crm";

export interface MensagemInbox {
  id: string;
  direcao: "entrada" | "saida";
  autor: AutorMensagem | null;
  template_nome: string | null;
  conteudo: string;
  wamid: string | null;
  lida: boolean;
  created_at: string;
}

export interface ResultadoEntrada {
  duplicada: boolean;
  /** Handoff imediato ao CRM reservado (fluxo sem agente de IA). */
  handoff: boolean;
  /** O agente de IA deve tratar esta mensagem. */
  atenderComIa: boolean;
}

/**
 * Acesso a dados. Todo método que lê ou altera dados de um tenant recebe o
 * organizacaoId explicitamente — os handlers sempre passam o id da organização
 * autenticada, nunca um valor vindo do corpo da requisição.
 */
/**
 * Trava da prospecção ativa (migração 005, tabela controle_prospeccao, linha única).
 * Falso = suspenso. Sem a linha ou com erro de leitura, vale SUSPENSO (ver suspensao.ts).
 */
export interface ControleProspeccao {
  /** Criar, alterar, ativar ou retomar campanha e importar leads (api-crm-bridge). */
  operacoes_liberadas: boolean;
  /** Primeiro contato, follow-up (processar-fila-disparo) e template avulso (POST /templates/enviar). */
  envios_liberados: boolean;
}

export interface Repositorio {
  // Trava da prospecção (005)
  lerControleProspeccao(): Promise<ControleProspeccao>;

  // Fila de disparo
  reservarLote(limite: number): Promise<LeadReservado[]>;
  marcarEnviado(leadId: string, wamid: string): Promise<void>;
  marcarFalha(leadId: string, codigo: string, detalhe: string): Promise<void>;
  liberarLeads(leadIds: string[], estornarTentativa: boolean): Promise<void>;
  pausarCampanhaPorSistema(campanhaId: string, motivo: string): Promise<void>;

  // Webhook
  buscarOrganizacaoPorPhoneNumberId(phoneNumberId: string): Promise<Organizacao | null>;
  registrarStatus(
    organizacaoId: string,
    evento: { wamid: string; status: string; timestamp: Date; erroCodigo: string | null; erroDetalhe: string | null },
  ): Promise<{ lead_id: string; telefone_e164: string } | null>;
  localizarLeadParaResposta(
    organizacaoId: string,
    telefones: string[],
    contextoWamid: string | null,
  ): Promise<LeadComCampanha | null>;
  registrarEntrada(dados: {
    organizacaoId: string;
    leadId: string;
    conteudo: string;
    wamid: string;
    timestamp: Date;
    optout: MotivoOptout | null;
    /** O agente de IA está disponível para a organização (ativo, com chave e token da Meta). */
    atendimentoIa: boolean;
  }): Promise<ResultadoEntrada>;
  desfazerReservaHandoff(organizacaoId: string, leadId: string): Promise<void>;
  /** Reserva atômica do handoff (enviado_crm false -> true). Retorna false se já foi enviado. */
  reservarHandoff(organizacaoId: string, leadId: string): Promise<boolean>;
  pausarIa(organizacaoId: string, leadId: string, motivo: string, resumoQualificacao?: string | null): Promise<void>;

  // Cadência de follow-up
  reservarFollowups(limite: number): Promise<FollowupReservado[]>;
  registrarFollowupEnviado(dados: {
    leadId: string;
    etapa: number;
    wamid: string;
    templateNome: string;
    conteudo: string;
  }): Promise<boolean>;
  liberarFollowups(leadIds: string[], estornarTentativa: boolean): Promise<void>;
  encerrarCadenciaPorFalha(leadId: string, detalhe: string): Promise<void>;

  // Compartilhado
  registrarOptout(organizacaoId: string, telefone: string, motivo: MotivoOptout): Promise<void>;

  // API do CRM
  buscarOrganizacaoPorId(id: string): Promise<Organizacao | null>;
  listarCampanhas(organizacaoId: string): Promise<Campanha[]>;
  buscarCampanha(organizacaoId: string, campanhaId: string): Promise<Campanha | null>;
  criarCampanha(organizacaoId: string, dados: NovaCampanha): Promise<Campanha>;
  atualizarCampanha(organizacaoId: string, campanhaId: string, dados: AtualizacaoCampanha): Promise<Campanha | null>;
  contarOptouts(organizacaoId: string): Promise<number>;
  contarNaoLidas(organizacaoId: string): Promise<number>;
  telefonesBloqueados(organizacaoId: string, telefones: string[]): Promise<Set<string>>;
  inserirLeads(organizacaoId: string, campanhaId: string, leads: NovoLead[]): Promise<number>;
  listarInbox(
    organizacaoId: string,
    filtros: { campanhaId: string | null; limite: number; offset: number },
  ): Promise<ItemInbox[]>;
  buscarLead(organizacaoId: string, leadId: string): Promise<LeadComCampanha | null>;
  /** Lead mais recente da organização com um dos telefones informados. */
  buscarLeadPorTelefone(organizacaoId: string, telefones: string[]): Promise<LeadComCampanha | null>;
  listarMensagens(organizacaoId: string, leadId: string): Promise<MensagemInbox[]>;
  registrarSaida(dados: {
    organizacaoId: string;
    leadId: string;
    campanhaId: string;
    conteudo: string;
    wamid: string;
    autor: AutorMensagem;
    templateNome?: string | null;
  }): Promise<void>;
  marcarMensagensLidas(organizacaoId: string, leadId: string): Promise<void>;
  marcarEnviadoCrm(organizacaoId: string, leadId: string): Promise<void>;
}

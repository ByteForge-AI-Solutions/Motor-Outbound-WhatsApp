// Catálogo oficial dos templates aprovados na Meta para a prospecção tributária.
// Fonte única de verdade para: validação de variáveis, escolha do template de
// cada etapa da cadência e o endpoint GET /templates da api-crm-bridge.

import type { ItemMapeamento } from "./meta.ts";

export type CategoriaTemplate = "MARKETING" | "UTILITY";
export type UsoTemplate = "primeiro_contato" | "cadencia" | "reuniao";

export interface VariavelTemplate {
  /** Posição no corpo do template: {{1}}, {{2}}, ... */
  posicao: number;
  /** Chave usada em `variaveis` no POST /templates/enviar. */
  nome: "empresa" | "nome" | "advogado" | "data" | "horario" | "link";
  descricao: string;
  /** Campo do lead usado para preencher automaticamente (fila, cadência e CRM). */
  campo_lead: "empresa" | "primeiro_nome" | null;
}

export interface TemplateCatalogo {
  nome: string;
  categoria: CategoriaTemplate;
  idioma: string;
  uso: UsoTemplate;
  descricao: string;
  /** Etapa da cadência automática (1..4) e horas após o primeiro contato. */
  cadencia: { etapa: 1 | 2 | 3 | 4; horas_apos_contato: number } | null;
  variaveis: VariavelTemplate[];
}

const NOME: VariavelTemplate = {
  posicao: 1,
  nome: "nome",
  descricao: "Primeiro nome do contato",
  campo_lead: "primeiro_nome",
};

const v = (posicao: number, nome: VariavelTemplate["nome"], descricao: string): VariavelTemplate => ({
  posicao,
  nome,
  descricao,
  campo_lead: null,
});

export const TEMPLATE_PRIMEIRO_CONTATO = "execucao_fiscal_contato_v8";

export const CATALOGO_TEMPLATES: readonly TemplateCatalogo[] = [
  {
    nome: TEMPLATE_PRIMEIRO_CONTATO,
    categoria: "MARKETING",
    idioma: "pt_BR",
    uso: "primeiro_contato",
    descricao: "Primeiro contato ativo.",
    cadencia: null,
    variaveis: [{ posicao: 1, nome: "empresa", descricao: "Razão social / nome da empresa", campo_lead: "empresa" }],
  },
  {
    nome: "tributario_followup_24h_v2",
    categoria: "MARKETING",
    idioma: "pt_BR",
    uso: "cadencia",
    descricao: "Follow-up 24h sem resposta.",
    cadencia: { etapa: 1, horas_apos_contato: 24 },
    variaveis: [NOME],
  },
  {
    nome: "tributario_followup_48h_v2",
    categoria: "MARKETING",
    idioma: "pt_BR",
    uso: "cadencia",
    descricao: "Follow-up 48h sem resposta.",
    cadencia: { etapa: 2, horas_apos_contato: 48 },
    variaveis: [NOME],
  },
  {
    nome: "tributario_followup_72h_v2",
    categoria: "MARKETING",
    idioma: "pt_BR",
    uso: "cadencia",
    descricao: "Follow-up 72h convidando para reunião.",
    cadencia: { etapa: 3, horas_apos_contato: 72 },
    variaveis: [NOME],
  },
  {
    nome: "tributario_encerramento_v2",
    categoria: "MARKETING",
    idioma: "pt_BR",
    uso: "cadencia",
    descricao: "Encerramento cordial após 96h sem retorno.",
    cadencia: { etapa: 4, horas_apos_contato: 96 },
    variaveis: [NOME],
  },
  {
    nome: "tributario_confirmacao_reuniao_v2",
    categoria: "UTILITY",
    idioma: "pt_BR",
    uso: "reuniao",
    descricao: "Confirmação de reunião agendada.",
    cadencia: null,
    variaveis: [
      NOME,
      v(2, "advogado", "Nome do advogado responsável"),
      v(3, "data", "Data da reunião (ex.: 12/12/2026)"),
      v(4, "horario", "Horário da reunião (ex.: 14h30)"),
      v(5, "link", "Link da videochamada"),
    ],
  },
  {
    nome: "tributario_lembrete_24h_v2",
    categoria: "UTILITY",
    idioma: "pt_BR",
    uso: "reuniao",
    descricao: "Lembrete 24h antes da reunião.",
    cadencia: null,
    variaveis: [NOME, v(2, "advogado", "Nome do advogado responsável"), v(3, "horario", "Horário da reunião")],
  },
  {
    nome: "tributario_lembrete_1h_v2",
    categoria: "UTILITY",
    idioma: "pt_BR",
    uso: "reuniao",
    descricao: "Lembrete 1h antes da reunião.",
    cadencia: null,
    variaveis: [
      NOME,
      v(2, "advogado", "Nome do advogado responsável"),
      v(3, "horario", "Horário da reunião"),
      v(4, "link", "Link da videochamada"),
    ],
  },
  {
    nome: "tributario_reagendamento_v2",
    categoria: "MARKETING",
    idioma: "pt_BR",
    uso: "reuniao",
    descricao: "Reagendamento após ausência na reunião.",
    cadencia: null,
    variaveis: [NOME],
  },
];

export const NOMES_TEMPLATES = CATALOGO_TEMPLATES.map((t) => t.nome) as [string, ...string[]];

export function buscarTemplate(nome: string): TemplateCatalogo | null {
  return CATALOGO_TEMPLATES.find((t) => t.nome === nome) ?? null;
}

export function templateDaEtapa(etapa: number): TemplateCatalogo | null {
  return CATALOGO_TEMPLATES.find((t) => t.cadencia?.etapa === etapa) ?? null;
}

/** Mapeamento padrão (formato de campanhas.variaveis_mapeamento) para um template do catálogo. */
export function mapeamentoPadrao(template: TemplateCatalogo): ItemMapeamento[] | null {
  const itens: ItemMapeamento[] = [];
  for (const variavel of [...template.variaveis].sort((a, b) => a.posicao - b.posicao)) {
    if (!variavel.campo_lead) return null;
    itens.push(variavel.campo_lead);
  }
  return itens;
}

export interface DadosLeadVariaveis {
  nome: string | null;
  empresa: string | null;
}

export class ErroVariaveisTemplate extends Error {
  constructor(public readonly faltando: string[]) {
    super(`Variáveis obrigatórias ausentes: ${faltando.join(", ")}`);
  }
}

export function primeiroNome(nome: string | null | undefined): string {
  return (nome ?? "").trim().split(/\s+/)[0] ?? "";
}

/**
 * Resolve os valores de {{1}}..{{n}} na ordem. Valores informados explicitamente
 * têm prioridade; variáveis ligadas ao lead (nome, empresa) são completadas
 * a partir dele quando omitidas.
 */
export function resolverVariaveis(
  template: TemplateCatalogo,
  informadas: Record<string, string | undefined>,
  lead: DadosLeadVariaveis | null,
): string[] {
  const faltando: string[] = [];
  const valores = [...template.variaveis]
    .sort((a, b) => a.posicao - b.posicao)
    .map((variavel) => {
      let valor = informadas[variavel.nome]?.trim() ?? "";
      if (!valor && lead && variavel.campo_lead === "primeiro_nome") valor = primeiroNome(lead.nome);
      if (!valor && lead && variavel.campo_lead === "empresa") valor = lead.empresa?.trim() ?? "";
      if (!valor) faltando.push(variavel.nome);
      return valor;
    });
  if (faltando.length) throw new ErroVariaveisTemplate(faltando);
  return valores;
}

/** Texto legível gravado no histórico quando um template é enviado. */
export function descreverEnvioTemplate(nomeTemplate: string, valores: string[]): string {
  const template = buscarTemplate(nomeTemplate);
  const titulo = template ? `${nomeTemplate}: ${template.descricao}` : nomeTemplate;
  const vars = template
    ? [...template.variaveis]
        .sort((a, b) => a.posicao - b.posicao)
        .map((variavel, i) => `${variavel.nome}=${valores[i] ?? ""}`)
    : valores.map((valor, i) => `{{${i + 1}}}=${valor}`);
  return `[Template ${titulo}]${vars.length ? " " + vars.join("; ") : ""}`;
}

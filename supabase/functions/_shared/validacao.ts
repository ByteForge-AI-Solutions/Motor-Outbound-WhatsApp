import { z } from "zod";
import { NOMES_TEMPLATES } from "./catalogo-templates.ts";

const HORA = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const CAMPO_MAPEAMENTO = /^(nome|primeiro_nome|empresa|segmento|telefone|extras\.[A-Za-z0-9_]{1,64}|fixo:.{1,200})$/;

export const itemMapeamentoSchema = z.union([
  z.string().regex(CAMPO_MAPEAMENTO, "campo de mapeamento inválido"),
  z.object({
    campo: z.string().regex(CAMPO_MAPEAMENTO, "campo de mapeamento inválido"),
    padrao: z.string().max(200).optional(),
    componente: z.enum(["body", "header"]).optional(),
  }),
]);

export const novaCampanhaSchema = z
  .object({
    nome: z.string().trim().min(1).max(120),
    template_nome: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, "nome de template inválido (use minúsculas, números e _)"),
    template_idioma: z.string().trim().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/).default("pt_BR"),
    variaveis_mapeamento: z.array(itemMapeamentoSchema).max(20).default([]),
    limite_diario: z.number().int().min(1).max(100000).default(250),
    lote_por_minuto: z.number().int().min(1).max(120).default(15),
    horario_inicio: z.string().regex(HORA).default("08:30"),
    horario_fim: z.string().regex(HORA).default("18:00"),
    dias_semana: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .default([1, 2, 3, 4, 5])
      .transform((d) => [...new Set(d)].sort()),
    handoff_automatico: z.boolean().default(true),
  })
  .strict()
  .refine((c) => c.horario_inicio < c.horario_fim, {
    message: "horario_inicio deve ser anterior a horario_fim",
    path: ["horario_fim"],
  });

export const atualizarCampanhaSchema = z
  .object({
    id: z.uuid(),
    acao: z.enum(["iniciar", "pausar", "concluir"]).optional(),
    limite_diario: z.number().int().min(1).max(100000).optional(),
    lote_por_minuto: z.number().int().min(1).max(120).optional(),
    handoff_automatico: z.boolean().optional(),
  })
  .strict()
  .refine(
    (b) =>
      b.acao !== undefined ||
      b.limite_diario !== undefined ||
      b.lote_por_minuto !== undefined ||
      b.handoff_automatico !== undefined,
    { message: "Informe acao, limite_diario, lote_por_minuto ou handoff_automatico" },
  );

export const MAX_LEADS_POR_LOTE = 1000;

export const leadImportacaoSchema = z.object({
  nome: z.string().trim().min(1).max(200),
  telefone: z.union([z.string(), z.number()]),
  empresa: z.string().trim().max(200).nullish(),
  segmento: z.string().trim().max(120).nullish(),
  dados_extras: z.record(z.string(), z.unknown()).nullish(),
});

export const importarLoteSchema = z
  .object({
    campanha_id: z.uuid(),
    // Os itens são validados individualmente para que um lead ruim não derrube o lote.
    leads: z.array(z.unknown()).min(1).max(MAX_LEADS_POR_LOTE),
  })
  .strict();

export const responderSchema = z.discriminatedUnion("acao", [
  z.object({ acao: z.literal("mensagem"), lead_id: z.uuid(), texto: z.string().trim().min(1).max(4096) }).strict(),
  z.object({ acao: z.literal("bloquear_optout"), lead_id: z.uuid() }).strict(),
  z.object({ acao: z.literal("reenviar_crm"), lead_id: z.uuid() }).strict(),
  z.object({ acao: z.literal("marcar_lida"), lead_id: z.uuid() }).strict(),
]);

export const enviarTemplateSchema = z
  .object({
    template: z.enum(NOMES_TEMPLATES),
    lead_id: z.uuid().optional(),
    telefone: z.union([z.string(), z.number()]).optional(),
    // Chaves = nomes das variáveis do catálogo (nome, empresa, advogado, data, horario, link).
    variaveis: z.record(z.string(), z.string().max(1024)).default({}),
  })
  .strict()
  .refine((b) => (b.lead_id === undefined) !== (b.telefone === undefined), {
    message: "Informe lead_id ou telefone (apenas um dos dois)",
  });

export function formatarErrosZod(e: z.ZodError): Array<{ caminho: string; mensagem: string }> {
  return e.issues.map((i) => ({ caminho: i.path.join("."), mensagem: i.message }));
}

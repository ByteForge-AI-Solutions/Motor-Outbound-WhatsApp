import { z } from "zod";

const textoOpcional = z
  .string()
  .trim()
  .transform((v) => (v === "" ? null : v))
  .nullable();

const urlCrm = z
  .string()
  .trim()
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .refine((v) => v === null || /^https:\/\/[^\s]+$/i.test(v), "Use uma URL https://")
  .refine((v) => {
    if (v === null) return true;
    try {
      const u = new URL(v);
      return u.protocol === "https:" && !["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].includes(u.hostname);
    } catch {
      return false;
    }
  }, "URL inválida");

const camposComuns = {
  nome: z.string().trim().min(2, "Informe o nome").max(120),
  whatsapp_phone_number_id: textoOpcional.refine(
    (v) => v === null || /^\d{8,20}$/.test(v),
    "Phone Number ID deve conter apenas dígitos",
  ),
  crm_webhook_url: urlCrm,
};

export const criarOrganizacaoSchema = z.object({
  ...camposComuns,
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use letras minúsculas, números e hífens")
    .max(60),
  whatsapp_access_token: textoOpcional,
  crm_webhook_token: textoOpcional,
});

/** Na edição, tokens vazios significam "manter o atual". */
export const atualizarOrganizacaoSchema = z.object({
  ...camposComuns,
  id: z.uuid(),
  whatsapp_access_token: textoOpcional,
  crm_webhook_token: textoOpcional,
});

export function lerFormulario(form: FormData, campos: string[]): Record<string, string> {
  const dados: Record<string, string> = {};
  for (const c of campos) {
    const v = form.get(c);
    dados[c] = typeof v === "string" ? v : "";
  }
  return dados;
}

export function slugificar(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

export type EstadoFormulario = {
  ok: boolean;
  mensagem?: string;
  erros?: Record<string, string>;
  /** API key em texto puro: exibida uma única vez. */
  apiKey?: string;
};

export function errosPorCampo(e: z.ZodError): Record<string, string> {
  const erros: Record<string, string> = {};
  for (const i of e.issues) {
    const k = String(i.path[0] ?? "_");
    erros[k] ??= i.message;
  }
  return erros;
}

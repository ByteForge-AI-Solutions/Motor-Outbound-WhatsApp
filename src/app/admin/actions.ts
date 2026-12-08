"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { gerarApiKey } from "@shared/crypto.ts";
import { exigirAdmin } from "@/lib/auth";
import {
  atualizarOrganizacaoSchema,
  criarOrganizacaoSchema,
  errosPorCampo,
  lerFormulario,
  type EstadoFormulario,
} from "@/lib/organizacoes";
import { criarClienteServicoAdmin } from "@/lib/supabase/admin";
import { criarClienteSessao } from "@/lib/supabase/server";

const CAMPOS_ORG = [
  "nome",
  "slug",
  "whatsapp_phone_number_id",
  "whatsapp_access_token",
  "crm_webhook_url",
  "crm_webhook_token",
];

function mensagemErroBanco(error: { code?: string; message: string }): EstadoFormulario {
  if (error.code === "23505") {
    if (error.message.includes("slug")) return { ok: false, erros: { slug: "Slug já utilizado" } };
    if (error.message.includes("phone_number_id")) {
      return { ok: false, erros: { whatsapp_phone_number_id: "Phone Number ID já pertence a outra organização" } };
    }
  }
  console.error("Erro ao salvar organização:", error.message);
  return { ok: false, mensagem: "Não foi possível salvar. Tente novamente." };
}

export async function criarOrganizacao(_: EstadoFormulario, form: FormData): Promise<EstadoFormulario> {
  await exigirAdmin();
  const parse = criarOrganizacaoSchema.safeParse(lerFormulario(form, CAMPOS_ORG));
  if (!parse.success) return { ok: false, erros: errosPorCampo(parse.error) };

  const id = crypto.randomUUID();
  const { chave, hash } = await gerarApiKey(id);
  const db = criarClienteServicoAdmin();
  const { error } = await db.from("organizacoes").insert({ id, ...parse.data, api_key_hash: hash });
  if (error) return mensagemErroBanco(error);

  revalidatePath("/admin");
  return { ok: true, mensagem: `Organização "${parse.data.nome}" criada.`, apiKey: chave };
}

export async function atualizarOrganizacao(_: EstadoFormulario, form: FormData): Promise<EstadoFormulario> {
  await exigirAdmin();
  const parse = atualizarOrganizacaoSchema.safeParse(lerFormulario(form, ["id", ...CAMPOS_ORG]));
  if (!parse.success) return { ok: false, erros: errosPorCampo(parse.error) };

  const { id, whatsapp_access_token, crm_webhook_token, ...resto } = parse.data;
  const alteracoes: Record<string, unknown> = { ...resto };
  // Tokens em branco mantêm o valor atual (eles nunca são enviados ao navegador).
  if (whatsapp_access_token) alteracoes.whatsapp_access_token = whatsapp_access_token;
  if (crm_webhook_token) alteracoes.crm_webhook_token = crm_webhook_token;
  if (form.get("limpar_crm_token") === "on") alteracoes.crm_webhook_token = null;

  const db = criarClienteServicoAdmin();
  const { error } = await db.from("organizacoes").update(alteracoes).eq("id", id);
  if (error) return mensagemErroBanco(error);

  revalidatePath("/admin");
  return { ok: true, mensagem: "Alterações salvas." };
}

export async function regenerarApiKey(_: EstadoFormulario, form: FormData): Promise<EstadoFormulario> {
  await exigirAdmin();
  const id = String(form.get("id") ?? "");
  const parse = atualizarOrganizacaoSchema.shape.id.safeParse(id);
  if (!parse.success) return { ok: false, mensagem: "Organização inválida" };

  const { chave, hash } = await gerarApiKey(parse.data);
  const db = criarClienteServicoAdmin();
  const { error, count } = await db
    .from("organizacoes")
    .update({ api_key_hash: hash }, { count: "exact" })
    .eq("id", parse.data);
  if (error || !count) return { ok: false, mensagem: "Não foi possível gerar a nova chave." };

  revalidatePath("/admin");
  return { ok: true, mensagem: "Nova OUTBOUND_API_KEY gerada. A chave anterior deixou de funcionar.", apiKey: chave };
}

export async function alternarAtivo(form: FormData): Promise<void> {
  await exigirAdmin();
  const parse = atualizarOrganizacaoSchema.shape.id.safeParse(String(form.get("id") ?? ""));
  if (!parse.success) return;
  const ativo = form.get("ativo") === "true";
  const db = criarClienteServicoAdmin();
  const { error } = await db.from("organizacoes").update({ ativo }).eq("id", parse.data);
  if (error) console.error("Erro ao alterar status da organização:", error.message);
  revalidatePath("/admin");
}

export async function sair(): Promise<void> {
  const supabase = await criarClienteSessao();
  await supabase.auth.signOut();
  redirect("/login");
}

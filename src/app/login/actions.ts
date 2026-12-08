"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { env } from "@/lib/env";
import { emailEhAdmin } from "@/lib/autorizacao";
import { criarClienteSessao } from "@/lib/supabase/server";

export type EstadoLogin = { erro?: string };

const schema = z.object({
  email: z.email("E-mail inválido"),
  senha: z.string().min(1, "Informe a senha"),
});

export async function entrar(_: EstadoLogin, form: FormData): Promise<EstadoLogin> {
  const parse = schema.safeParse({ email: form.get("email"), senha: form.get("senha") });
  if (!parse.success) return { erro: parse.error.issues[0]?.message ?? "Dados inválidos" };

  const supabase = await criarClienteSessao();
  const { data, error } = await supabase.auth.signInWithPassword({
    email: parse.data.email,
    password: parse.data.senha,
  });
  // Mensagem genérica: não revela se o e-mail existe.
  if (error || !data.user) return { erro: "E-mail ou senha incorretos" };

  if (!emailEhAdmin(data.user.email, env.adminEmails)) {
    await supabase.auth.signOut();
    return { erro: "Este usuário não tem acesso ao painel administrativo" };
  }
  redirect("/admin");
}

import "server-only";
import { redirect } from "next/navigation";
import { env } from "@/lib/env";
import { emailEhAdmin } from "@/lib/autorizacao";
import { criarClienteSessao } from "@/lib/supabase/server";

export interface AdminAtual {
  id: string;
  email: string;
}

/** Retorna o admin logado ou redireciona para /login. Chamar em toda página e action de /admin. */
export async function exigirAdmin(): Promise<AdminAtual> {
  const supabase = await criarClienteSessao();
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) redirect("/login");
  if (!emailEhAdmin(data.user.email, env.adminEmails)) redirect("/login?erro=sem_permissao");
  return { id: data.user.id, email: data.user.email! };
}

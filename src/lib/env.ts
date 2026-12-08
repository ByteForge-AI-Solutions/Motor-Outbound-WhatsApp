import "server-only";

function obrigatoria(nome: string): string {
  const valor = process.env[nome];
  if (!valor) throw new Error(`Variável de ambiente ${nome} não configurada`);
  return valor;
}

export const env = {
  get supabaseUrl() {
    return obrigatoria("NEXT_PUBLIC_SUPABASE_URL");
  },
  get supabaseAnonKey() {
    return obrigatoria("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  },
  get supabaseServiceRoleKey() {
    return obrigatoria("SUPABASE_SERVICE_ROLE_KEY");
  },
  /** E-mails (separados por vírgula) autorizados a acessar /admin. */
  get adminEmails(): string[] {
    return (process.env.ADMIN_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
  },
};

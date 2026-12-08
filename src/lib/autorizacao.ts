/** Regra pura (testável) de quem é administrador da plataforma. */
export function emailEhAdmin(email: string | null | undefined, adminEmails: string[]): boolean {
  if (!email) return false;
  return adminEmails.includes(email.trim().toLowerCase());
}

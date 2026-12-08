import "server-only";
import { createClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";

/**
 * Cliente service_role: ignora RLS. Usar somente depois de exigirAdmin().
 * Nunca importar em Client Components (protegido por "server-only").
 */
export function criarClienteServicoAdmin() {
  return createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

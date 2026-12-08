import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Renova a sessão do Supabase Auth a cada requisição e faz o redirecionamento
 * otimista de /admin para /login. A autorização real (lista ADMIN_EMAILS) é
 * feita em exigirAdmin() na página e em cada server action.
 */
// Leitura dinâmica: evita que o valor seja fixado no momento do build.
const lerEnv = (nome: string): string | undefined => process.env[nome];

export async function proxy(request: NextRequest) {
  const url = lerEnv("NEXT_PUBLIC_SUPABASE_URL");
  const anonKey = lerEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  if (!url || !anonKey) return NextResponse.next();

  let response = NextResponse.next({ request });
  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (lista) => {
        for (const { name, value } of lista) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of lista) response.cookies.set(name, value, options);
      },
    },
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user && request.nextUrl.pathname.startsWith("/admin")) {
    const destino = request.nextUrl.clone();
    destino.pathname = "/login";
    destino.search = "";
    return NextResponse.redirect(destino);
  }
  return response;
}

export const config = {
  matcher: ["/admin/:path*", "/login"],
};

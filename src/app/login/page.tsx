import { Suspense } from "react";
import { FormularioLogin } from "./formulario-login";

const MENSAGENS: Record<string, string> = {
  sem_permissao: "Este usuário não tem acesso ao painel administrativo",
};

async function Formulario({ searchParams }: { searchParams: PageProps<"/login">["searchParams"] }) {
  const { erro } = await searchParams;
  const codigo = typeof erro === "string" ? erro : undefined;
  return <FormularioLogin erroInicial={codigo ? MENSAGENS[codigo] : undefined} />;
}

export default function PaginaLogin(props: PageProps<"/login">) {
  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-8 shadow-sm">
        <h1 className="text-xl font-semibold">Motor Outbound</h1>
        <p className="mb-6 mt-1 text-sm text-slate-500">Acesso administrativo</p>
        <Suspense fallback={<div className="h-48" />}>
          <Formulario searchParams={props.searchParams} />
        </Suspense>
      </div>
    </main>
  );
}

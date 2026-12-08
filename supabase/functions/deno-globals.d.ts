// Declarações mínimas do runtime Deno para o `tsc` do projeto Node.
// O Deno não carrega este arquivo (não é importado por nenhuma função).
declare namespace Deno {
  const env: { get(nome: string): string | undefined };
  function serve(handler: (req: Request) => Response | Promise<Response>): unknown;
}

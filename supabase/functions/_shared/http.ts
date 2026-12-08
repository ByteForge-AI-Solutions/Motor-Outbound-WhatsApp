export function json(corpo: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(corpo), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

export function erro(status: number, codigo: string, mensagem: string, extra: Record<string, unknown> = {}): Response {
  return json({ erro: { codigo, mensagem, ...extra } }, status);
}

export async function lerJson(req: Request, limiteBytes = 5 * 1024 * 1024): Promise<unknown> {
  const tamanho = Number(req.headers.get("content-length") ?? "0");
  if (tamanho > limiteBytes) throw new ErroHttp(413, "corpo_muito_grande", "Corpo da requisição excede o limite");
  const texto = await req.text();
  if (texto.length > limiteBytes) throw new ErroHttp(413, "corpo_muito_grande", "Corpo da requisição excede o limite");
  try {
    return texto ? JSON.parse(texto) : {};
  } catch {
    throw new ErroHttp(400, "json_invalido", "Corpo não é um JSON válido");
  }
}

export class ErroHttp extends Error {
  constructor(
    public readonly status: number,
    public readonly codigo: string,
    mensagem: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(mensagem);
  }
}

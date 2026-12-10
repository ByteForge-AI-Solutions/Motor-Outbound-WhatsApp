// Integração com a WhatsApp Cloud API (Meta Graph API).

export const GRAPH_VERSION_PADRAO = "v21.0";

// ---------------------------------------------------------------------------
// Mapeamento de variáveis do template
//   variaveis_mapeamento é um array; cada item preenche {{1}}, {{2}}, ... na ordem.
//   Item string: "nome" | "primeiro_nome" | "empresa" | "segmento" | "telefone"
//                | "extras.<chave>" | "fixo:<texto literal>"
//   Item objeto: { "campo": "<como acima>", "padrao": "texto se vazio",
//                  "componente": "body" | "header" }
// ---------------------------------------------------------------------------

export type ItemMapeamento =
  | string
  | { campo: string; padrao?: string; componente?: "body" | "header" };

export interface DadosLeadTemplate {
  nome: string;
  telefone_e164: string;
  empresa: string | null;
  segmento: string | null;
  dados_extras: Record<string, unknown> | null;
}

export class ErroMapeamento extends Error {}

const LIMITE_PARAMETRO = 1024;

function limparParametro(valor: string): string {
  // A Meta rejeita quebras de linha, tabs e mais de 4 espaços seguidos em parâmetros.
  return valor.replace(/\s+/g, " ").trim().slice(0, LIMITE_PARAMETRO);
}

function resolverCampo(campo: string, lead: DadosLeadTemplate): string {
  if (campo.startsWith("fixo:")) return campo.slice(5);
  if (campo.startsWith("extras.")) {
    const v = lead.dados_extras?.[campo.slice(7)];
    return v === null || v === undefined ? "" : String(v);
  }
  switch (campo) {
    case "nome":
      return lead.nome ?? "";
    case "primeiro_nome":
      return (lead.nome ?? "").trim().split(/\s+/)[0] ?? "";
    case "empresa":
      return lead.empresa ?? "";
    case "segmento":
      return lead.segmento ?? "";
    case "telefone":
      return lead.telefone_e164;
    default:
      throw new ErroMapeamento(`Campo de mapeamento desconhecido: ${campo}`);
  }
}

interface ParametroTexto {
  type: "text";
  text: string;
}

export interface PayloadTemplate {
  messaging_product: "whatsapp";
  recipient_type: "individual";
  to: string;
  type: "template";
  template: {
    name: string;
    language: { code: string };
    components?: Array<{ type: "body" | "header"; parameters: ParametroTexto[] }>;
  };
}

export function montarPayloadTemplate(params: {
  telefone: string;
  templateNome: string;
  templateIdioma: string;
  mapeamento: unknown;
  lead: DadosLeadTemplate;
}): PayloadTemplate {
  const itens = Array.isArray(params.mapeamento) ? (params.mapeamento as ItemMapeamento[]) : [];
  const porComponente: Record<"body" | "header", ParametroTexto[]> = { body: [], header: [] };

  itens.forEach((item, i) => {
    const campo = typeof item === "string" ? item : item?.campo;
    if (typeof campo !== "string" || !campo) {
      throw new ErroMapeamento(`Item ${i + 1} do mapeamento sem campo`);
    }
    const padrao = typeof item === "object" && item?.padrao ? item.padrao : "";
    const componente = typeof item === "object" && item?.componente === "header" ? "header" : "body";
    const texto = limparParametro(resolverCampo(campo, params.lead)) || limparParametro(padrao);
    if (!texto) {
      throw new ErroMapeamento(`Variável {{${i + 1}}} (${campo}) vazia e sem valor padrão`);
    }
    porComponente[componente].push({ type: "text", text: texto });
  });

  const components = (["header", "body"] as const)
    .filter((t) => porComponente[t].length > 0)
    .map((t) => ({ type: t, parameters: porComponente[t] }));

  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: params.telefone,
    type: "template",
    template: {
      name: params.templateNome,
      language: { code: params.templateIdioma },
      ...(components.length ? { components } : {}),
    },
  };
}

/** Template com os valores de {{1}}..{{n}} do corpo já resolvidos, na ordem. */
export function montarPayloadTemplateComValores(params: {
  telefone: string;
  templateNome: string;
  templateIdioma: string;
  valores: string[];
}): PayloadTemplate {
  const parametros = params.valores.map((valor, i) => {
    const texto = limparParametro(valor);
    if (!texto) throw new ErroMapeamento(`Variável {{${i + 1}}} vazia`);
    return { type: "text" as const, text: texto };
  });
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: params.telefone,
    type: "template",
    template: {
      name: params.templateNome,
      language: { code: params.templateIdioma },
      ...(parametros.length ? { components: [{ type: "body" as const, parameters: parametros }] } : {}),
    },
  };
}

/** Valores efetivamente enviados (header e depois body), para o histórico. */
export function valoresDoPayload(payload: PayloadTemplate): string[] {
  return (payload.template.components ?? []).flatMap((c) => c.parameters.map((p) => p.text));
}

export function montarPayloadTexto(telefone: string, texto: string) {
  return {
    messaging_product: "whatsapp" as const,
    recipient_type: "individual" as const,
    to: telefone,
    type: "text" as const,
    text: { body: texto, preview_url: false },
  };
}

// ---------------------------------------------------------------------------
// Envio
// ---------------------------------------------------------------------------

export interface ErroMeta {
  httpStatus: number;
  codigo: number | null;
  subcodigo: number | null;
  mensagem: string;
}

export type ResultadoEnvio = { ok: true; wamid: string } | { ok: false; erro: ErroMeta };

export async function enviarMensagemMeta(
  fetchFn: typeof fetch,
  opcoes: { phoneNumberId: string; token: string; versao?: string; payload: unknown; timeoutMs?: number },
): Promise<ResultadoEnvio> {
  const url = `https://graph.facebook.com/${opcoes.versao ?? GRAPH_VERSION_PADRAO}/${encodeURIComponent(opcoes.phoneNumberId)}/messages`;
  let resp: Response;
  try {
    resp = await fetchFn(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${opcoes.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(opcoes.payload),
      signal: AbortSignal.timeout(opcoes.timeoutMs ?? 15_000),
    });
  } catch (e) {
    return {
      ok: false,
      erro: { httpStatus: 0, codigo: null, subcodigo: null, mensagem: `Falha de rede: ${(e as Error).message}` },
    };
  }

  let corpo: unknown = null;
  try {
    corpo = await resp.json();
  } catch {
    corpo = null;
  }

  const c = corpo as {
    messages?: Array<{ id?: string }>;
    error?: { code?: number; error_subcode?: number; message?: string; error_data?: { details?: string } };
  } | null;

  if (resp.ok && c?.messages?.[0]?.id) return { ok: true, wamid: c.messages[0].id };

  return {
    ok: false,
    erro: {
      httpStatus: resp.status,
      codigo: typeof c?.error?.code === "number" ? c.error.code : null,
      subcodigo: typeof c?.error?.error_subcode === "number" ? c.error.error_subcode : null,
      mensagem: (c?.error?.error_data?.details || c?.error?.message || `HTTP ${resp.status}`).slice(0, 500),
    },
  };
}

// ---------------------------------------------------------------------------
// Classificação de erros
//   rate_limit  -> pausa a campanha e devolve os leads para a fila
//   campanha    -> problema de template/conta/token: pausa e devolve os leads
//   transitorio -> tenta de novo no próximo ciclo (até 3 tentativas)
//   lead        -> problema do destinatário: marca o lead como 'falhou'
// ---------------------------------------------------------------------------

export type ClasseErroMeta = "rate_limit" | "campanha" | "transitorio" | "lead";

const CODIGOS_RATE_LIMIT = new Set([4, 80007, 130429, 131048, 131056, 613]);
const CODIGOS_CAMPANHA = new Set([
  0, 3, 10, 190, 200, 368, 131008, 131031, 131037, 131042, 131045, 131047, 133010,
]);
const CODIGOS_TRANSITORIOS = new Set([1, 2, 131000, 131016]);

export function classificarErroMeta(erro: ErroMeta): ClasseErroMeta {
  const { httpStatus, codigo } = erro;
  if (httpStatus === 429 || (codigo !== null && CODIGOS_RATE_LIMIT.has(codigo))) return "rate_limit";
  if (codigo !== null && CODIGOS_CAMPANHA.has(codigo)) return "campanha";
  // 132000–132999: template inexistente, pausado, parâmetros incompatíveis etc.
  if (codigo !== null && codigo >= 132000 && codigo < 133000) return "campanha";
  if (httpStatus === 401 || httpStatus === 403) return "campanha";
  if (httpStatus === 0 || httpStatus >= 500) return "transitorio";
  if (codigo !== null && CODIGOS_TRANSITORIOS.has(codigo)) return "transitorio";
  return "lead";
}

// ---------------------------------------------------------------------------
// Parsing do webhook
// ---------------------------------------------------------------------------

export interface EventoStatus {
  phoneNumberId: string;
  wamid: string;
  status: "sent" | "delivered" | "read" | "failed";
  timestamp: Date;
  destinatario: string | null;
  erroCodigo: string | null;
  erroDetalhe: string | null;
}

export interface EventoMensagem {
  phoneNumberId: string;
  wamid: string;
  de: string;
  timestamp: Date;
  tipo: string;
  texto: string | null;
  botaoPayload: string | null;
  contextoWamid: string | null;
}

function paraData(ts: unknown): Date {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function extrairConteudo(m: Obj): { texto: string | null; botaoPayload: string | null } {
  const tipo = str(m.type) ?? "desconhecido";
  switch (tipo) {
    case "text":
      return { texto: str(obj(m.text).body), botaoPayload: null };
    case "button":
      return { texto: str(obj(m.button).text), botaoPayload: str(obj(m.button).payload) };
    case "interactive": {
      const it = obj(m.interactive);
      const resp = obj(it.button_reply ?? it.list_reply);
      return { texto: str(resp.title), botaoPayload: str(resp.id) };
    }
    case "image":
    case "video":
    case "document": {
      const legenda = str(obj(m[tipo]).caption);
      return { texto: legenda ? `[${tipo}] ${legenda}` : `[${tipo}]`, botaoPayload: null };
    }
    case "reaction":
      return { texto: `[reação] ${str(obj(m.reaction).emoji) ?? ""}`.trim(), botaoPayload: null };
    default:
      return { texto: `[${tipo}]`, botaoPayload: null };
  }
}

export function extrairEventosWebhook(payload: unknown): { status: EventoStatus[]; mensagens: EventoMensagem[] } {
  const status: EventoStatus[] = [];
  const mensagens: EventoMensagem[] = [];
  const p = obj(payload);
  if (p.object !== "whatsapp_business_account") return { status, mensagens };

  for (const entry of arr(p.entry)) {
    for (const change of arr(obj(entry).changes)) {
      const ch = obj(change);
      if (ch.field !== "messages") continue;
      const value = obj(ch.value);
      const phoneNumberId = str(obj(value.metadata).phone_number_id);
      if (!phoneNumberId) continue;

      for (const s of arr(value.statuses)) {
        const so = obj(s);
        const st = str(so.status);
        const wamid = str(so.id);
        if (!wamid || !st || !["sent", "delivered", "read", "failed"].includes(st)) continue;
        const erro = obj(arr(so.errors)[0]);
        status.push({
          phoneNumberId,
          wamid,
          status: st as EventoStatus["status"],
          timestamp: paraData(so.timestamp),
          destinatario: str(so.recipient_id),
          erroCodigo: erro.code !== undefined ? String(erro.code) : null,
          erroDetalhe: str(obj(erro.error_data).details) ?? str(erro.title) ?? str(erro.message),
        });
      }

      for (const m of arr(value.messages)) {
        const mo = obj(m);
        const wamid = str(mo.id);
        const de = str(mo.from);
        if (!wamid || !de) continue;
        const { texto, botaoPayload } = extrairConteudo(mo);
        mensagens.push({
          phoneNumberId,
          wamid,
          de,
          timestamp: paraData(mo.timestamp),
          tipo: str(mo.type) ?? "desconhecido",
          texto,
          botaoPayload,
          contextoWamid: str(obj(mo.context).id),
        });
      }
    }
  }
  return { status, mensagens };
}

/** Códigos de falha de entrega que viram blacklist automaticamente. */
export function motivoOptoutPorErroEntrega(codigo: string | null): "botao_meta" | "numero_invalido" | null {
  if (codigo === "131050") return "botao_meta"; // usuário bloqueou mensagens de marketing
  if (codigo === "131026") return "numero_invalido"; // destinatário sem WhatsApp / indisponível
  return null;
}

// Primitivas criptográficas baseadas em Web Crypto (Deno e Node >= 20).

const encoder = new TextEncoder();

export function bytesParaHex(bytes: Uint8Array): string {
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

export async function sha256Hex(valor: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(valor));
  return bytesParaHex(new Uint8Array(digest));
}

export async function hmacSha256Hex(segredo: string, mensagem: string): Promise<string> {
  const chave = await crypto.subtle.importKey(
    "raw",
    encoder.encode(segredo),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const assinatura = await crypto.subtle.sign("HMAC", chave, encoder.encode(mensagem));
  return bytesParaHex(new Uint8Array(assinatura));
}

/**
 * Comparação em tempo constante para strings de qualquer tamanho.
 * Ambos os lados passam por SHA-256 antes do XOR byte a byte, então o tempo
 * não depende nem do conteúdo nem do tamanho das entradas.
 */
export async function comparacaoSegura(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

/**
 * Valida o header X-Hub-Signature-256 enviado pela Meta:
 * "sha256=" + HMAC-SHA256(corpo bruto, App Secret) em hexadecimal.
 */
export async function validarAssinaturaMeta(
  corpoBruto: string,
  cabecalho: string | null,
  appSecret: string,
): Promise<boolean> {
  if (!cabecalho || !appSecret) return false;
  const prefixo = "sha256=";
  if (!cabecalho.startsWith(prefixo)) return false;
  const recebida = cabecalho.slice(prefixo.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(recebida)) return false;
  const esperada = await hmacSha256Hex(appSecret, corpoBruto);
  return comparacaoSegura(recebida, esperada);
}

// ---------------------------------------------------------------------------
// API keys das organizações
//   formato: mob_<uuid da organização sem hífens>_<32 bytes aleatórios base64url>
//   No banco fica apenas o SHA-256 (hex) da chave completa.
// ---------------------------------------------------------------------------

const PREFIXO_CHAVE = "mob_";
const REGEX_CHAVE = /^mob_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/;

function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function uuidSemHifens(uuid: string): string {
  const limpo = uuid.toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(limpo)) throw new Error("UUID de organização inválido");
  return limpo;
}

function hifenizarUuid(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function gerarApiKey(organizacaoId: string): Promise<{ chave: string; hash: string }> {
  const aleatorio = new Uint8Array(32);
  crypto.getRandomValues(aleatorio);
  const chave = `${PREFIXO_CHAVE}${uuidSemHifens(organizacaoId)}_${base64Url(aleatorio)}`;
  return { chave, hash: await sha256Hex(chave) };
}

/** Extrai o id da organização embutido na chave (não valida o segredo). */
export function extrairOrganizacaoDaChave(chave: string | null | undefined): string | null {
  if (!chave) return null;
  const m = REGEX_CHAVE.exec(chave.trim());
  return m ? hifenizarUuid(m[1]) : null;
}

/** Hash fixo usado para manter o tempo de resposta quando a organização não existe. */
export const HASH_FICTICIO = "0".repeat(64);

export async function validarApiKey(chave: string, hashArmazenado: string): Promise<boolean> {
  const hash = await sha256Hex(chave.trim());
  return comparacaoSegura(hash, hashArmazenado.toLowerCase());
}

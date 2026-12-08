// Higienização de telefones celulares brasileiros no formato usado pela
// WhatsApp Cloud API: 55 + DDD (2 dígitos) + 9 dígitos, somente números.
// Ex.: "(65) 99999-1234" -> "5565999991234"

export const DDDS_VALIDOS: ReadonlySet<string> = new Set([
  "11", "12", "13", "14", "15", "16", "17", "18", "19",
  "21", "22", "24", "27", "28",
  "31", "32", "33", "34", "35", "37", "38",
  "41", "42", "43", "44", "45", "46", "47", "48", "49",
  "51", "53", "54", "55",
  "61", "62", "63", "64", "65", "66", "67", "68", "69",
  "71", "73", "74", "75", "77", "79",
  "81", "82", "83", "84", "85", "86", "87", "88", "89",
  "91", "92", "93", "94", "95", "96", "97", "98", "99",
]);

export type MotivoTelefoneInvalido =
  | "vazio"
  | "tamanho_invalido"
  | "ddd_invalido"
  | "telefone_fixo"
  | "formato_invalido"
  | "pais_nao_suportado";

export type ResultadoTelefone =
  | { ok: true; telefone: string }
  | { ok: false; motivo: MotivoTelefoneInvalido };

export function higienizarTelefoneBR(entrada: string | number | null | undefined): ResultadoTelefone {
  if (entrada === null || entrada === undefined) return { ok: false, motivo: "vazio" };
  const bruto = String(entrada).trim();
  const internacional = bruto.startsWith("+");
  let d = bruto.replace(/\D/g, "");
  if (!d) return { ok: false, motivo: "vazio" };

  // Prefixo internacional discado ("00 55 ...")
  if (d.startsWith("00")) d = d.slice(2);
  else if (!internacional && d.startsWith("0")) {
    // Prefixo de longa distância nacional: 0 + DDD (11/12 dígitos)
    // ou 0 + código de operadora (2) + DDD (13/14 dígitos)
    if (d.length === 13 || d.length === 14) d = d.slice(3);
    else d = d.slice(1);
  }

  let nacional: string;
  if (d.length === 12 || d.length === 13) {
    if (!d.startsWith("55")) return { ok: false, motivo: "pais_nao_suportado" };
    nacional = d.slice(2);
  } else if (d.length === 10 || d.length === 11) {
    if (internacional) return { ok: false, motivo: "pais_nao_suportado" };
    nacional = d;
  } else {
    return { ok: false, motivo: "tamanho_invalido" };
  }

  const ddd = nacional.slice(0, 2);
  let numero = nacional.slice(2);
  if (!DDDS_VALIDOS.has(ddd)) return { ok: false, motivo: "ddd_invalido" };

  if (numero.length === 8) {
    // Celular antigo sem o nono dígito (começa com 6-9); fixo começa com 2-5.
    if (/^[2-5]/.test(numero)) return { ok: false, motivo: "telefone_fixo" };
    if (!/^[6-9]/.test(numero)) return { ok: false, motivo: "formato_invalido" };
    numero = `9${numero}`;
  }

  if (!/^9\d{8}$/.test(numero)) return { ok: false, motivo: "formato_invalido" };
  return { ok: true, telefone: `55${ddd}${numero}` };
}

/**
 * A Meta pode reportar o wa_id brasileiro sem o nono dígito (12 dígitos) mesmo
 * quando enviamos para o número com 13. Retorna as variantes para localizar o lead.
 */
export function variantesWaIdBR(waId: string): string[] {
  const d = waId.replace(/\D/g, "");
  if (/^55\d{2}9\d{8}$/.test(d)) return [d, `${d.slice(0, 4)}${d.slice(5)}`];
  if (/^55\d{2}[6-9]\d{7}$/.test(d)) return [`${d.slice(0, 4)}9${d.slice(4)}`, d];
  return [d];
}

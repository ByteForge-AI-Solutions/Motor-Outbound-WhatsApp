// Detecção de pedidos de descadastro (opt-out) nas respostas dos leads.

export type MotivoOptout = "palavra_chave" | "botao_meta" | "manual" | "numero_invalido" | "agente_ia";

const PALAVRAS_SAIDA = ["sair", "parar", "stop", "cancelar", "remover"];
const FRASES_SAIDA = [
  "nao tenho interesse",
  "parar promocoes",
  "nao quero receber",
  "nao me mande mais",
  "nao envie mais",
];

// Mensagens curtas que contêm uma palavra de saída ("quero sair", "pode remover")
// são opt-out. Em mensagens longas a palavra sozinha é ambígua para escritórios
// de advocacia ("quero cancelar meu contrato com o banco"), então só frases
// explícitas contam.
const MAX_PALAVRAS_MENSAGEM_CURTA = 4;

export function normalizarTexto(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function ehTextoDeOptout(texto: string | null | undefined): boolean {
  if (!texto) return false;
  const n = normalizarTexto(texto);
  if (!n) return false;
  if (FRASES_SAIDA.some((f) => ` ${n} `.includes(` ${f} `))) return true;
  const palavras = n.split(" ");
  if (palavras.length > MAX_PALAVRAS_MENSAGEM_CURTA) return false;
  return palavras.some((p) => PALAVRAS_SAIDA.includes(p));
}

export interface MensagemParaOptout {
  tipo: string;
  texto: string | null;
  botaoPayload: string | null;
}

/** Retorna o motivo do opt-out ou null se a mensagem não for um pedido de saída. */
export function detectarOptout(msg: MensagemParaOptout): MotivoOptout | null {
  const ehBotao = msg.tipo === "button" || msg.tipo === "interactive";
  if (ehBotao) {
    if (ehTextoDeOptout(msg.botaoPayload) || ehTextoDeOptout(msg.texto)) return "botao_meta";
    return null;
  }
  return ehTextoDeOptout(msg.texto) ? "palavra_chave" : null;
}

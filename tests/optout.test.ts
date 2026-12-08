import { describe, expect, it } from "vitest";
import { detectarOptout, ehTextoDeOptout } from "@shared/optout.ts";

describe("detecção de opt-out", () => {
  it.each(["sair", "SAIR", "Parar", "stop", "Cancelar", "remover", "Não tenho interesse", "nao tenho interesse!", "quero sair", "pode remover meu número"])(
    "reconhece %s",
    (texto) => expect(ehTextoDeOptout(texto)).toBe(true),
  );

  it("reconhece a frase de desinteresse mesmo em mensagem longa", () => {
    expect(ehTextoDeOptout("Boa tarde, obrigado pelo contato mas não tenho interesse no momento")).toBe(true);
  });

  it.each([
    "Tenho interesse sim, pode me ligar",
    "Quero cancelar meu contrato com o banco, vocês podem ajudar?",
    "Como faço para sair dessa dívida com o INSS?",
    "Bom dia",
    "",
  ])("não trata como opt-out: %s", (texto) => expect(ehTextoDeOptout(texto)).toBe(false));

  it("classifica motivo por tipo de mensagem", () => {
    expect(detectarOptout({ tipo: "text", texto: "parar", botaoPayload: null })).toBe("palavra_chave");
    expect(detectarOptout({ tipo: "button", texto: "Parar promoções", botaoPayload: "Parar promoções" })).toBe("botao_meta");
    expect(detectarOptout({ tipo: "interactive", texto: "Não tenho interesse", botaoPayload: "btn_2" })).toBe("botao_meta");
    expect(detectarOptout({ tipo: "button", texto: "Quero saber mais", botaoPayload: "INTERESSE" })).toBeNull();
  });
});

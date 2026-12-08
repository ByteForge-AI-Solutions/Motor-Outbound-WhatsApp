import { describe, expect, it } from "vitest";
import { higienizarTelefoneBR, variantesWaIdBR } from "@shared/telefone.ts";

describe("higienizarTelefoneBR — formato 55 + DDD + 9 dígitos", () => {
  it.each([
    ["(65) 99999-1234", "5565999991234"],
    ["65 9 9999 1234", "5565999991234"],
    ["65999991234", "5565999991234"],
    ["+55 (65) 99999-1234", "5565999991234"],
    ["5565999991234", "5565999991234"],
    ["0055 65 99999-1234", "5565999991234"],
    ["065 99999-1234", "5565999991234"],
    ["0 15 65 99999-1234", "5565999991234"], // código de operadora
    ["11987654321", "5511987654321"],
    ["55 55 99123-4567", "5555991234567"], // DDD 55 (RS) com código do país
    ["55991234567", "5555991234567"], // DDD 55 sem código do país (11 dígitos)
  ])("normaliza %s", (entrada, esperado) => {
    expect(higienizarTelefoneBR(entrada)).toEqual({ ok: true, telefone: esperado });
  });

  it("aceita número em formato numérico", () => {
    expect(higienizarTelefoneBR(65999991234)).toEqual({ ok: true, telefone: "5565999991234" });
  });

  it("insere o nono dígito em celular antigo de 8 dígitos", () => {
    expect(higienizarTelefoneBR("(65) 8123-4567")).toEqual({ ok: true, telefone: "5565981234567" });
    expect(higienizarTelefoneBR("556581234567")).toEqual({ ok: true, telefone: "5565981234567" });
  });

  it("rejeita telefone fixo", () => {
    expect(higienizarTelefoneBR("(65) 3322-1100")).toEqual({ ok: false, motivo: "telefone_fixo" });
    expect(higienizarTelefoneBR("556533221100")).toEqual({ ok: false, motivo: "telefone_fixo" });
  });

  it("rejeita DDD inexistente", () => {
    expect(higienizarTelefoneBR("(20) 99999-1234")).toEqual({ ok: false, motivo: "ddd_invalido" });
    expect(higienizarTelefoneBR("(10) 99999-1234")).toEqual({ ok: false, motivo: "ddd_invalido" });
  });

  it("rejeita tamanhos inválidos e vazios", () => {
    expect(higienizarTelefoneBR("")).toEqual({ ok: false, motivo: "vazio" });
    expect(higienizarTelefoneBR(null)).toEqual({ ok: false, motivo: "vazio" });
    expect(higienizarTelefoneBR("abc")).toEqual({ ok: false, motivo: "vazio" });
    expect(higienizarTelefoneBR("9999-1234")).toEqual({ ok: false, motivo: "tamanho_invalido" });
    expect(higienizarTelefoneBR("55659999912345")).toEqual({ ok: false, motivo: "tamanho_invalido" });
  });

  it("rejeita números de outros países", () => {
    expect(higienizarTelefoneBR("+1 415 555 2671")).toEqual({ ok: false, motivo: "pais_nao_suportado" });
    expect(higienizarTelefoneBR("+351912345678")).toEqual({ ok: false, motivo: "pais_nao_suportado" });
  });

  it("rejeita celular de 9 dígitos que não começa com 9", () => {
    expect(higienizarTelefoneBR("65899991234")).toEqual({ ok: false, motivo: "formato_invalido" });
  });

  it("é idempotente", () => {
    const r = higienizarTelefoneBR("(65) 99999-1234");
    if (!r.ok) throw new Error("deveria ser válido");
    expect(higienizarTelefoneBR(r.telefone)).toEqual(r);
  });
});

describe("variantesWaIdBR", () => {
  it("gera a variante sem o nono dígito para wa_id de 13 dígitos", () => {
    expect(variantesWaIdBR("5565999991234")).toEqual(["5565999991234", "556599991234"]);
  });
  it("gera a variante com o nono dígito para wa_id de 12 dígitos", () => {
    expect(variantesWaIdBR("556599991234")).toEqual(["5565999991234", "556599991234"]);
  });
  it("mantém outros formatos intactos", () => {
    expect(variantesWaIdBR("14155552671")).toEqual(["14155552671"]);
  });
});

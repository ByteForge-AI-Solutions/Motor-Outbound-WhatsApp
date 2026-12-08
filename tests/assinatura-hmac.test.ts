import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  comparacaoSegura,
  extrairOrganizacaoDaChave,
  gerarApiKey,
  hmacSha256Hex,
  sha256Hex,
  validarApiKey,
  validarAssinaturaMeta,
} from "@shared/crypto.ts";

const SEGREDO = "app-secret-de-teste-0123456789abcdef";
const corpo = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [] }] });
const assinar = (b: string, s = SEGREDO) => `sha256=${createHmac("sha256", s).update(b, "utf8").digest("hex")}`;

describe("HMAC-SHA256 (X-Hub-Signature-256)", () => {
  it("hmacSha256Hex bate com a implementação do Node", async () => {
    expect(await hmacSha256Hex(SEGREDO, corpo)).toBe(createHmac("sha256", SEGREDO).update(corpo).digest("hex"));
  });

  it("aceita assinatura válida", async () => {
    expect(await validarAssinaturaMeta(corpo, assinar(corpo), SEGREDO)).toBe(true);
  });

  it("aceita hex em maiúsculas", async () => {
    const sig = assinar(corpo);
    expect(await validarAssinaturaMeta(corpo, `sha256=${sig.slice(7).toUpperCase()}`, SEGREDO)).toBe(true);
  });

  it("valida sobre o corpo bruto com acentos (UTF-8)", async () => {
    const b = JSON.stringify({ texto: "Não tenho interesse, obrigado — João" });
    expect(await validarAssinaturaMeta(b, assinar(b), SEGREDO)).toBe(true);
  });

  it("rejeita corpo adulterado", async () => {
    const sig = assinar(corpo);
    expect(await validarAssinaturaMeta(corpo.replace('"1"', '"2"'), sig, SEGREDO)).toBe(false);
  });

  it("rejeita segredo diferente", async () => {
    expect(await validarAssinaturaMeta(corpo, assinar(corpo, "outro-segredo"), SEGREDO)).toBe(false);
  });

  it("rejeita cabeçalho ausente, sem prefixo, truncado ou com outro algoritmo", async () => {
    const sig = assinar(corpo);
    expect(await validarAssinaturaMeta(corpo, null, SEGREDO)).toBe(false);
    expect(await validarAssinaturaMeta(corpo, sig.slice(7), SEGREDO)).toBe(false);
    expect(await validarAssinaturaMeta(corpo, sig.slice(0, -2), SEGREDO)).toBe(false);
    expect(await validarAssinaturaMeta(corpo, sig.replace("sha256=", "sha1="), SEGREDO)).toBe(false);
  });

  it("rejeita quando o app secret não está configurado", async () => {
    expect(await validarAssinaturaMeta(corpo, assinar(corpo, ""), "")).toBe(false);
  });
});

describe("comparacaoSegura", () => {
  it("compara igualdade de strings de tamanhos diferentes sem lançar erro", async () => {
    expect(await comparacaoSegura("abc", "abc")).toBe(true);
    expect(await comparacaoSegura("abc", "abd")).toBe(false);
    expect(await comparacaoSegura("abc", "abcd")).toBe(false);
    expect(await comparacaoSegura("", "")).toBe(true);
  });
});

describe("API key das organizações", () => {
  const orgId = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";

  it("gera chave no formato mob_<org>_<segredo> e guarda só o SHA-256", async () => {
    const { chave, hash } = await gerarApiKey(orgId);
    expect(chave).toMatch(/^mob_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/);
    expect(hash).toBe(await sha256Hex(chave));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gera chaves diferentes a cada chamada", async () => {
    const a = await gerarApiKey(orgId);
    const b = await gerarApiKey(orgId);
    expect(a.chave).not.toBe(b.chave);
  });

  it("extrai o id da organização da chave", async () => {
    const { chave } = await gerarApiKey(orgId);
    expect(extrairOrganizacaoDaChave(chave)).toBe(orgId);
    expect(extrairOrganizacaoDaChave("qualquer-coisa")).toBeNull();
    expect(extrairOrganizacaoDaChave(null)).toBeNull();
  });

  it("valida a chave contra o hash armazenado", async () => {
    const { chave, hash } = await gerarApiKey(orgId);
    expect(await validarApiKey(chave, hash)).toBe(true);
    expect(await validarApiKey(chave.slice(0, -1) + (chave.endsWith("A") ? "B" : "A"), hash)).toBe(false);
  });
});

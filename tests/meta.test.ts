import { describe, expect, it } from "vitest";
import {
  classificarErroMeta,
  ErroMapeamento,
  extrairEventosWebhook,
  montarPayloadTemplate,
  motivoOptoutPorErroEntrega,
} from "@shared/meta.ts";

const lead = {
  nome: "Maria  da Silva",
  telefone_e164: "5565999991234",
  empresa: "Padaria\nPão Bom",
  segmento: null,
  dados_extras: { cidade: "Cuiabá", valor: 1500 },
};

describe("montarPayloadTemplate", () => {
  it("monta o template com parâmetros de body e header na ordem", () => {
    const p = montarPayloadTemplate({
      telefone: lead.telefone_e164,
      templateNome: "prospeccao_v1",
      templateIdioma: "pt_BR",
      mapeamento: [
        "primeiro_nome",
        "empresa",
        "extras.cidade",
        { campo: "segmento", padrao: "seu segmento" },
        { campo: "fixo:Dr. Carlos", componente: "header" },
      ],
      lead,
    });
    expect(p).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5565999991234",
      type: "template",
      template: {
        name: "prospeccao_v1",
        language: { code: "pt_BR" },
        components: [
          { type: "header", parameters: [{ type: "text", text: "Dr. Carlos" }] },
          {
            type: "body",
            parameters: [
              { type: "text", text: "Maria" },
              { type: "text", text: "Padaria Pão Bom" },
              { type: "text", text: "Cuiabá" },
              { type: "text", text: "seu segmento" },
            ],
          },
        ],
      },
    });
  });

  it("omite components quando o template não tem variáveis", () => {
    const p = montarPayloadTemplate({ telefone: "5565999991234", templateNome: "t", templateIdioma: "pt_BR", mapeamento: [], lead });
    expect(p.template.components).toBeUndefined();
  });

  it("falha com variável vazia sem valor padrão", () => {
    expect(() =>
      montarPayloadTemplate({ telefone: "x", templateNome: "t", templateIdioma: "pt_BR", mapeamento: ["segmento"], lead }),
    ).toThrow(ErroMapeamento);
  });
});

describe("classificarErroMeta", () => {
  const e = (httpStatus: number, codigo: number | null) => ({ httpStatus, codigo, subcodigo: null, mensagem: "" });
  it("identifica rate limit (429 / 130429 / 131056)", () => {
    expect(classificarErroMeta(e(429, null))).toBe("rate_limit");
    expect(classificarErroMeta(e(400, 130429))).toBe("rate_limit");
    expect(classificarErroMeta(e(400, 131056))).toBe("rate_limit");
  });
  it("identifica problemas de campanha (token, template)", () => {
    expect(classificarErroMeta(e(401, 190))).toBe("campanha");
    expect(classificarErroMeta(e(404, 132001))).toBe("campanha");
    expect(classificarErroMeta(e(400, 132000))).toBe("campanha");
  });
  it("identifica erros transitórios", () => {
    expect(classificarErroMeta(e(0, null))).toBe("transitorio");
    expect(classificarErroMeta(e(503, null))).toBe("transitorio");
    expect(classificarErroMeta(e(500, 131000))).toBe("transitorio");
  });
  it("demais erros são do lead", () => {
    expect(classificarErroMeta(e(400, 131026))).toBe("lead");
    expect(classificarErroMeta(e(400, 100))).toBe("lead");
  });
});

describe("extrairEventosWebhook", () => {
  it("extrai status e mensagens de texto/botão", () => {
    const { status, mensagens } = extrairEventosWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "123" },
                statuses: [
                  { id: "wamid.1", status: "delivered", timestamp: "1733600000", recipient_id: "5565999991234" },
                  { id: "wamid.2", status: "failed", timestamp: "1733600001", errors: [{ code: 131026, title: "Undeliverable" }] },
                ],
                messages: [
                  { from: "556599991234", id: "wamid.in", timestamp: "1733600002", type: "text", text: { body: "Olá" }, context: { id: "wamid.1" } },
                  { from: "556599991234", id: "wamid.btn", timestamp: "1733600003", type: "button", button: { text: "Parar promoções", payload: "STOP" } },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(status).toHaveLength(2);
    expect(status[0]).toMatchObject({ phoneNumberId: "123", wamid: "wamid.1", status: "delivered" });
    expect(status[0].timestamp.toISOString()).toBe("2024-12-07T19:33:20.000Z");
    expect(status[1]).toMatchObject({ status: "failed", erroCodigo: "131026", erroDetalhe: "Undeliverable" });
    expect(mensagens[0]).toMatchObject({ texto: "Olá", contextoWamid: "wamid.1", tipo: "text" });
    expect(mensagens[1]).toMatchObject({ tipo: "button", texto: "Parar promoções", botaoPayload: "STOP" });
  });

  it("ignora payloads de outros objetos", () => {
    expect(extrairEventosWebhook({ object: "page", entry: [] })).toEqual({ status: [], mensagens: [] });
    expect(extrairEventosWebhook(null)).toEqual({ status: [], mensagens: [] });
  });

  it("mapeia falhas de entrega para blacklist", () => {
    expect(motivoOptoutPorErroEntrega("131050")).toBe("botao_meta");
    expect(motivoOptoutPorErroEntrega("131026")).toBe("numero_invalido");
    expect(motivoOptoutPorErroEntrega("131047")).toBeNull();
  });
});

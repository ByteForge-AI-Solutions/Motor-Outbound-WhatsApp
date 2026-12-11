import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { processarWebhook } from "../supabase/functions/webhook-whatsapp-meta/handler.ts";
import { montarPromptSistema } from "@shared/agente-ia.ts";
import { RepositorioMemoria } from "./helpers/repositorio-memoria";

const SECRET = "segredo-app-meta-teste-abcdef123456";
const PNID = "1111111111";
const AGORA = new Date("2026-12-10T15:00:00Z");
const TS = Math.floor(AGORA.getTime() / 1000) - 60; // mensagem de 1 minuto atrás

type Turno = {
  resposta: string;
  classificacao: "continuar" | "opt_out" | "encaminhar_crm";
  responsavel_tributario?: "sim" | "nao" | "indefinido";
  resumo_qualificacao?: string | null;
};

function respostaOpenAI(turno: Turno) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            tool_calls: [
              {
                type: "function",
                function: {
                  name: "registrar_turno",
                  arguments: JSON.stringify({ responsavel_tributario: "indefinido", resumo_qualificacao: null, ...turno }),
                },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function corpo(mensagens: Array<{ texto: string; id: string; ts?: number; tipo?: "text" | "button" }>) {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: PNID },
              messages: mensagens.map((m) =>
                m.tipo === "button"
                  ? { from: "5565999991234", id: m.id, timestamp: String(m.ts ?? TS), type: "button", button: { text: m.texto, payload: m.texto } }
                  : { from: "5565999991234", id: m.id, timestamp: String(m.ts ?? TS), type: "text", text: { body: m.texto } }
              ),
            },
          },
        ],
      },
    ],
  });
}

async function cenario(opcoes: {
  turno?: Turno;
  openaiStatus?: number;
  agenteAtivo?: boolean;
  openaiApiKey?: string | null;
  agora?: Date;
} = {}) {
  const repo = new RepositorioMemoria();
  const { org } = await repo.criarOrganizacao({
    nome: "Dias & Fernandes",
    whatsapp_phone_number_id: PNID,
    whatsapp_access_token: "token-meta",
    // Webhook numa Edge Function do Supabase e sem CRM_BASE_URL: agenda desligada (fluxo de encaminhamento).
    crm_webhook_url: "https://crmref.supabase.co/functions/v1/receber-lead-outbound",
    crm_webhook_token: "crm-token",
    agente_ia_ativo: opcoes.agenteAtivo ?? true,
    agente_ia_escritorio: "Dias & Fernandes Advogados",
  });
  const campanha = repo.adicionarCampanha(org.id, { nome: "Execução fiscal", template_nome: "execucao_fiscal_contato_v8" });
  const lead = repo.adicionarLead(campanha, {
    nome: "Maria Souza",
    telefone_e164: "5565999991234",
    empresa: "ACME Ltda",
    wamid: "wamid.primeiro",
    dados_extras: { tipo_caso: "tributario_execucao_fiscal", area_juridica: "tributario", cnpj_origem: "lista-dez" },
  });

  let wamidSeq = 0;
  const chamadas = { openai: [] as unknown[], meta: [] as unknown[], crm: [] as unknown[] };
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.startsWith("https://api.openai.com/")) {
      chamadas.openai.push(body);
      if (opcoes.openaiStatus && opcoes.openaiStatus !== 200) {
        return new Response(JSON.stringify({ error: { message: "indisponível" } }), { status: opcoes.openaiStatus });
      }
      return respostaOpenAI(opcoes.turno ?? { resposta: "Oi Maria, tudo bem?", classificacao: "continuar" });
    }
    if (url.startsWith("https://graph.facebook.com/")) {
      chamadas.meta.push(body);
      return new Response(JSON.stringify({ messages: [{ id: `wamid.out.${++wamidSeq}` }] }), { status: 200 });
    }
    chamadas.crm.push(body);
    return new Response("{}", { status: 200 });
  });

  const enviar = (c: string) =>
    processarWebhook(
      new Request("https://x/webhook-whatsapp-meta", {
        method: "POST",
        body: c,
        headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(c).digest("hex")}` },
      }),
      {
        repo,
        fetch: fetchFn as unknown as typeof fetch,
        verifyToken: "v",
        appSecret: SECRET,
        openaiApiKey: opcoes.openaiApiKey === null ? undefined : (opcoes.openaiApiKey ?? "sk-teste"),
        graphVersion: "v21.0",
        agora: () => opcoes.agora ?? AGORA,
      },
    );
  return { repo, org, lead, chamadas, enviar };
}

describe("agente Cláudia (OpenAI) no webhook", () => {
  it("responde dentro da janela com gpt-4o-mini via tool calling e grava no histórico", async () => {
    const { enviar, chamadas, repo, lead } = await cenario();
    const r = await enviar(corpo([{ texto: "Oi, do que se trata?", id: "wamid.in.1" }]));
    expect(r.status).toBe(200);
    expect((await r.json()).atendimentos_ia).toBe(1);

    expect(chamadas.openai).toHaveLength(1);
    const req = chamadas.openai[0] as {
      model: string;
      tool_choice: unknown;
      tools: Array<{ function: { name: string; strict: boolean } }>;
      messages: Array<{ role: string; content: string }>;
    };
    expect(req.model).toBe("gpt-4o-mini");
    expect(req.tool_choice).toEqual({ type: "function", function: { name: "registrar_turno" } });
    expect(req.tools[0].function).toMatchObject({ name: "registrar_turno", strict: true });
    expect(req.messages[0].role).toBe("system");
    expect(req.messages[0].content).toContain("Cláudia, atendente do escritório Dias & Fernandes Advogados");
    expect(req.messages.at(-1)).toEqual({ role: "user", content: "Oi, do que se trata?" });

    expect(chamadas.meta).toEqual([
      expect.objectContaining({ type: "text", to: "5565999991234", text: { body: "Oi Maria, tudo bem?", preview_url: false } }),
    ]);
    expect(repo.mensagens.map((m) => [m.direcao, m.autor, m.conteudo])).toEqual([
      ["entrada", "lead", "Oi, do que se trata?"],
      ["saida", "ia", "Oi Maria, tudo bem?"],
    ]);
    // Com o agente ativo, a primeira resposta não vai direto para o CRM.
    expect(chamadas.crm).toHaveLength(0);
    expect(lead.enviado_crm).toBe(false);
    expect(lead.ia_pausada).toBe(false);
  });

  it("opt_out classificado pela IA: despede-se, entra na blacklist e encerra a cadência", async () => {
    const { enviar, chamadas, repo, lead } = await cenario({
      turno: { resposta: "Tudo certo, Maria. Não vamos mais te incomodar. Bom dia!", classificacao: "opt_out" },
    });
    await enviar(corpo([{ texto: "Isso não me interessa, obrigado", id: "wamid.in.1" }]));

    expect(lead.status).toBe("bloqueado_optout");
    expect(lead.cadencia_encerrada_motivo).toBe("resposta");
    expect(repo.optouts).toEqual([{ organizacao_id: lead.organizacao_id, telefone_e164: lead.telefone_e164, motivo: "agente_ia" }]);
    expect(chamadas.meta).toHaveLength(1);
    expect(chamadas.crm).toHaveLength(0);

    // Depois do opt-out a IA não responde mais.
    await enviar(corpo([{ texto: "?", id: "wamid.in.2", ts: TS + 1 }]));
    expect(chamadas.openai).toHaveLength(1);
    expect(chamadas.meta).toHaveLength(1);
  });

  it("encaminhar_crm: envia histórico completo + resumo ao CRM e pausa a IA", async () => {
    const { enviar, chamadas, lead } = await cenario({
      turno: {
        resposta: "Perfeito, Maria! Um dos nossos advogados vai te chamar por aqui em breve para combinar o horário.",
        classificacao: "encaminhar_crm",
        responsavel_tributario: "sim",
        resumo_qualificacao: "Maria cuida do fiscal da ACME e quer falar sobre a execução fiscal.",
      },
    });
    await enviar(corpo([{ texto: "Sou eu que cuido do fiscal, quero conversar", id: "wamid.in.1" }]));

    expect(chamadas.crm).toHaveLength(1);
    expect(chamadas.crm[0]).toMatchObject({
      lead_id: lead.id,
      telefone: "5565999991234",
      empresa: "ACME Ltda",
      origem: "agente_ia",
      resumo_qualificacao: "Maria cuida do fiscal da ACME e quer falar sobre a execução fiscal.",
      primeira_resposta: "Sou eu que cuido do fiscal, quero conversar",
      // dados_extras do lead devolvidos integralmente (selo de área / tipo de caso no CRM).
      dados_extras: { tipo_caso: "tributario_execucao_fiscal", area_juridica: "tributario", cnpj_origem: "lista-dez" },
      historico: [
        expect.objectContaining({ direcao: "entrada", autor: "lead" }),
        expect.objectContaining({ direcao: "saida", autor: "ia" }),
      ],
    });
    expect(lead).toMatchObject({ enviado_crm: true, ia_pausada: true, ia_pausada_motivo: "encaminhado_crm" });

    // Advogado assumiu: novas mensagens não passam pela IA nem geram novo handoff.
    await enviar(corpo([{ texto: "Pode ser amanhã às 10h?", id: "wamid.in.2", ts: TS + 1 }]));
    expect(chamadas.openai).toHaveLength(1);
    expect(chamadas.crm).toHaveLength(1);
  });

  it("opt-out por palavra-chave não chama a OpenAI, mas responde com despedida", async () => {
    const { enviar, chamadas, repo } = await cenario();
    await enviar(corpo([{ texto: "parar", id: "wamid.in.1" }]));
    expect(chamadas.openai).toHaveLength(0);
    expect(repo.optouts[0].motivo).toBe("palavra_chave");
    expect((chamadas.meta[0] as { text: { body: string } }).text.body).toMatch(/^Tudo bem, Maria!/);
  });

  it("rajada de mensagens do mesmo lead gera uma única resposta, para a última", async () => {
    const { enviar, chamadas } = await cenario();
    await enviar(corpo([
      { texto: "Oi", id: "wamid.in.1", ts: TS - 2 },
      { texto: "Quem fala?", id: "wamid.in.2", ts: TS },
    ]));
    expect(chamadas.openai).toHaveLength(1);
    const msgs = (chamadas.openai[0] as { messages: Array<{ content: string }> }).messages;
    expect(msgs.slice(-2).map((m) => m.content)).toEqual(["Oi", "Quem fala?"]);
    expect(chamadas.meta).toHaveLength(1);
  });

  it("falha da OpenAI: não responde o lead e entrega a conversa ao CRM", async () => {
    const { enviar, chamadas, lead } = await cenario({ openaiStatus: 500 });
    await enviar(corpo([{ texto: "Oi", id: "wamid.in.1" }]));
    expect(chamadas.meta).toHaveLength(0);
    expect(chamadas.crm).toEqual([expect.objectContaining({ origem: "falha_agente_ia" })]);
    expect(lead).toMatchObject({ ia_pausada: true, enviado_crm: true });
  });

  it("mensagem fora da janela de 24h não é respondida pela IA e vai para o CRM", async () => {
    const { enviar, chamadas } = await cenario({ agora: new Date(AGORA.getTime() + 25 * 3600_000) });
    await enviar(corpo([{ texto: "Oi", id: "wamid.in.1" }]));
    expect(chamadas.openai).toHaveLength(0);
    expect(chamadas.meta).toHaveLength(0);
    expect(chamadas.crm).toEqual([expect.objectContaining({ origem: "resposta_lead" })]);
  });

  it.each([
    ["sem OPENAI_API_KEY", { openaiApiKey: null }],
    ["com o agente desligado na organização", { agenteAtivo: false }],
  ])("%s mantém o handoff direto ao CRM", async (_, opcoes) => {
    const { enviar, chamadas, lead } = await cenario(opcoes);
    await enviar(corpo([{ texto: "Tenho interesse", id: "wamid.in.1" }]));
    expect(chamadas.openai).toHaveLength(0);
    expect(chamadas.meta).toHaveLength(0);
    expect(chamadas.crm).toEqual([expect.objectContaining({ origem: "resposta_lead" })]);
    expect(lead.enviado_crm).toBe(true);
  });
});

describe("prompt da Cláudia", () => {
  it("define persona, objetivo, limites jurídicos e as três classificações", () => {
    const p = montarPromptSistema({
      nomeAgente: "Cláudia",
      escritorio: "Dias & Fernandes Advogados",
      lead: { nome: "Maria Souza", empresa: "ACME Ltda" },
    });
    expect(p).toContain("Você é Cláudia, atendente do escritório Dias & Fernandes Advogados");
    expect(p).toContain("Contato atual: Maria, da empresa ACME Ltda");
    expect(p).toMatch(/1 a 3 frases/);
    expect(p).toMatch(/Não emita parecer/);
    for (const c of ['"opt_out"', '"encaminhar_crm"', '"continuar"']) expect(p).toContain(c);
  });
});

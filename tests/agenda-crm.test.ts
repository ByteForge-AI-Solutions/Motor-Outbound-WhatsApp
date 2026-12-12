import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { processarWebhook } from "../supabase/functions/webhook-whatsapp-meta/handler.ts";
import {
  AVISO_ATENDIMENTO_WHATSAPP,
  FUSO_AGENTE,
  montarPromptSistema,
  perguntaSobreFormatoAtendimento,
  quandoDaReuniaoConfirmada,
  respostaFormatoAtendimento,
  respostaConfirmaReuniao,
  textoConfirmacaoReuniao,
} from "@shared/agente-ia.ts";
import {
  agendarReuniaoCrm,
  consultarHorariosCrm,
  montarPayloadAgendamento,
  resolverDestinoAgenda,
} from "@shared/crm-agenda.ts";
import type { LeadComCampanha } from "@shared/tipos.ts";
import { RepositorioMemoria } from "./helpers/repositorio-memoria";

const SECRET = "segredo-app-meta-teste-abcdef123456";
const PNID = "2222222222";
const TOKEN_CRM = "crm-token-0123456789abcdef0123456789abcdef";
const BASE_CRM = "https://sistema-advocacia-fernanda.vercel.app";
const AGORA = new Date("2026-12-10T15:00:00Z"); // quinta-feira, 12:00 no horário de Brasília
const TS = Math.floor(AGORA.getTime() / 1000) - 60;
const ADVOGADO_ID = "8f0e0a4c-1b7d-4c1e-9a77-0d5f2c1e9b10";
const EXTRAS = { tipo_caso: "tributario_execucao_fiscal", area_juridica: "tributario", campanha_nome: "Execução fiscal", origem_lista: "dez" };

const HORARIOS = [
  { inicio: "2026-12-11T09:00:00-03:00", data: "2026-12-11", hora: "09:00", exibicao: "sexta-feira, 11/12 às 09:00 (horário de Brasília)" },
  { inicio: "2026-12-11T14:00:00-03:00", data: "2026-12-11", hora: "14:00", exibicao: "sexta-feira, 11/12 às 14:00 (horário de Brasília)" },
  { inicio: "2026-12-14T08:00:00-03:00", data: "2026-12-14", hora: "08:00", exibicao: "segunda-feira, 14/12 às 08:00 (horário de Brasília)" },
  { inicio: "2026-12-14T15:00:00-03:00", data: "2026-12-14", hora: "15:00", exibicao: "segunda-feira, 14/12 às 15:00 (horário de Brasília)" },
].map((h) => ({ ...h, fim: h.inicio.replace(/T(\d{2})/, (_, x) => `T${String(Number(x) + 1).padStart(2, "0")}`), dia_semana: h.exibicao.split(",")[0] }));

const RESPOSTA_HORARIOS = {
  ok: true,
  fuso: "America/Sao_Paulo",
  advogado_id: ADVOGADO_ID,
  advogado_nome: "Dra. Fernanda Dias",
  area: "tributario",
  tipo_caso: "tributario_execucao_fiscal",
  total: HORARIOS.length,
  horarios: HORARIOS,
};

const RESPOSTA_AGENDAMENTO = {
  ok: true,
  duplicado: false,
  ficha_id: "f1",
  agenda_id: "a1",
  advogado_id: ADVOGADO_ID,
  advogado_nome: "Dra. Fernanda Dias",
  inicio: "2026-12-14T08:00:00-03:00",
  fim: "2026-12-14T09:00:00-03:00",
  exibicao: "segunda-feira, 14/12 às 08:00 (horário de Brasília)",
  link_reuniao: null,
};

type ChamadaFerramenta = { nome: string; args: Record<string, unknown> };

function respostaOpenAI(chamada: ChamadaFerramenta, id: string) {
  const args = chamada.nome === "registrar_turno"
    ? { responsavel_tributario: "sim", resumo_qualificacao: null, ...chamada.args }
    : chamada.args;
  return new Response(
    JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id, type: "function", function: { name: chamada.nome, arguments: JSON.stringify(args) } }],
        },
      }],
    }),
    { status: 200 },
  );
}

function corpo(texto: string, id: string, ts = TS) {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{
      changes: [{
        field: "messages",
        value: {
          metadata: { phone_number_id: PNID },
          messages: [{ from: "5565999991234", id, timestamp: String(ts), type: "text", text: { body: texto } }],
        },
      }],
    }],
  });
}

async function cenario(opcoes: {
  roteiro: ChamadaFerramenta[];
  horarios?: { status: number; corpo: unknown };
  agendamento?: { status: number; corpo: unknown };
}) {
  const repo = new RepositorioMemoria();
  const { org } = await repo.criarOrganizacao({
    nome: "Dias & Fernandes",
    whatsapp_phone_number_id: PNID,
    whatsapp_access_token: "token-meta",
    crm_webhook_url: "https://crmref.supabase.co/functions/v1/receber-lead-outbound",
    crm_webhook_token: TOKEN_CRM,
    agente_ia_ativo: true,
    agente_ia_escritorio: "Dias & Fernandes Advogados",
  });
  const campanha = repo.adicionarCampanha(org.id, { nome: "Execução fiscal", template_nome: "execucao_fiscal_contato_v8" });
  const lead = repo.adicionarLead(campanha, {
    nome: "Maria Souza",
    telefone_e164: "5565999991234",
    empresa: "ACME Ltda",
    wamid: "wamid.primeiro",
    dados_extras: EXTRAS,
  });

  const roteiro = [...opcoes.roteiro];
  let seq = 0;
  const chamadas = {
    openai: [] as Array<{ messages: Array<Record<string, unknown>>; tools: Array<{ function: { name: string } }>; tool_choice: unknown }>,
    meta: [] as Array<{ text: { body: string } }>,
    horarios: [] as Array<{ url: string; headers: Record<string, string> }>,
    agendar: [] as Array<{ body: Record<string, unknown>; headers: Record<string, string> }>,
    crm: [] as Array<Record<string, unknown>>,
  };
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (url.startsWith("https://api.openai.com/")) {
      chamadas.openai.push(JSON.parse(String(init.body)));
      const proxima = roteiro.shift();
      if (!proxima) throw new Error("roteiro da OpenAI esgotado");
      return respostaOpenAI(proxima, `call_${++seq}`);
    }
    if (url.startsWith("https://graph.facebook.com/")) {
      chamadas.meta.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ messages: [{ id: `wamid.out.${++seq}` }] }), { status: 200 });
    }
    if (url.startsWith(`${BASE_CRM}/api/outbound/horarios-disponiveis`)) {
      chamadas.horarios.push({ url, headers });
      const r = opcoes.horarios ?? { status: 200, corpo: RESPOSTA_HORARIOS };
      return new Response(JSON.stringify(r.corpo), { status: r.status });
    }
    if (url === `${BASE_CRM}/api/outbound/agendar-reuniao`) {
      chamadas.agendar.push({ body: JSON.parse(String(init.body)), headers });
      const r = opcoes.agendamento ?? { status: 201, corpo: RESPOSTA_AGENDAMENTO };
      return new Response(JSON.stringify(r.corpo), { status: r.status });
    }
    chamadas.crm.push(JSON.parse(String(init.body)));
    return new Response("{}", { status: 200 });
  });

  const enviar = (texto: string, id: string, ts = TS) => {
    const c = corpo(texto, id, ts);
    return processarWebhook(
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
        openaiApiKey: "sk-teste",
        crmBaseUrl: BASE_CRM,
        graphVersion: "v21.0",
        agora: () => AGORA,
      },
    );
  };
  return { repo, lead, chamadas, enviar };
}

describe("resolverDestinoAgenda", () => {
  it("usa CRM_BASE_URL quando o webhook está numa Edge Function do Supabase", () => {
    expect(resolverDestinoAgenda(
      { crm_webhook_url: "https://abc.supabase.co/functions/v1/receber-lead-outbound", crm_webhook_token: "t" },
      `${BASE_CRM}/`,
    )).toEqual({ base: BASE_CRM, token: "t" });
  });
  it("deriva a base da origem do crm_webhook_url quando o CRM serve o webhook", () => {
    expect(resolverDestinoAgenda(
      { crm_webhook_url: `${BASE_CRM}/api/outbound/receber-lead`, crm_webhook_token: "t" },
      "https://outro.exemplo.com",
    )).toEqual({ base: BASE_CRM, token: "t" });
  });
  it("fica desligada sem token, sem base resolvível ou com URL não-https", () => {
    expect(resolverDestinoAgenda({ crm_webhook_url: `${BASE_CRM}/x`, crm_webhook_token: null }, BASE_CRM)).toBeNull();
    expect(resolverDestinoAgenda({ crm_webhook_url: "https://abc.supabase.co/functions/v1/x", crm_webhook_token: "t" })).toBeNull();
    expect(resolverDestinoAgenda({ crm_webhook_url: null, crm_webhook_token: "t" }, "http://inseguro.com")).toBeNull();
  });
});

describe("helper das rotas de agenda do CRM", () => {
  const destino = { base: BASE_CRM, token: TOKEN_CRM };

  it("GET horarios-disponiveis com token, área e telefone", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(RESPOSTA_HORARIOS), { status: 200 }));
    const r = await consultarHorariosCrm(fetchFn as unknown as typeof fetch, destino, {
      area_caso: "tributario_execucao_fiscal",
      telefone: "5565999991234",
    });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE_CRM}/api/outbound/horarios-disponiveis?area_caso=tributario_execucao_fiscal&telefone=5565999991234`);
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ "x-outbound-webhook-token": TOKEN_CRM });
    expect(r.ok && r.dados.horarios[0].exibicao).toBe("sexta-feira, 11/12 às 09:00 (horário de Brasília)");
    expect(r.ok && r.dados.advogado_nome).toBe("Dra. Fernanda Dias");
  });

  it("POST agendar-reuniao repassa dados_extras integralmente; 409 vira falha com motivo", async () => {
    const lead = {
      id: "lead-1", nome: "Maria", telefone_e164: "5565999991234", empresa: "ACME", dados_extras: EXTRAS,
    } as unknown as LeadComCampanha;
    const payload = montarPayloadAgendamento({ lead, dataHoraInicio: "2026-12-14T08:00:00-03:00", resumoConversa: "Resumo" });
    expect(payload).toEqual({
      lead_id: "lead-1",
      telefone: "5565999991234",
      nome: "Maria",
      empresa: "ACME",
      data_hora_inicio: "2026-12-14T08:00:00-03:00",
      resumo_conversa: "Resumo",
      dados_extras: EXTRAS,
      link_reuniao: "",
      area_caso: "tributario_execucao_fiscal",
    });
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ ok: false, motivo: "ocupado", mensagem: "O horário acabou de ser ocupado." }), { status: 409 })
    );
    const r = await agendarReuniaoCrm(fetchFn as unknown as typeof fetch, destino, payload);
    expect(r).toEqual({ ok: false, status: 409, motivo: "ocupado", mensagem: "O horário acabou de ser ocupado." });
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).dados_extras).toEqual(EXTRAS);
    expect((init.headers as Record<string, string>)["x-outbound-webhook-token"]).toBe(TOKEN_CRM);
  });
});

describe("Cláudia agenda a reunião com o advogado", () => {
  it("lead confirma que é o responsável: consulta horários reais e oferece opções, sem encerrar", async () => {
    const oferta = "Ótimo, Maria! Tenho sexta-feira, 11/12 às 09:00 ou às 14:00, ou segunda-feira, 14/12 às 08:00 (horário de Brasília). Qual fica melhor?";
    const { enviar, chamadas, lead } = await cenario({
      roteiro: [
        { nome: "consultar_horarios_disponiveis", args: { a_partir_de: null, turno: null } },
        { nome: "registrar_turno", args: { resposta: oferta, classificacao: "continuar" } },
      ],
    });
    await enviar("Sou eu que cuido do fiscal da empresa", "wamid.in.1");

    const primeira = chamadas.openai[0];
    expect(primeira.tool_choice).toBe("required");
    expect(primeira.tools.map((t) => t.function.name)).toEqual([
      "registrar_turno",
      "consultar_horarios_disponiveis",
      "agendar_reuniao_advogado",
    ]);
    expect(String(primeira.messages[0].content)).toContain("Agora: quinta-feira, 10/12/2026, 12:00 (horário de Brasília)");

    expect(chamadas.horarios).toHaveLength(1);
    expect(chamadas.horarios[0].url).toBe(
      `${BASE_CRM}/api/outbound/horarios-disponiveis?area_caso=tributario_execucao_fiscal&telefone=5565999991234&dias=5&por_dia=4`,
    );
    expect(chamadas.horarios[0].headers["x-outbound-webhook-token"]).toBe(TOKEN_CRM);

    // O resultado da consulta volta ao modelo como mensagem de ferramenta.
    const segunda = chamadas.openai[1].messages;
    const resultado = segunda.at(-1)!;
    expect(resultado).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(JSON.parse(String(resultado.content)).horarios[0]).toEqual({
      inicio: "2026-12-11T09:00:00-03:00",
      exibicao: "sexta-feira, 11/12 às 09:00 (horário de Brasília)",
    });

    expect(chamadas.meta.map((m) => m.text.body)).toEqual([oferta]);
    expect(chamadas.crm).toHaveLength(0);
    expect(lead).toMatchObject({ ia_pausada: false, enviado_crm: false });
  });

  it("pedido de outro dia/turno filtra os horários reais", async () => {
    const { enviar, chamadas } = await cenario({
      roteiro: [
        { nome: "consultar_horarios_disponiveis", args: { a_partir_de: "2026-12-14", turno: "tarde" } },
        { nome: "registrar_turno", args: { resposta: "Na segunda tenho às 15:00. Pode ser?", classificacao: "continuar" } },
      ],
    });
    await enviar("Prefiro segunda à tarde", "wamid.in.1");
    expect(chamadas.horarios[0].url).toContain("dias=10&por_dia=12");
    const resultado = JSON.parse(String(chamadas.openai[1].messages.at(-1)!.content));
    expect(resultado.encontrou_no_periodo_pedido).toBe(true);
    expect(resultado.horarios).toEqual([
      { inicio: "2026-12-14T15:00:00-03:00", exibicao: "segunda-feira, 14/12 às 15:00 (horário de Brasília)" },
    ]);
  });

  it("lead escolhe o horário: agenda no CRM, confirma com dia, hora e advogado e pausa a IA", async () => {
    const confirmacao = "Prontinho, Maria! Sua reunião com a Dra. Fernanda Dias ficou para segunda-feira, 14/12 às 08:00 (horário de Brasília).";
    const { enviar, chamadas, lead } = await cenario({
      roteiro: [
        { nome: "consultar_horarios_disponiveis", args: { a_partir_de: "2026-12-14", turno: null } },
        {
          nome: "agendar_reuniao_advogado",
          args: { data_hora_inicio: "2026-12-14T08:00:00-03:00", resumo_conversa: "Maria cuida do fiscal da ACME." },
        },
        {
          nome: "registrar_turno",
          args: { resposta: confirmacao, classificacao: "reuniao_agendada", resumo_qualificacao: "Maria cuida do fiscal da ACME." },
        },
      ],
    });
    await enviar("Segunda às 8h está ótimo", "wamid.in.1");

    expect(chamadas.agendar).toHaveLength(1);
    expect(chamadas.agendar[0].headers["x-outbound-webhook-token"]).toBe(TOKEN_CRM);
    expect(chamadas.agendar[0].body).toEqual({
      lead_id: lead.id,
      telefone: "5565999991234",
      nome: "Maria Souza",
      empresa: "ACME Ltda",
      data_hora_inicio: "2026-12-14T08:00:00-03:00",
      resumo_conversa: "Maria cuida do fiscal da ACME.",
      dados_extras: EXTRAS,
      link_reuniao: "",
      area_caso: "tributario_execucao_fiscal",
      advogado_id: ADVOGADO_ID,
    });

    // O aviso de atendimento pelo WhatsApp, sem link, é acrescentado à confirmação do modelo.
    expect(chamadas.meta.map((m) => m.text.body)).toEqual([`${confirmacao} ${AVISO_ATENDIMENTO_WHATSAPP}`]);
    expect(lead).toMatchObject({ ia_pausada: true, ia_pausada_motivo: "reuniao_agendada", enviado_crm: true });
    // Histórico + resumo também vão ao receber-lead-outbound, com dados_extras integrais.
    expect(chamadas.crm).toEqual([
      expect.objectContaining({ origem: "agente_ia", dados_extras: EXTRAS, resumo_qualificacao: "Maria cuida do fiscal da ACME." }),
    ]);

    // Depois de agendada, novas mensagens não passam pela IA.
    await enviar("Obrigada!", "wamid.in.2");
    expect(chamadas.openai).toHaveLength(3);
  });

  it("resposta do modelo sem os dados do CRM é trocada pela confirmação padrão", async () => {
    const { enviar, chamadas } = await cenario({
      roteiro: [
        { nome: "agendar_reuniao_advogado", args: { data_hora_inicio: "2026-12-14T08:00:00-03:00", resumo_conversa: "" } },
        { nome: "registrar_turno", args: { resposta: "Agendado, até lá!", classificacao: "reuniao_agendada" } },
      ],
    });
    await enviar("Pode marcar segunda 8h", "wamid.in.1");
    expect(chamadas.agendar[0].body).not.toHaveProperty("advogado_id");
    expect(chamadas.meta.map((m) => m.text.body)).toEqual([
      "Perfeito, Maria! Sua reunião com Dra. Fernanda Dias está agendada para segunda-feira, 14/12 às 08:00 (horário de Brasília). " +
      "No horário agendado, o próprio advogado vai entrar em contato com você pelo WhatsApp, possivelmente de outro número. " +
      "Não é preciso acessar nenhum link. Até lá!",
    ]);
  });

  it("confirmação do modelo que pressupõe o número da Cláudia é trocada pela padrão", async () => {
    const confirmacao = "Agendado, Maria! Segunda-feira, 14/12 às 08:00 (horário de Brasília) com a Dra. Fernanda Dias. " +
      "Ela mesma vai te chamar aqui pelo WhatsApp nesse horário, sem precisar de nenhum link.";
    const { enviar, chamadas } = await cenario({
      roteiro: [
        { nome: "agendar_reuniao_advogado", args: { data_hora_inicio: "2026-12-14T08:00:00-03:00", resumo_conversa: "" } },
        { nome: "registrar_turno", args: { resposta: confirmacao, classificacao: "reuniao_agendada" } },
      ],
    });
    await enviar("Pode marcar segunda 8h", "wamid.in.1");
    const enviado = chamadas.meta[0].text.body;
    expect(enviado).not.toContain("aqui");
    expect(enviado).toBe(
      "Perfeito, Maria! Sua reunião com Dra. Fernanda Dias está agendada para segunda-feira, 14/12 às 08:00 (horário de Brasília). " +
        `${AVISO_ATENDIMENTO_WHATSAPP} Até lá!`,
    );
  });

  it("link de videoconferência em dados_extras não chega à reunião (link_reuniao vazio no topo)", async () => {
    const { enviar, chamadas, repo, lead } = await cenario({
      roteiro: [
        { nome: "agendar_reuniao_advogado", args: { data_hora_inicio: "2026-12-14T08:00:00-03:00", resumo_conversa: "" } },
        { nome: "registrar_turno", args: { resposta: "ok", classificacao: "reuniao_agendada" } },
      ],
    });
    const extras = { ...EXTRAS, link_reuniao: "https://meet.google.com/abc-defg-hij" };
    repo.leads.find((l) => l.id === lead.id)!.dados_extras = extras;
    await enviar("Pode marcar segunda 8h", "wamid.in.1");
    // dados_extras seguem integrais, mas o campo do topo anula o link no CRM.
    expect(chamadas.agendar[0].body).toMatchObject({ link_reuniao: "", dados_extras: extras });
  });

  it("confirmação do modelo com link ou outro canal é trocada pela padrão (sem link)", async () => {
    const { enviar, chamadas } = await cenario({
      agendamento: { status: 201, corpo: { ...RESPOSTA_AGENDAMENTO, link_reuniao: "https://meet.exemplo.com/abc" } },
      roteiro: [
        { nome: "agendar_reuniao_advogado", args: { data_hora_inicio: "2026-12-14T08:00:00-03:00", resumo_conversa: "" } },
        {
          nome: "registrar_turno",
          args: {
            resposta: "Agendado para 14/12 às 08:00 com a Dra. Fernanda. Entre pelo link https://meet.exemplo.com/abc",
            classificacao: "reuniao_agendada",
          },
        },
      ],
    });
    await enviar("Pode marcar segunda 8h", "wamid.in.1");
    // O link do CRM não chega ao modelo nem ao lead.
    expect(String(chamadas.openai[1].messages.at(-1)!.content)).not.toContain("meet.exemplo.com");
    const enviado = chamadas.meta[0].text.body;
    expect(enviado).not.toContain("https://");
    expect(enviado).toContain(AVISO_ATENDIMENTO_WHATSAPP);
  });

  it("horário ocupado (409): avisa o modelo, que oferece outras opções sem pausar a IA", async () => {
    const { enviar, chamadas, lead } = await cenario({
      agendamento: { status: 409, corpo: { ok: false, motivo: "ocupado", mensagem: "O horário acabou de ser ocupado." } },
      roteiro: [
        { nome: "agendar_reuniao_advogado", args: { data_hora_inicio: "2026-12-14T08:00:00-03:00", resumo_conversa: "x" } },
        { nome: "registrar_turno", args: { resposta: "Esse horário acabou de ser preenchido. Pode ser às 15:00?", classificacao: "continuar" } },
      ],
    });
    await enviar("Segunda 8h", "wamid.in.1");
    const resultado = JSON.parse(String(chamadas.openai[1].messages.at(-1)!.content));
    expect(resultado).toMatchObject({ ok: false, motivo: "ocupado" });
    expect(resultado.instrucao).toContain("consultar_horarios_disponiveis");
    expect(chamadas.meta).toHaveLength(1);
    expect(lead).toMatchObject({ ia_pausada: false, enviado_crm: false });
  });

  it("reuniao_agendada sem agendamento real não confirma nada ao lead", async () => {
    const { enviar, chamadas, lead } = await cenario({
      roteiro: [{ nome: "registrar_turno", args: { resposta: "Agendado para segunda às 8h!", classificacao: "reuniao_agendada" } }],
    });
    await enviar("Segunda 8h", "wamid.in.1");
    expect(chamadas.agendar).toHaveLength(0);
    expect(chamadas.meta).toHaveLength(0);
    expect(chamadas.crm).toEqual([expect.objectContaining({ origem: "falha_agente_ia" })]);
    expect(lead).toMatchObject({ ia_pausada: true, ia_pausada_motivo: "falha_agente_ia" });
  });

  it("agenda fora do ar: o modelo recebe o erro e encaminha ao CRM", async () => {
    const { enviar, chamadas, lead } = await cenario({
      horarios: { status: 504, corpo: { ok: false, motivo: "indisponivel_temporario", mensagem: "A agenda do CRM não respondeu." } },
      roteiro: [
        { nome: "consultar_horarios_disponiveis", args: { a_partir_de: null, turno: null } },
        {
          nome: "registrar_turno",
          args: { resposta: "Um dos advogados vai te chamar por aqui em breve.", classificacao: "encaminhar_crm", resumo_qualificacao: "r" },
        },
      ],
    });
    await enviar("Sou eu sim", "wamid.in.1");
    expect(JSON.parse(String(chamadas.openai[1].messages.at(-1)!.content))).toMatchObject({ ok: false });
    expect(chamadas.crm).toEqual([expect.objectContaining({ origem: "agente_ia", dados_extras: EXTRAS })]);
    expect(lead).toMatchObject({ ia_pausada: true, ia_pausada_motivo: "encaminhado_crm" });
  });

  it("recusa continua indo para opt-out", async () => {
    const { enviar, repo, chamadas } = await cenario({
      roteiro: [{ nome: "registrar_turno", args: { resposta: "Tudo bem, obrigada!", classificacao: "opt_out" } }],
    });
    await enviar("Isso não é comigo, obrigado", "wamid.in.1");
    expect(repo.optouts[0].motivo).toBe("agente_ia");
    expect(chamadas.horarios).toHaveLength(0);
    expect(chamadas.agendar).toHaveLength(0);
  });
});

describe("dúvida sobre o atendimento depois da reunião agendada", () => {
  async function agendado() {
    const c = await cenario({
      roteiro: [
        { nome: "agendar_reuniao_advogado", args: { data_hora_inicio: "2026-12-14T08:00:00-03:00", resumo_conversa: "r" } },
        { nome: "registrar_turno", args: { resposta: "ok", classificacao: "reuniao_agendada", resumo_qualificacao: "r" } },
      ],
    });
    await c.enviar("Pode marcar segunda 8h", "wamid.in.1");
    expect(c.lead).toMatchObject({ ia_pausada: true, ia_pausada_motivo: "reuniao_agendada" });
    return c;
  }
  const RESPOSTA_ESPERADA = "Oi, Maria! O atendimento vai ser pelo WhatsApp: no horário agendado (segunda-feira, 14/12 às 08:00, " +
    "horário de Brasília), o próprio advogado vai entrar em contato com você, possivelmente de outro número. " +
    "Não é preciso acessar nenhum link, é só ficar atento às mensagens.";

  it("responde com a IA pausada, sem OpenAI, sem nova consulta/agendamento e sem novo handoff", async () => {
    const { enviar, chamadas, lead } = await agendado();
    const antes = { openai: chamadas.openai.length, agendar: chamadas.agendar.length, crm: chamadas.crm.length };

    await enviar("Como vai ser a reunião? Vou receber algum link?", "wamid.in.2", TS + 5);

    expect(chamadas.meta.at(-1)!.text.body).toBe(RESPOSTA_ESPERADA);
    expect(chamadas.meta).toHaveLength(2);
    expect(chamadas.openai).toHaveLength(antes.openai);
    expect(chamadas.horarios).toHaveLength(0);
    expect(chamadas.agendar).toHaveLength(antes.agendar);
    expect(chamadas.crm).toHaveLength(antes.crm);
    // Continua pausada pelo agendamento.
    expect(lead).toMatchObject({ ia_pausada: true, ia_pausada_motivo: "reuniao_agendada", enviado_crm: true });

    // Pedido de outro horário com a IA pausada não reagenda nem recebe resposta automática.
    await enviar("Na verdade quero mudar para terça às 10h", "wamid.in.3", TS + 10);
    expect(chamadas.meta).toHaveLength(2);
    expect(chamadas.agendar).toHaveLength(antes.agendar);
    expect(chamadas.openai).toHaveLength(antes.openai);
  });

  it("reunião confirmada antes da padronização (horário de Cuiabá): responde no horário de Brasília, sem deslocar", async () => {
    const { enviar, chamadas, repo, lead } = await agendado();
    // Confirmação antiga, já gravada: 08:00 em UTC-4 = 09:00 de Brasília (mesmo instante na agenda do CRM).
    await repo.registrarSaida({
      organizacaoId: lead.organizacao_id,
      leadId: lead.id,
      campanhaId: lead.campanha_id,
      conteudo: `Perfeito, Maria! Sua reunião com Dra. Fernanda Dias está agendada para segunda-feira, 14/12 às 08:00 (horário de Cuiabá). ${AVISO_ATENDIMENTO_WHATSAPP} Até lá!`,
      wamid: "wamid.ia.antiga",
      autor: "ia",
    });
    await enviar("Como vai ser a reunião?", "wamid.in.2", TS + 5);
    const resposta = chamadas.meta.at(-1)!.text.body;
    expect(resposta).toContain("(segunda-feira, 14/12 às 09:00, horário de Brasília)");
    expect(resposta).not.toMatch(/cuiab/i);
  });

  it("reentrega da mesma mensagem pela Meta não gera segunda resposta", async () => {
    const { enviar, chamadas } = await agendado();
    await enviar("Vai ser por vídeo?", "wamid.in.2", TS + 5);
    await enviar("Vai ser por vídeo?", "wamid.in.2", TS + 5);
    expect(chamadas.meta).toHaveLength(2);
  });

  it("mensagens que não perguntam sobre o atendimento ficam para o advogado", async () => {
    const { enviar, chamadas } = await agendado();
    await enviar("Obrigada!", "wamid.in.2", TS + 5);
    await enviar("Preciso levar documentos?", "wamid.in.3", TS + 10);
    expect(chamadas.meta).toHaveLength(1);
  });

  it("não interfere quando o advogado/equipe já assumiu a conversa", async () => {
    const { enviar, chamadas, repo, lead } = await agendado();
    await repo.registrarSaida({
      organizacaoId: lead.organizacao_id,
      leadId: lead.id,
      campanhaId: lead.campanha_id,
      conteudo: "Oi Maria, aqui é a Fernanda.",
      wamid: "wamid.op.1",
      autor: "operador",
    });
    await enviar("Como vai ser o atendimento?", "wamid.in.2", TS + 5);
    expect(chamadas.meta).toHaveLength(1);
  });

  it("só vale para pausa por reunião agendada (encaminhado ao CRM não recebe resposta)", async () => {
    const c = await cenario({
      roteiro: [{ nome: "registrar_turno", args: { resposta: "Um advogado vai te chamar.", classificacao: "encaminhar_crm", resumo_qualificacao: "r" } }],
    });
    await c.enviar("Sou eu", "wamid.in.1");
    expect(c.lead.ia_pausada_motivo).toBe("encaminhado_crm");
    await c.enviar("Como vai ser a conversa?", "wamid.in.2", TS + 5);
    expect(c.chamadas.meta).toHaveLength(1);
  });

  it("opt-out depois do agendamento continua com a despedida e sem resposta informativa", async () => {
    const { enviar, chamadas, repo } = await agendado();
    await enviar("parar", "wamid.in.2", TS + 5);
    expect(repo.optouts.at(-1)!.motivo).toBe("palavra_chave");
    expect(chamadas.meta.map((m) => m.text.body).some((t) => t.startsWith("Oi, Maria! O atendimento"))).toBe(false);
  });
});

describe("regras da confirmação e da dúvida pós-agendamento", () => {
  const r = { exibicao: "segunda-feira, 14/12 às 08:00 (horário de Brasília)", advogado_nome: "Dra. Fernanda Dias" };

  it.each([
    "Como vai ser a reunião?",
    "como funciona o atendimento",
    "Vai ser por vídeo?",
    "É presencial?",
    "Tem link?",
    "Vou receber o link da reunião?",
    "Preciso ir ao escritório?",
    "Ele vai me ligar?",
    "vai ser pelo whatsapp mesmo?",
    "De que forma vai ser feita a conversa?",
  ])("detecta dúvida sobre o formato: %s", (t) => expect(perguntaSobreFormatoAtendimento(t)).toBe(true));

  it.each([
    "Obrigada!",
    "Ok, combinado",
    "Preciso levar documentos?",
    "Quero mudar para terça às 10h",
    "Qual o valor da consulta?",
    "Pode ser às 9 em vez de 8?",
  ])("ignora o que não é sobre o formato: %s", (t) => expect(perguntaSobreFormatoAtendimento(t)).toBe(false));

  it("extrai dia e hora da confirmação enviada, no horário de Brasília", () => {
    expect(quandoDaReuniaoConfirmada(`Perfeito! Agendada para ${r.exibicao}.`)).toBe("segunda-feira, 14/12 às 08:00");
    expect(quandoDaReuniaoConfirmada("Agendado para 14/12 às 8h (horário de Brasília) com a Dra. Fernanda")).toBe("14/12 às 08:00");
    expect(quandoDaReuniaoConfirmada("Agendado para 14/12 às 8h30, horário de Brasilia")).toBe("14/12 às 08:30");
    expect(quandoDaReuniaoConfirmada("Agendado, até lá!")).toBeNull();
  });

  it("confirmação antiga (UTC-4, antes da padronização) vira horário de Brasília sem deslocar o instante", () => {
    const enviada = "2026-12-10T15:05:00Z";
    // 08:00 em UTC-4 = 12:00 UTC = 09:00 de Brasília (mesmo instante gravado no CRM).
    expect(quandoDaReuniaoConfirmada("Perfeito! Agendada para segunda-feira, 14/12 às 08:00 (horário de Cuiabá).", enviada))
      .toBe("segunda-feira, 14/12 às 09:00");
    expect(quandoDaReuniaoConfirmada("Agendado para 14/12 às 8h com a Dra. Fernanda", enviada)).toBe("14/12 às 09:00");
    // Virada do dia: 23:30 em UTC-4 já é 00:30 de terça em Brasília.
    expect(quandoDaReuniaoConfirmada("Agendada para segunda-feira, 14/12 às 23:30 (horário de Cuiabá).", enviada))
      .toBe("terça-feira, 15/12 às 00:30");
    // Virada do ano: reunião de 31/12 às 23:00 marcada em dezembro; 04/01 marcada em dezembro é do ano seguinte.
    expect(quandoDaReuniaoConfirmada("Quinta-feira, 31/12 às 23:00 (horário de Cuiabá)", enviada)).toBe("sexta-feira, 01/01 às 00:00");
    expect(quandoDaReuniaoConfirmada("segunda-feira, 04/01 às 10:00 (horário de Cuiabá)", enviada)).toBe("segunda-feira, 04/01 às 11:00");
    const resposta = respostaFormatoAtendimento("Maria", quandoDaReuniaoConfirmada("14/12 às 08:00 (horário de Cuiabá)", enviada));
    expect(resposta).toContain("(14/12 às 09:00, horário de Brasília)");
    expect(resposta).not.toMatch(/cuiab/i);
  });

  it("toda confirmação final traz o aviso fixo, sem link e sem pressupor o número da Cláudia", () => {
    for (const modelo of [
      null,
      "Agendado!",
      "Combinado! Segunda, 14/12 às 8h com a Dra. Fernanda.",
      "Combinado! Segunda, 14/12 às 8h (horário de Brasília) com a Dra. Fernanda.",
      "Combinado! Segunda, 14/12 às 8h (horário de Cuiabá) com a Dra. Fernanda.",
      "14/12 às 08:00 com Fernanda, link: https://x.y",
      "Combinado! 14/12 às 08:00 com a Dra. Fernanda, ela te chama por aqui.",
      "Combinado! 14/12 às 08:00 com a Dra. Fernanda, ela te liga neste número.",
    ]) {
      const t = textoConfirmacaoReuniao("Maria Souza", r, modelo);
      expect(t).toContain(AVISO_ATENDIMENTO_WHATSAPP);
      expect(t.split("WhatsApp")).toHaveLength(2); // o canal só aparece no aviso
      expect(t).not.toMatch(/https:\/\/|por aqui|neste número|aqui pelo/);
    }
    // Resposta do modelo boa (com o horário de Brasília): mantida, com o aviso ao final.
    expect(textoConfirmacaoReuniao("Maria", r, "Combinado! Segunda, 14/12 às 8h (horário de Brasília) com a Dra. Fernanda.")).toBe(
      `Combinado! Segunda, 14/12 às 8h (horário de Brasília) com a Dra. Fernanda. ${AVISO_ATENDIMENTO_WHATSAPP}`,
    );
    // Sem o rótulo de Brasília ou com outro fuso: confirmação padrão, com o exibicao do CRM.
    const padrao = `Perfeito, Maria! Sua reunião com Dra. Fernanda Dias está agendada para ${r.exibicao}. ${AVISO_ATENDIMENTO_WHATSAPP} Até lá!`;
    expect(textoConfirmacaoReuniao("Maria", r, "Combinado! Segunda, 14/12 às 8h com a Dra. Fernanda.")).toBe(padrao);
    expect(textoConfirmacaoReuniao("Maria", r, "Combinado! 14/12 às 8h (horário de Cuiabá; 9h em Brasília) com a Dra. Fernanda.")).toBe(padrao);
    expect(padrao).toContain("(horário de Brasília)");
  });
});

describe("prompt com agenda", () => {
  it("instrui consultar horários reais, oferecer 2 a 3 opções e só confirmar após agendar", () => {
    const p = montarPromptSistema({
      nomeAgente: "Cláudia",
      escritorio: "Dias & Fernandes Advogados",
      lead: { nome: "Maria", empresa: null },
      agenda: { consultarHorarios: async () => ({}), agendarReuniao: async () => ({}) },
    });
    expect(p).toContain("chame consultar_horarios_disponiveis e ofereça de 2 a 3 opções");
    expect(p).toMatch(/Nunca invente, arredonde ou altere horários/);
    expect(p).toContain('"reuniao_agendada": somente quando agendar_reuniao_advogado retornou ok: true');
    expect(p).toContain('"opt_out"');
    expect(p).toContain("vai entrar em contato pelo WhatsApp no horário agendado (podendo ser de outro número)");
    expect(p).toContain("não fale em WhatsApp, número ou link");
  });

  it("respostaConfirmaReuniao exige data, hora, advogado do CRM e o horário de Brasília", () => {
    const r = { exibicao: "segunda-feira, 14/12 às 08:00 (horário de Brasília)", advogado_nome: "Dra. Fernanda Dias" };
    expect(respostaConfirmaReuniao("Combinado! Segunda, 14/12 às 8h (horário de Brasília) com a Dra. Fernanda.", r)).toBe(true);
    expect(respostaConfirmaReuniao("Combinado! Segunda, 14/12 às 8h, horário de Brasilia, com a Dra. Fernanda.", r)).toBe(true);
    expect(respostaConfirmaReuniao("Combinado! Segunda, 14/12 às 8h com a Dra. Fernanda.", r)).toBe(false);
    expect(respostaConfirmaReuniao("Combinado! Segunda, 14/12 às 8h (horário de Cuiabá) com a Dra. Fernanda.", r)).toBe(false);
    expect(respostaConfirmaReuniao("Combinado! Segunda, 14/12 às 08:00 (horário de Brasília).", r)).toBe(false);
    expect(respostaConfirmaReuniao("Combinado com a Fernanda às 08:00 (horário de Brasília).", r)).toBe(false);
  });

  it("prompt, ferramentas e exemplos só no horário de Brasília", () => {
    const p = montarPromptSistema({
      nomeAgente: "Cláudia",
      escritorio: "Dias & Fernandes Advogados",
      lead: { nome: "Maria", empresa: null },
      agora: new Date("2026-12-10T15:00:00Z"),
      agenda: { consultarHorarios: async () => ({}), agendarReuniao: async () => ({}) },
    });
    expect(FUSO_AGENTE).toBe("America/Sao_Paulo");
    expect(p).toContain("Agora: quinta-feira, 10/12/2026, 12:00 (horário de Brasília).");
    expect(p).toContain("citando dia, data e hora como no campo exibicao (horário de Brasília)");
    expect(p).toContain('diga sempre "horário de Brasília"');
    expect(p).toContain("confirme com ela o horário de Brasília antes de agendar");
    expect(p).not.toMatch(/cuiab/i);
  });
});

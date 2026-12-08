import { comparacaoSegura, validarAssinaturaMeta } from "../_shared/crypto.ts";
import { enviarParaCrm } from "../_shared/crm.ts";
import { erro, json } from "../_shared/http.ts";
import { extrairEventosWebhook, motivoOptoutPorErroEntrega } from "../_shared/meta.ts";
import { detectarOptout } from "../_shared/optout.ts";
import { variantesWaIdBR } from "../_shared/telefone.ts";
import type { Organizacao, Repositorio } from "../_shared/tipos.ts";

export interface DependenciasWebhook {
  repo: Repositorio;
  fetch: typeof fetch;
  verifyToken: string | undefined;
  appSecret: string | undefined;
  log?: (msg: string, dados?: Record<string, unknown>) => void;
}

export async function processarWebhook(req: Request, deps: DependenciasWebhook): Promise<Response> {
  if (req.method === "GET") return verificarAssinaturaWebhook(req, deps);
  if (req.method !== "POST") return erro(405, "metodo_nao_permitido", "Use GET ou POST");

  if (!deps.appSecret) return erro(500, "app_secret_ausente", "META_APP_SECRET não configurado");

  const corpo = await req.text();
  const assinaturaOk = await validarAssinaturaMeta(corpo, req.headers.get("x-hub-signature-256"), deps.appSecret);
  if (!assinaturaOk) return erro(401, "assinatura_invalida", "X-Hub-Signature-256 inválida");

  let payload: unknown;
  try {
    payload = JSON.parse(corpo);
  } catch {
    return erro(400, "json_invalido", "Corpo não é JSON");
  }

  const log = deps.log ?? (() => {});
  const { status, mensagens } = extrairEventosWebhook(payload);

  // Cache por requisição: phone_number_id -> organização
  const orgs = new Map<string, Organizacao | null>();
  const organizacaoDo = async (phoneNumberId: string): Promise<Organizacao | null> => {
    if (!orgs.has(phoneNumberId)) {
      const org = await deps.repo.buscarOrganizacaoPorPhoneNumberId(phoneNumberId);
      orgs.set(phoneNumberId, org && org.ativo ? org : null);
    }
    return orgs.get(phoneNumberId) ?? null;
  };

  const resultado = { status_processados: 0, mensagens_processadas: 0, handoffs: 0, optouts: 0, ignorados: 0 };

  for (const ev of status) {
    const org = await organizacaoDo(ev.phoneNumberId);
    if (!org) {
      resultado.ignorados++;
      continue;
    }
    const lead = await deps.repo.registrarStatus(org.id, ev);
    if (!lead) {
      resultado.ignorados++;
      continue;
    }
    resultado.status_processados++;
    if (ev.status === "failed") {
      const motivo = motivoOptoutPorErroEntrega(ev.erroCodigo);
      if (motivo) {
        await deps.repo.registrarOptout(org.id, lead.telefone_e164, motivo);
        resultado.optouts++;
      }
    }
  }

  for (const msg of mensagens) {
    const org = await organizacaoDo(msg.phoneNumberId);
    if (!org) {
      resultado.ignorados++;
      continue;
    }

    const lead = await deps.repo.localizarLeadParaResposta(org.id, variantesWaIdBR(msg.de), msg.contextoWamid);
    if (!lead) {
      // Mensagem de alguém que não foi contatado por uma campanha: não é nosso fluxo.
      log("mensagem sem lead correspondente", { organizacao_id: org.id, wamid: msg.wamid });
      resultado.ignorados++;
      continue;
    }

    const optout = detectarOptout({ tipo: msg.tipo, texto: msg.texto, botaoPayload: msg.botaoPayload });
    const conteudo = (msg.texto ?? `[${msg.tipo}]`).slice(0, 4096);

    const registro = await deps.repo.registrarEntrada({
      organizacaoId: org.id,
      leadId: lead.id,
      conteudo,
      wamid: msg.wamid,
      timestamp: msg.timestamp,
      optout,
    });
    if (registro.duplicada) continue;

    resultado.mensagens_processadas++;
    if (optout) resultado.optouts++;

    if (registro.handoff) {
      const envio = await enviarParaCrm(deps.fetch, org, {
        nome: lead.nome,
        telefone: lead.telefone_e164,
        empresa: lead.empresa,
        segmento: lead.segmento,
        campanha_nome: lead.campanha_nome,
        primeira_resposta: conteudo,
        dados_extras: lead.dados_extras ?? {},
      });
      if (envio.ok) {
        resultado.handoffs++;
      } else {
        // Libera para reenvio manual via POST /responder { acao: "reenviar_crm" }.
        await deps.repo.desfazerReservaHandoff(org.id, lead.id);
        log("falha no handoff ao CRM", { organizacao_id: org.id, lead_id: lead.id, motivo: envio.motivo });
      }
    }
  }

  return json({ ok: true, ...resultado });
}

async function verificarAssinaturaWebhook(req: Request, deps: DependenciasWebhook): Promise<Response> {
  const url = new URL(req.url);
  const modo = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token") ?? "";
  const desafio = url.searchParams.get("hub.challenge") ?? "";
  if (!deps.verifyToken) return erro(500, "verify_token_ausente", "META_WEBHOOK_VERIFY_TOKEN não configurado");
  const ok = modo === "subscribe" && (await comparacaoSegura(token, deps.verifyToken));
  if (!ok) return new Response("Forbidden", { status: 403 });
  return new Response(desafio, { status: 200, headers: { "Content-Type": "text/plain" } });
}

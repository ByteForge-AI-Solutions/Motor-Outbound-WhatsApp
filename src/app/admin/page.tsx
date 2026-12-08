import { Suspense } from "react";
import { exigirAdmin } from "@/lib/auth";
import { env } from "@/lib/env";
import { criarClienteServicoAdmin } from "@/lib/supabase/admin";
import { alternarAtivo, sair } from "./actions";
import { EditarOrganizacao, NovaOrganizacao, RegenerarChave, type OrganizacaoResumo } from "./componentes";

const numero = new Intl.NumberFormat("pt-BR");

async function carregarOrganizacoes(): Promise<OrganizacaoResumo[]> {
  const db = criarClienteServicoAdmin();
  const [orgs, campanhas] = await Promise.all([
    db
      .from("organizacoes")
      .select(
        "id, nome, slug, ativo, whatsapp_phone_number_id, whatsapp_access_token, crm_webhook_url, crm_webhook_token, created_at",
      )
      .order("created_at", { ascending: false }),
    db.from("campanhas").select("organizacao_id, status, total_leads, enviados, respondidos"),
  ]);
  if (orgs.error) throw new Error(`Falha ao listar organizações: ${orgs.error.message}`);
  if (campanhas.error) throw new Error(`Falha ao listar campanhas: ${campanhas.error.message}`);

  return orgs.data.map((o) => {
    const doOrg = campanhas.data.filter((c) => c.organizacao_id === o.id);
    // Tokens são convertidos em booleanos aqui: os valores nunca chegam ao navegador.
    return {
      id: o.id,
      nome: o.nome,
      slug: o.slug,
      ativo: o.ativo,
      whatsapp_phone_number_id: o.whatsapp_phone_number_id,
      whatsapp_token_configurado: Boolean(o.whatsapp_access_token),
      crm_webhook_url: o.crm_webhook_url,
      crm_token_configurado: Boolean(o.crm_webhook_token),
      created_at: o.created_at,
      campanhas: doOrg.length,
      campanhas_ativas: doOrg.filter((c) => c.status === "ativa").length,
      total_leads: doOrg.reduce((t, c) => t + c.total_leads, 0),
      enviados: doOrg.reduce((t, c) => t + c.enviados, 0),
      respondidos: doOrg.reduce((t, c) => t + c.respondidos, 0),
    };
  });
}

function Selo({ ok, texto }: { ok: boolean; texto: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
        ok ? "bg-emerald-100 text-emerald-800" : "bg-slate-200 text-slate-600"
      }`}
    >
      {texto}
    </span>
  );
}

function CartaoOrganizacao({ org }: { org: OrganizacaoResumo }) {
  const whatsappOk = Boolean(org.whatsapp_phone_number_id && org.whatsapp_token_configurado);
  return (
    <details className="group rounded-lg border border-slate-200 bg-white shadow-sm">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-4 gap-y-2 p-4">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{org.nome}</p>
          <p className="font-mono text-xs text-slate-500">{org.slug}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Selo ok={org.ativo} texto={org.ativo ? "Ativo" : "Inativo"} />
          <Selo ok={whatsappOk} texto={whatsappOk ? "WhatsApp configurado" : "WhatsApp pendente"} />
          <Selo ok={Boolean(org.crm_webhook_url)} texto={org.crm_webhook_url ? "CRM configurado" : "CRM pendente"} />
        </div>
        <dl className="grid grid-cols-4 gap-4 text-right text-xs">
          {[
            ["Campanhas", `${org.campanhas_ativas}/${org.campanhas}`],
            ["Leads", numero.format(org.total_leads)],
            ["Enviados", numero.format(org.enviados)],
            ["Respostas", numero.format(org.respondidos)],
          ].map(([rotulo, valor]) => (
            <div key={rotulo}>
              <dt className="text-slate-500">{rotulo}</dt>
              <dd className="font-semibold tabular-nums">{valor}</dd>
            </div>
          ))}
        </dl>
        <span aria-hidden className="text-slate-400 transition group-open:rotate-90">›</span>
      </summary>
      <div className="grid gap-6 border-t border-slate-200 p-4 lg:grid-cols-[2fr_1fr]">
        <EditarOrganizacao org={org} />
        <div className="space-y-6">
          <section>
            <h3 className="mb-2 text-sm font-medium">Chave da API do CRM</h3>
            <RegenerarChave id={org.id} />
          </section>
          <section>
            <h3 className="mb-2 text-sm font-medium">Status</h3>
            <form action={alternarAtivo}>
              <input type="hidden" name="id" value={org.id} />
              <input type="hidden" name="ativo" value={String(!org.ativo)} />
              <button type="submit" className="botao-secundario">
                {org.ativo ? "Desativar escritório" : "Reativar escritório"}
              </button>
            </form>
            <p className="mt-2 text-xs text-slate-500">
              Inativo: disparos param, a API recusa a chave e respostas recebidas são ignoradas.
            </p>
          </section>
          <p className="text-xs text-slate-400">ID: <span className="font-mono">{org.id}</span></p>
        </div>
      </div>
    </details>
  );
}

async function ConteudoAdmin() {
  const admin = await exigirAdmin();
  const organizacoes = await carregarOrganizacoes();
  const base = env.supabaseUrl.replace(/\/$/, "");

  return (
    <>
      <div className="mb-6 flex items-center justify-end gap-3 text-sm text-slate-600">
        <span>{admin.email}</span>
        <form action={sair}>
          <button type="submit" className="botao-secundario">Sair</button>
        </form>
      </div>

      <section className="mb-8 rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
        <h2 className="mb-1 text-lg font-semibold">Cadastrar escritório</h2>
        <p className="mb-4 text-sm text-slate-500">
          Os tokens ficam somente no servidor. A OUTBOUND_API_KEY é exibida uma única vez.
        </p>
        <NovaOrganizacao />
      </section>

      <section className="mb-8">
        <h2 className="mb-3 text-lg font-semibold">
          Escritórios <span className="text-sm font-normal text-slate-500">({organizacoes.length})</span>
        </h2>
        {organizacoes.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
            Nenhum escritório cadastrado ainda.
          </p>
        ) : (
          <div className="space-y-3">
            {organizacoes.map((org) => (
              <CartaoOrganizacao key={org.id} org={org} />
            ))}
          </div>
        )}
      </section>

      <section className="rounded-lg border border-slate-200 bg-white p-6 text-sm shadow-sm">
        <h2 className="mb-3 text-lg font-semibold">Endpoints</h2>
        <dl className="space-y-2">
          <div>
            <dt className="text-slate-500">Webhook da Meta (Callback URL)</dt>
            <dd className="font-mono text-xs">{base}/functions/v1/webhook-whatsapp-meta</dd>
          </div>
          <div>
            <dt className="text-slate-500">API do CRM (base)</dt>
            <dd className="font-mono text-xs">{base}/functions/v1/api-crm-bridge</dd>
          </div>
        </dl>
      </section>
    </>
  );
}

export default function PaginaAdmin() {
  return (
    <main className="mx-auto max-w-6xl px-4 py-8">
      <header className="mb-2">
        <h1 className="text-2xl font-semibold">Motor Outbound — Administração</h1>
        <p className="text-sm text-slate-500">Escritórios clientes, credenciais da WhatsApp Cloud API e integração com CRM</p>
      </header>
      <Suspense fallback={<p className="py-12 text-center text-sm text-slate-500">Carregando…</p>}>
        <ConteudoAdmin />
      </Suspense>
    </main>
  );
}

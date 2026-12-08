"use client";

import { useActionState, useState } from "react";
import { slugificar, type EstadoFormulario } from "@/lib/organizacoes";
import { atualizarOrganizacao, criarOrganizacao, regenerarApiKey } from "./actions";

export interface OrganizacaoResumo {
  id: string;
  nome: string;
  slug: string;
  ativo: boolean;
  whatsapp_phone_number_id: string | null;
  whatsapp_token_configurado: boolean;
  crm_webhook_url: string | null;
  crm_token_configurado: boolean;
  created_at: string;
  campanhas: number;
  campanhas_ativas: number;
  total_leads: number;
  enviados: number;
  respondidos: number;
}

const ESTADO_INICIAL: EstadoFormulario = { ok: false };

function ErroCampo({ estado, campo }: { estado: EstadoFormulario; campo: string }) {
  const msg = estado.erros?.[campo];
  return msg ? <p className="mt-1 text-xs text-red-600">{msg}</p> : null;
}

function Aviso({ estado }: { estado: EstadoFormulario }) {
  if (!estado.mensagem) return null;
  return (
    <p
      role="status"
      className={`rounded-md px-3 py-2 text-sm ${estado.ok ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-700"}`}
    >
      {estado.mensagem}
    </p>
  );
}

export function ApiKeyGerada({ chave }: { chave: string }) {
  const [copiado, setCopiado] = useState(false);
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-3">
      <p className="text-sm font-medium text-amber-900">OUTBOUND_API_KEY — copie agora, ela não será exibida novamente.</p>
      <div className="mt-2 flex items-center gap-2">
        <code className="flex-1 break-all rounded bg-white px-2 py-1 font-mono text-xs text-slate-800">{chave}</code>
        <button
          type="button"
          className="botao-secundario shrink-0"
          onClick={async () => {
            await navigator.clipboard.writeText(chave);
            setCopiado(true);
          }}
        >
          {copiado ? "Copiada" : "Copiar"}
        </button>
      </div>
      <p className="mt-2 text-xs text-amber-800">
        Configure no CRM do escritório e envie no header <code>x-org-api-key</code>.
      </p>
    </div>
  );
}

function CamposIntegracao({
  estado,
  org,
}: {
  estado: EstadoFormulario;
  org?: OrganizacaoResumo;
}) {
  const sufixo = org ? `-${org.id}` : "";
  return (
    <>
      <div>
        <label className="rotulo" htmlFor={`pnid${sufixo}`}>WhatsApp Phone Number ID</label>
        <input
          id={`pnid${sufixo}`}
          name="whatsapp_phone_number_id"
          className="campo font-mono"
          inputMode="numeric"
          defaultValue={org?.whatsapp_phone_number_id ?? ""}
          placeholder="Ex.: 109876543210987"
        />
        <ErroCampo estado={estado} campo="whatsapp_phone_number_id" />
      </div>
      <div>
        <label className="rotulo" htmlFor={`token${sufixo}`}>Token de acesso da Meta (System User)</label>
        <input
          id={`token${sufixo}`}
          name="whatsapp_access_token"
          type="password"
          autoComplete="off"
          className="campo font-mono"
          placeholder={org?.whatsapp_token_configurado ? "•••••• configurado — deixe vazio para manter" : "EAAG…"}
        />
        <ErroCampo estado={estado} campo="whatsapp_access_token" />
      </div>
      <div>
        <label className="rotulo" htmlFor={`crmurl${sufixo}`}>URL do webhook do CRM</label>
        <input
          id={`crmurl${sufixo}`}
          name="crm_webhook_url"
          type="url"
          className="campo"
          defaultValue={org?.crm_webhook_url ?? ""}
          placeholder="https://crm.escritorio.com.br/api/webhooks/outbound"
        />
        <ErroCampo estado={estado} campo="crm_webhook_url" />
      </div>
      <div>
        <label className="rotulo" htmlFor={`crmtoken${sufixo}`}>Token do webhook do CRM</label>
        <input
          id={`crmtoken${sufixo}`}
          name="crm_webhook_token"
          type="password"
          autoComplete="off"
          className="campo font-mono"
          placeholder={org?.crm_token_configurado ? "•••••• configurado — deixe vazio para manter" : "Enviado em x-outbound-webhook-token"}
        />
        {org?.crm_token_configurado && (
          <label className="mt-1 flex items-center gap-2 text-xs text-slate-600">
            <input type="checkbox" name="limpar_crm_token" /> Remover token atual
          </label>
        )}
      </div>
    </>
  );
}

export function NovaOrganizacao() {
  const [estado, acao, pendente] = useActionState(criarOrganizacao, ESTADO_INICIAL);
  const [slug, setSlug] = useState("");
  const [slugEditado, setSlugEditado] = useState(false);

  return (
    <form action={acao} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className="rotulo" htmlFor="nome">Nome do escritório</label>
          <input
            id="nome"
            name="nome"
            required
            className="campo"
            placeholder="Silva & Associados Advocacia"
            onChange={(e) => {
              if (!slugEditado) setSlug(slugificar(e.target.value));
            }}
          />
          <ErroCampo estado={estado} campo="nome" />
        </div>
        <div>
          <label className="rotulo" htmlFor="slug">Slug</label>
          <input
            id="slug"
            name="slug"
            required
            className="campo font-mono"
            value={slug}
            onChange={(e) => {
              setSlugEditado(true);
              setSlug(e.target.value);
            }}
            placeholder="silva-associados"
          />
          <ErroCampo estado={estado} campo="slug" />
        </div>
        <CamposIntegracao estado={estado} />
      </div>
      <Aviso estado={estado} />
      {estado.apiKey && <ApiKeyGerada chave={estado.apiKey} />}
      <button type="submit" className="botao" disabled={pendente}>
        {pendente ? "Criando…" : "Cadastrar escritório e gerar API key"}
      </button>
    </form>
  );
}

export function EditarOrganizacao({ org }: { org: OrganizacaoResumo }) {
  const [estado, acao, pendente] = useActionState(atualizarOrganizacao, ESTADO_INICIAL);
  return (
    <form action={acao} className="space-y-4">
      <input type="hidden" name="id" value={org.id} />
      <input type="hidden" name="slug" value={org.slug} />
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label className="rotulo" htmlFor={`nome-${org.id}`}>Nome do escritório</label>
          <input id={`nome-${org.id}`} name="nome" required className="campo" defaultValue={org.nome} />
          <ErroCampo estado={estado} campo="nome" />
        </div>
        <CamposIntegracao estado={estado} org={org} />
      </div>
      <Aviso estado={estado} />
      <button type="submit" className="botao" disabled={pendente}>
        {pendente ? "Salvando…" : "Salvar alterações"}
      </button>
    </form>
  );
}

export function RegenerarChave({ id }: { id: string }) {
  const [estado, acao, pendente] = useActionState(regenerarApiKey, ESTADO_INICIAL);
  return (
    <form
      action={acao}
      className="space-y-3"
      onSubmit={(e) => {
        if (!confirm("Gerar nova chave? A chave atual deixará de funcionar imediatamente no CRM.")) e.preventDefault();
      }}
    >
      <input type="hidden" name="id" value={id} />
      <button type="submit" className="botao-secundario" disabled={pendente}>
        {pendente ? "Gerando…" : "Gerar nova OUTBOUND_API_KEY"}
      </button>
      <Aviso estado={estado} />
      {estado.apiKey && <ApiKeyGerada chave={estado.apiKey} />}
    </form>
  );
}

import { describe, expect, it, vi } from "vitest";
import { processarBridge } from "../supabase/functions/api-crm-bridge/handler.ts";
import { RepositorioMemoria } from "./helpers/repositorio-memoria";

async function preparar() {
  const repo = new RepositorioMemoria();
  const { org, apiKey } = await repo.criarOrganizacao();
  const campanha = repo.adicionarCampanha(org.id);
  const importar = (leads: unknown[]) =>
    processarBridge(
      new Request("https://p.supabase.co/functions/v1/api-crm-bridge/importar-lote", {
        method: "POST",
        headers: { "x-org-api-key": apiKey, "content-type": "application/json" },
        body: JSON.stringify({ campanha_id: campanha.id, leads }),
      }),
      { repo, fetch: vi.fn(), graphVersion: "v21.0", origensPermitidas: [] },
    );
  return { repo, org, campanha, importar };
}

describe("POST /importar-lote", () => {
  it("importa, ignora duplicados, inválidos e números em opt-out", async () => {
    const { repo, org, importar } = await preparar();
    await repo.registrarOptout(org.id, "5565999990003", "palavra_chave");

    const r = await importar([
      { nome: "A", telefone: "(65) 99999-0001" },
      { nome: "B", telefone: "65999990002", empresa: "ACME", dados_extras: { cidade: "Cuiabá" } },
      { nome: "B dup", telefone: "+55 65 99999-0002" },
      { nome: "C optout", telefone: "65999990003" },
      { nome: "D fixo", telefone: "(65) 3322-1100" },
      { nome: "", telefone: "65999990005" },
    ]);
    expect(r.status).toBe(200);
    const corpo = await r.json();
    expect(corpo).toMatchObject({
      recebidos: 6,
      importados: 2,
      ignorados: 4,
      detalhes_ignorados: { duplicados: 1, optout: 1, invalidos: 2 },
    });
    expect(corpo.invalidos.map((i: { indice: number }) => i.indice)).toEqual([4, 5]);

    const segunda = await (await importar([{ nome: "A", telefone: "65999990001" }])).json();
    expect(segunda).toMatchObject({ importados: 0, detalhes_ignorados: { duplicados: 1 } });
  });

  it("aceita lotes de 1.000 e recusa lotes maiores (7.551 leads = 8 requisições)", async () => {
    const { importar } = await preparar();
    const lote = (n: number, inicio = 0) =>
      Array.from({ length: n }, (_, i) => ({ nome: `Lead ${i}`, telefone: `6599${String(inicio + i).padStart(7, "0")}` }));
    const ok = await (await importar(lote(1000))).json();
    expect(ok.importados).toBe(1000);
    expect((await importar(lote(1001, 5000))).status).toBe(422);
  });
});

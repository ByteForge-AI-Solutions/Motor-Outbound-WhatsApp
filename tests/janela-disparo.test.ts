import { describe, expect, it } from "vitest";
import { novaCampanhaSchema } from "../supabase/functions/_shared/validacao.ts";

const base = { nome: "Campanha", template_nome: "prospeccao_v1" };

describe("janela de disparo da campanha", () => {
  it("sem horário/dias usa 07:00–22:00, segunda a domingo", () => {
    const c = novaCampanhaSchema.parse(base);
    expect(c).toMatchObject({ horario_inicio: "07:00", horario_fim: "22:00", dias_semana: [1, 2, 3, 4, 5, 6, 7] });
  });

  it("valores null caem no mesmo padrão", () => {
    const c = novaCampanhaSchema.parse({ ...base, horario_inicio: null, horario_fim: null, dias_semana: null });
    expect(c).toMatchObject({ horario_inicio: "07:00", horario_fim: "22:00", dias_semana: [1, 2, 3, 4, 5, 6, 7] });
  });

  it("repassa a configuração do CRM preservando sábado (6) e domingo (7)", () => {
    const c = novaCampanhaSchema.parse({
      ...base,
      horario_inicio: "09:15",
      horario_fim: "20:30:00",
      dias_semana: [7, 6, 1, 6],
    });
    expect(c).toMatchObject({ horario_inicio: "09:15", horario_fim: "20:30:00", dias_semana: [1, 6, 7] });
  });

  it("rejeita dia 0 (convenção JS) e janela invertida", () => {
    expect(novaCampanhaSchema.safeParse({ ...base, dias_semana: [0, 1] }).success).toBe(false);
    expect(novaCampanhaSchema.safeParse({ ...base, horario_inicio: "22:00", horario_fim: "07:00" }).success).toBe(false);
  });
});

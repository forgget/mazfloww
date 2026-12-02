// Configurações do sistema guardadas na tabela `configuracoes` (chave/valor).
// Sem linha gravada, vale o padrão daqui (o db:migrar não insere dados).

export const DIAS_ALERTA_PADRAO = 3;
export const DIAS_ALERTA_MIN = 1;
export const DIAS_ALERTA_MAX = 30;

// `exec` é o banco ou uma transação. Devolve { diasAlerta }.
export async function lerConfig(exec) {
  const linhas = await exec.consulta("SELECT chave, valor FROM configuracoes WHERE chave IN ('dias_alerta')");
  const mapa = new Map(linhas.map((l) => [l.chave, l.valor]));
  const dias = Number(mapa.get("dias_alerta"));
  return {
    diasAlerta: Number.isInteger(dias) && dias >= DIAS_ALERTA_MIN && dias <= DIAS_ALERTA_MAX ? dias : DIAS_ALERTA_PADRAO
  };
}

// Aceita número inteiro (ou texto só com dígitos) de 1 a 30; senão, null.
export function lerDiasAlerta(valor) {
  const n = typeof valor === "number" ? valor
    : typeof valor === "string" && /^\d{1,3}$/.test(valor.trim()) ? Number(valor.trim())
    : NaN;
  return Number.isInteger(n) && n >= DIAS_ALERTA_MIN && n <= DIAS_ALERTA_MAX ? n : null;
}

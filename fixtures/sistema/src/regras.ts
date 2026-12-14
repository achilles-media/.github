/** Soma os litros de uma ordenha, ignorando valores inválidos. */
export function somarLitros(valores: number[]): number {
  return valores.filter((valor) => Number.isFinite(valor) && valor > 0).reduce((soma, valor) => soma + valor, 0)
}

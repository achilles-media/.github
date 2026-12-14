import { somarLitros } from './regras'

interface Ambiente {
  ASSETS: { fetch(pedido: Request): Promise<Response> }
}

export default {
  async fetch(pedido: Request, ambiente: Ambiente): Promise<Response> {
    const endereco = new URL(pedido.url)
    if (endereco.pathname === '/api/total') {
      const valores = endereco.searchParams.getAll('litros').map(Number)
      return Response.json({ total: somarLitros(valores) })
    }
    return ambiente.ASSETS.fetch(pedido)
  }
}

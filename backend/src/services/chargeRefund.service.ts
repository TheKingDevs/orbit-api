import type { User } from '@models/User';
import { tracedUser } from '@services/requestTrace.service';
import { db, type ChargeReceipt } from '@utils/db.util';

/**
 * Régua de estorno da cota cobrada numa requisição ou trabalho.
 *
 * A cobrança acontece na autenticação, antes de o recurso executar
 * (nos trabalhos, depois da validação do corpo e da vaga na fila).
 * Quem decide se ela fica é o desfecho:
 *
 * - Sucesso: a cobrança fica. Repetição respondida integral do
 *   cache estorna, como já era: repetir o mesmo pedido não consome
 *   cota de novo.
 * - Falha do servidor ou da origem: estorna. É o 5xx (500 interno,
 *   502 recusa/indisponibilidade da origem, 503 ocupado, 504 prazo
 *   excedido) e também o 429 de ocupação ou de cota da origem
 *   depois da cobrança (fila cheia, serviço ocupado, nível gratuito
 *   da origem esgotado). Erro sem status conhecido é falha interna
 *   (500) e também estorna. Tentativa que falhou por culpa do
 *   serviço não consome a cota do usuário.
 * - Erro do usuário (4xx de validação, tipo incompatível, link ou
 *   arquivo inválido, método errado): a cobrança fica, como já era
 *   no caminho síncrono. Onde a validação acontece antes da
 *   cobrança (criação de trabalho: 422 e fila cheia 429), nada foi
 *   cobrado e nada há para estornar.
 * - Cancelamento de trabalho pelo usuário não é falha do servidor:
 *   a criação já consumiu e a cobrança fica.
 *
 * O estorno devolve só a cota do dia ou o crédito pago, pelo recibo
 * da cobrança. O contador de requests do dia (e do mês) é
 * estatística monotônica do que foi pedido: sobe na cobrança e
 * nunca cai no estorno, então painel ("Requests hoje usado/cota",
 * em que usado é a cota líquida), saldo, uso e admin contam a mesma
 * história sem divergir.
 *
 * O 429 anti-abuso da autenticação acontece antes da cobrança, sem
 * recibo: não há o que estornar e esta régua nem é consultada.
 */
export function isServerSideFailureStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Status HTTP de um erro lançado; sem status conhecido, 500. */
export function failureStatusOf(error: unknown): number {
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof statusCode === 'number'
    && Number.isInteger(statusCode)
    && statusCode >= 400
    && statusCode <= 599
    ? statusCode
    : 500;
}

/**
 * Estorna a cobrança quando a falha é do servidor/origem.
 * Devolve verdadeiro só quando cota ou crédito realmente voltou.
 */
export function refundChargeOnFailure(
  user: User,
  receipt: ChargeReceipt | undefined,
  errorOrStatus: unknown
): boolean {
  if (!receipt || receipt.kind === 'none') return false;
  const status = typeof errorOrStatus === 'number'
    ? errorOrStatus
    : failureStatusOf(errorOrStatus);
  if (!isServerSideFailureStatus(status)) return false;
  db.refundRequest(user, receipt);
  return true;
}

/**
 * Liquida a cobrança de uma requisição síncrona pelo desfecho dela:
 * cache integral com sucesso e falha do servidor/origem estornam;
 * sucesso comum e erro do usuário mantêm a cobrança. O recibo é
 * consumido aqui uma única vez — quem já o tomou (criação de
 * trabalho) liquida pelo desfecho do trabalho, não por esta via.
 */
export function settleRequestCharge(
  req: Request,
  status: number,
  cacheHit: boolean = false
): boolean {
  const user = tracedUser(req);
  if (!user) return false;
  const receipt = db.takeChargeReceipt(req);
  if (!receipt || receipt.kind === 'none') return false;
  if ((cacheHit && status < 400) || isServerSideFailureStatus(status)) {
    db.refundRequest(user, receipt);
    return true;
  }
  return false;
}

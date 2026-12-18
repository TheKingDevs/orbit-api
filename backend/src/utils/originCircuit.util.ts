/**
 * Disjuntor por origem: quando a origem recusa repetidamente a partir
 * deste servidor (ex.: bloqueio por IP), repetir a mesma tentativa em
 * toda requisição só empilha dezenas de segundos antes do mesmo erro.
 * Depois de falhas seguidas, o circuito abre por uma janela curta e
 * as chamadas seguintes falham rápido (ou usam a alternativa curta);
 * passado o prazo, uma chamada de prova decide se fecha de novo.
 */
export class OriginCircuit {
  private consecutiveFailures = 0;
  private openUntil = 0;
  private probeInFlight = false;
  private probeStartedAt = 0;

  constructor(
    private readonly failureThreshold = 2,
    private readonly openMs = 60_000,
    // Teto da prova: se quem provava morreu sem registrar sucesso,
    // falha ou liberação (cancelamento no meio, prazo estourado),
    // a prova vence e outra chamada pode provar — sem isso o
    // circuito ficava aberto para sempre, mesmo com a origem sã.
    private readonly probeLeaseMs = 120_000
  ) {}

  /** Verdadeiro quando a chamada pode tentar a origem agora. */
  allow(now = Date.now()): boolean {
    if (now < this.openUntil) return false;
    if (this.openUntil > 0) {
      // Janela vencida: só uma prova por vez, as demais esperam o
      // resultado dela em vez de todas baterem na origem recusada.
      if (this.probeInFlight && now - this.probeStartedAt < this.probeLeaseMs) return false;
      this.probeInFlight = true;
      this.probeStartedAt = now;
    }
    return true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.probeInFlight = false;
    this.probeStartedAt = 0;
  }

  recordFailure(now = Date.now()): void {
    this.probeInFlight = false;
    this.probeStartedAt = 0;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openUntil = now + this.openMs;
    }
  }

  /** Libera a prova sem contar sucesso nem falha (ex.: cancelamento). */
  releaseProbe(): void {
    this.probeInFlight = false;
    this.probeStartedAt = 0;
  }

  get isOpen(): boolean {
    return Date.now() < this.openUntil;
  }

  resetForTests(): void {
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.probeInFlight = false;
    this.probeStartedAt = 0;
  }
}

/** Recusa da origem de vídeo a partir deste servidor (403/bot/login). */
export const youtubeOriginCircuit = new OriginCircuit(2, 60_000);
/** Alternativa de vídeo também recusando: falhar rápido sem tentar.
 * Limiar maior e janela menor que a origem: falha do espelho costuma
 * ser deste conteúdo ou do orçamento curto da prévia, e fechar por
 * 60s depois de duas prévias fazia o trabalho seguinte — que tinha
 * prazo para entregar — falhar na hora sem tentar. */
export const youtubeMirrorCircuit = new OriginCircuit(3, 30_000);
/** Instância própria de resolução fora do ar: não somar o prazo dela a cada pedido. */
export const ownInstanceCircuit = new OriginCircuit(2, 60_000);
/** Rota de mídia do provedor contratado recusando: não somar o prazo
 * dela a cada pedido. Mesmo cuidado do espelho: duas prévias que
 * estouraram o prazo não podem fechar a rota para o trabalho. */
export const providerMediaCircuit = new OriginCircuit(3, 30_000);

export function resetOriginCircuitsForTests(): void {
  youtubeOriginCircuit.resetForTests();
  youtubeMirrorCircuit.resetForTests();
  ownInstanceCircuit.resetForTests();
  providerMediaCircuit.resetForTests();
}

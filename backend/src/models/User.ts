export type PlanType = 'free' | 'basic' | 'gold';
export type UserRole = 'owner' | 'admin' | 'public';

export interface User {
  id: string;
  email: string;
  apiKey: string;
  token?: string;
  plan: PlanType;
  role: UserRole;
  /** Requests feitas no dia (estatística monotônica: só sobe até a virada). */
  dailyRequests: number;
  /**
   * Cota diária gratuita consumida no dia (0..100). Separada de
   * dailyRequests: repetir pedido em cache ou falhar por culpa do
   * servidor/origem estorna a cota, mas o contador do dia não cai.
   * Ausente só em registros antigos.
   */
  dailyQuotaUsed?: number;
  lastResetDate: string;
  monthlyRequests: number;
  lastMonthlyResetMonth: string;
  planExpiresAt?: string;
  /** Saldo pago acumulativo de requisições (inteiro >= 0). Ausente só em registros antigos, migrados na leitura. */
  requestCredits?: number;
  /** Validade do saldo pago; vencida, o saldo é zerado. */
  creditExpiresAt?: string;
  lastBillingOrderId?: string;
  name?: string;
  picture?: string;
  googleSubjectHash?: string;
  isSuspended?: boolean;
  suspensionType?: 'temporary' | 'permanent';
  suspendedUntil?: string;
  suspensionReason?: string;
  violationCount?: number;
  docsPreviewDate?: string;
  docsPreviewCount?: number;
  apiKeyRotatedAt?: string;
  apiKeyRotationCount?: number;
}

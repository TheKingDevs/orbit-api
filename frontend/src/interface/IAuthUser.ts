export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  plan: string;
  role: string;
  dailyRequests: number;
  /** Cota diária gratuita consumida; repetir em cache não consome. */
  dailyQuotaUsed?: number;
  monthlyRequests: number;
  requestsUsed: number;
  limit: number | null;
  limitPeriod: "day" | "month";
  planExpiresAt: string | null;
  /** Saldo pago acumulativo preservado na conta. */
  requestCredits?: number;
  creditExpiresAt?: string | null;
  /** Restante real; null quando ilimitado. */
  remainingRequests?: number | null;
  isSuspended: boolean;
  suspensionType: "temporary" | null;
  suspensionReason: string;
  suspendedUntil: string | null;
}

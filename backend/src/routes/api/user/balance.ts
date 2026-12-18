import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod } from '@utils/request.util';
import { BASIC_MONTHLY_LIMIT, db, FREE_DAILY_LIMIT } from '@utils/db.util';

export async function userBalanceRoute(req: Request): Promise<Response> {
  assertReadMethod(req);
  const user = db.refreshUserPlan(authMiddleware(req, undefined, false));
  const balance = db.getPlanBalance(user);

  const numericLimit = user.plan === 'free'
    ? FREE_DAILY_LIMIT
    : user.plan === 'basic'
      ? BASIC_MONTHLY_LIMIT
      : null;
  const requestsUsed = user.plan === 'free' ? user.dailyRequests : user.monthlyRequests;
  const limit = numericLimit;

  return Response.json({
    success: true,
    email: user.email,
    plan: user.plan,
    dailyRequestsUsed: user.dailyRequests,
    dailyQuotaUsed: user.dailyQuotaUsed ?? 0,
    dailyQuotaRemaining: balance.dailyRemaining,
    monthlyRequestsUsed: user.monthlyRequests,
    requestsUsed,
    limit,
    unlimited: numericLimit === null,
    limitPeriod: user.plan === 'free' ? 'day' : 'month',
    planExpiresAt: user.planExpiresAt ?? null,
    // Saldo pago acumulativo: Basic = créditos; Free = cota diária
    // restante + créditos; Gold = ilimitado (créditos preservados).
    requestCredits: balance.requestCredits,
    creditExpiresAt: balance.creditExpiresAt,
    remainingRequests: balance.remainingRequests,
    isSuspended: user.isSuspended || false,
    lastResetDate: user.lastResetDate
  }, { status: 200, headers: { 'Cache-Control': 'no-store' } });
}

import { sessionAuthMiddleware } from '@middlewares/authMiddleware';
import { readJsonBodyLimited } from '@utils/request.util';
import { BASIC_MONTHLY_LIMIT, db, FREE_DAILY_LIMIT, getDayKey, getMonthKey } from '@utils/db.util';
import { ValidatorUtil } from '@utils/validator.util';
import { User } from '@models/User';
import { ForbiddenError, InvalidParameterError } from '@errors/index';
import { addOneCalendarMonth } from '@utils/plan.util';

export async function userManagerRoute(req: Request): Promise<Response> {
  const adminUser = sessionAuthMiddleware(req, ['admin', 'owner']);

  if (req.method !== 'GET' && req.method !== 'POST') {
    throw new InvalidParameterError('Método não suportado. Use GET ou POST.');
  }

  if (req.method === 'POST') {
    const body = await readJsonBodyLimited(req, 64 * 1024).catch((e:any)=>{ if(e?.statusCode===413) throw e; return {}; });
    const dto = ValidatorUtil.validateUserCreation(body);

    if (dto.role === 'admin' && adminUser.role !== 'owner') {
      throw new ForbiddenError('Somente a conta proprietária pode criar contas administrativas.');
    }

    const ownerEmailReserved = process.env.OWNER_EMAIL?.trim().toLowerCase();
    if (ownerEmailReserved && dto.email.trim().toLowerCase() === ownerEmailReserved && adminUser.role !== 'owner') {
      throw new ForbiddenError('Este e-mail é reservado à conta proprietária.');
    }
    if (db.findByEmail(dto.email)) {
      throw new InvalidParameterError('Este e-mail já está em uso.');
    }

    if (dto.role === 'owner') {
      const ownerEmail = process.env.OWNER_EMAIL?.trim().toLowerCase();
      if (adminUser.role !== 'owner' || !ownerEmail || dto.email.trim().toLowerCase() !== ownerEmail) {
        throw new ForbiddenError('O cargo owner é reservado à conta proprietária.');
      }
    }

    const newKey = db.generateApiKey();
    const newUser: User = {
      id: db.generateId(),
      email: dto.email,
      apiKey: newKey,
      token: newKey,
      plan: dto.plan,
      role: dto.role,
      dailyRequests: 0,
      dailyQuotaUsed: 0,
      lastResetDate: getDayKey(),
      monthlyRequests: 0,
      lastMonthlyResetMonth: getMonthKey(),
      ...(dto.plan !== 'free' && dto.role !== 'owner'
        ? { planExpiresAt: addOneCalendarMonth().toISOString() }
        : {}),
      violationCount: 0
    };

    await db.addUser(newUser);

    return Response.json({
      success: true,
      message: 'Novo usuário criado com sucesso!',
      user: {
        id: newUser.id,
        email: newUser.email,
        apiKey: newUser.apiKey,
        plan: newUser.plan,
        role: newUser.role,
        planExpiresAt: newUser.planExpiresAt ?? null
      }
    }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  }

  const users = db.getAllUsers().map(rawUser => {
    const user = db.refreshUserSuspension(db.refreshUserPlan(rawUser));
    return {
      id: user.id,
      email: user.email,
      name: user.name ?? null,
      picture: user.picture ?? null,
      plan: user.plan,
      role: user.role,
      dailyRequests: user.dailyRequests,
      dailyQuotaUsed: user.dailyQuotaUsed ?? 0,
      monthlyRequests: user.monthlyRequests,
      requestsUsed: user.plan === 'free' ? user.dailyRequests : user.monthlyRequests,
      limit: user.plan === 'free' ? FREE_DAILY_LIMIT : user.plan === 'basic' ? BASIC_MONTHLY_LIMIT : null,
      limitPeriod: user.plan === 'free' ? 'day' : 'month',
      planExpiresAt: user.planExpiresAt ?? null,
      requestCredits: db.getPlanBalance(user).requestCredits,
      creditExpiresAt: db.getPlanBalance(user).creditExpiresAt,
      remainingRequests: db.getPlanBalance(user).remainingRequests,
      isSuspended: Boolean(user.isSuspended)
    };
  });

  return Response.json({
    success: true,
    users,
    requestedBy: adminUser.email
  }, { headers: { 'Cache-Control': 'no-store' } });
}

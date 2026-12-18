import { sessionAuthMiddleware } from '@middlewares/authMiddleware';
import { readJsonBodyLimited } from '@utils/request.util';
import { ForbiddenError, InvalidParameterError, NotFoundError } from '@errors/index';
import type { PlanType, UserRole } from '@models/User';
import { db, BASIC_MONTHLY_LIMIT, FREE_DAILY_LIMIT } from '@utils/db.util';
import { normalizeEmail } from '@utils/dataCrypto.util';

const plans = new Set<PlanType>(['free', 'basic', 'gold']);
const roles = new Set<UserRole>(['public', 'admin']);

function canManage(actorRole: UserRole, targetRole: UserRole): boolean {
  return actorRole === 'owner' ? targetRole !== 'owner' : actorRole === 'admin' && targetRole === 'public';
}

function serializeUser(user: NonNullable<ReturnType<typeof db.findById>>) {
  const current = db.refreshUserSuspension(db.refreshUserPlan(user));
  return {
    id: current.id,
    email: current.email,
    name: current.name ?? null,
    picture: current.picture ?? null,
    role: current.role,
    plan: current.plan,
    planExpiresAt: current.planExpiresAt ?? null,
    requestCredits: db.getPlanBalance(current).requestCredits,
    creditExpiresAt: db.getPlanBalance(current).creditExpiresAt,
    remainingRequests: db.getPlanBalance(current).remainingRequests,
    isSuspended: Boolean(current.isSuspended),
    suspensionType: current.isSuspended ? current.suspensionType ?? 'permanent' : null,
    suspendedUntil: current.isSuspended && current.suspensionType === 'temporary' ? current.suspendedUntil ?? null : null,
    suspensionReason: current.suspensionReason ?? '',
    dailyRequests: current.dailyRequests,
    dailyQuotaUsed: current.dailyQuotaUsed ?? 0,
    monthlyRequests: current.monthlyRequests,
    requestsUsed: current.plan === 'free' ? current.dailyRequests : current.monthlyRequests,
    limit: current.plan === 'free' ? FREE_DAILY_LIMIT : current.plan === 'basic' ? BASIC_MONTHLY_LIMIT : null,
    apiKeyRotatedAt: current.apiKeyRotatedAt ?? null,
    apiKeyRotationCount: current.apiKeyRotationCount ?? 0,
    apiKey: current.apiKey
  };
}

export async function adminUserDetailRoute(req: Request, url: URL): Promise<Response> {
  const actor = sessionAuthMiddleware(req, ['admin', 'owner']);
  let id: string;
  try {
    id = decodeURIComponent(url.pathname.slice('/api/admin/users/'.length));
  } catch {
    throw new InvalidParameterError('Identificador do usuário inválido.');
  }
  if (!id || id.includes('/')) throw new InvalidParameterError('Identificador do usuário inválido.');

  const existingTarget = db.findById(id);
  if (!existingTarget) throw new NotFoundError('Usuário não encontrado.');
  if (!canManage(actor.role, existingTarget.role) || existingTarget.id === actor.id) {
    throw new ForbiddenError('Você não tem permissão para gerenciar esta conta.');
  }

  if (req.method === 'GET') {
    return Response.json({ success: true, user: serializeUser(existingTarget) }, { headers: { 'Cache-Control': 'no-store' } });
  }

  if (req.method === 'DELETE') {
    const deleted = await db.deleteUserById(existingTarget.id);
    return Response.json({ success: deleted });
  }

  if (req.method !== 'PATCH') throw new InvalidParameterError('Método não suportado.');
  const body:any = await readJsonBodyLimited(req, 64 * 1024).catch((e:any)=>{ if(e?.statusCode===413) throw e; return null; });
  if (!body || typeof body !== 'object') throw new InvalidParameterError('Dados do usuário inválidos.');
  const target = { ...existingTarget };

  if (typeof body.email === 'string') {
    const email = normalizeEmail(body.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new InvalidParameterError('Informe um e-mail válido.');
    const ownerEmailReserved = process.env.OWNER_EMAIL?.trim().toLowerCase();
    if (ownerEmailReserved && email === ownerEmailReserved && actor.role !== 'owner') {
      throw new ForbiddenError('Este e-mail é reservado à conta proprietária.');
    }
    const existing = db.findByEmail(email);
    if (existing && existing.id !== target.id) throw new InvalidParameterError('Este e-mail já está em uso.');
    target.email = email;
  }

  let planChange: { plan: PlanType; planExpiresAt?: string } | undefined;
  if (body.plan !== undefined) {
    if (!plans.has(body.plan)) throw new InvalidParameterError('Plano inválido.');
    if (body.plan !== 'free' && typeof body.planExpiresAt === 'string' && body.planExpiresAt) {
      const expiry = new Date(body.planExpiresAt);
      if (Number.isNaN(expiry.getTime())) throw new InvalidParameterError('Data de validade inválida.');
      planChange = { plan: body.plan, planExpiresAt: expiry.toISOString() };
    } else {
      planChange = { plan: body.plan };
    }
  } else if (typeof body.planExpiresAt === 'string') {
    const expiry = new Date(body.planExpiresAt);
    if (Number.isNaN(expiry.getTime())) throw new InvalidParameterError('Data de validade inválida.');
    target.planExpiresAt = expiry.toISOString();
    if ((target.requestCredits ?? 0) > 0 && expiry.getTime() > Date.now()) {
      const creditExpiry = target.creditExpiresAt ? Date.parse(target.creditExpiresAt) : NaN;
      if (!Number.isFinite(creditExpiry) || expiry.getTime() > creditExpiry) {
        target.creditExpiresAt = expiry.toISOString();
      }
    }
  }

  if (body.role !== undefined) {
    if (actor.role !== 'owner' || !roles.has(body.role)) throw new ForbiddenError('Somente a conta proprietária pode alterar cargos.');
    target.role = body.role;
  }
  if (typeof body.isSuspended === 'boolean') {
    target.isSuspended = body.isSuspended;
    if (body.isSuspended) {
      const type = body.suspensionType === undefined ? (target.suspensionType ?? 'permanent') : body.suspensionType;
      if (type !== 'temporary' && type !== 'permanent') throw new InvalidParameterError('Tipo de suspensão inválido.');
      target.suspensionType = type;
      target.suspensionReason = typeof body.suspensionReason === 'string'
        ? body.suspensionReason.trim().slice(0, 500)
        : target.suspensionReason || 'Suspenso pela administração';
      if (type === 'temporary') {
        if (typeof body.suspendedUntil !== 'string') throw new InvalidParameterError('Informe a data e hora para o fim da suspensão temporária.');
        const expiry = Date.parse(body.suspendedUntil);
        if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new InvalidParameterError('O fim da suspensão deve ser uma data futura válida.');
        target.suspendedUntil = new Date(expiry).toISOString();
      } else {
        target.suspendedUntil = undefined;
      }
    } else {
      target.suspensionType = undefined;
      target.suspendedUntil = undefined;
      target.suspensionReason = undefined;
    }
  }
  for (const field of ['dailyRequests', 'monthlyRequests'] as const) {
    if (body[field] !== undefined) {
      const value = Number(body[field]);
      if (!Number.isSafeInteger(value) || value < 0) throw new InvalidParameterError(`Valor inválido para ${field}.`);
      target[field] = value;
    }
  }
  if (body.dailyQuotaUsed !== undefined) {
    const value = Number(body.dailyQuotaUsed);
    if (!Number.isSafeInteger(value) || value < 0) throw new InvalidParameterError('Valor inválido para dailyQuotaUsed.');
    target.dailyQuotaUsed = Math.min(FREE_DAILY_LIMIT, value);
  } else if (body.dailyRequests !== undefined) {
    // Liberar/ajustar o contador do dia ajusta junto a cota consumida,
    // senão a liberação não teria efeito no limite do plano Free.
    target.dailyQuotaUsed = Math.min(FREE_DAILY_LIMIT, target.dailyRequests);
  }

  if (body.requestCredits !== undefined) {
    const value = Number(body.requestCredits);
    if (!Number.isSafeInteger(value) || value < 0) throw new InvalidParameterError('Valor inválido para os créditos.');
    target.requestCredits = value;
    if (value > 0 && !target.creditExpiresAt) {
      target.creditExpiresAt = target.planExpiresAt && Date.parse(target.planExpiresAt) > Date.now()
        ? target.planExpiresAt
        : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    }
  }

  if (planChange) {
    await db.applyPlanChange(target, planChange.plan, { planExpiresAt: planChange.planExpiresAt });
  } else {
    await db.saveUser(target);
  }

  if (body.rotateApiKey === true) {
    // Mesmo método/auditoria da rotação do próprio usuário, sem cooldown:
    // rotação administrativa é ação de emergência. canManage e a proibição
    // de gerenciar a si mesmo já foram verificados acima. A rotação vem
    // depois de salvar os demais campos para a cópia antiga nunca
    // ressuscitar a chave revogada.
    await db.rotateApiKey(target.id, actor.id, { bypassCooldown: true });
  }

  const current = db.findById(target.id) ?? target;
  return Response.json({ success: true, user: serializeUser(current) }, { headers: { 'Cache-Control': 'no-store' } });
}

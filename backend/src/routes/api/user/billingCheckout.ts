import { sessionAuthMiddleware } from '@middlewares/authMiddleware';
import { readJsonBodyLimited } from '@utils/request.util';
import { billingService } from '@modules/billing/billing.service';
import { db } from '@utils/db.util';

export async function billingCheckoutRoute(req: Request): Promise<Response> {
  const user = db.refreshUserPlan(sessionAuthMiddleware(req));
  const body:any = await readJsonBodyLimited(req, 16 * 1024).catch((e:any)=>{ if(e?.statusCode===413) throw e; return null; });
  const checkout = await billingService.createCheckout(user, body?.plan);
  return Response.json({ success: true, ...checkout }, { headers: { 'Cache-Control': 'no-store' } });
}

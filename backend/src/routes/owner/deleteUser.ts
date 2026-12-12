import { ForbiddenError, InvalidParameterError, NotFoundError } from '@errors/index';
import { sessionAuthMiddleware } from '@middlewares/authMiddleware';
import { db } from '@utils/db.util';
import { readJsonBodyLimited } from '@utils/request.util';

export async function deleteUserRoute(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'DELETE' && req.method !== 'POST') {
    throw new InvalidParameterError('Método não suportado. Use DELETE ou POST.');
  }

  const ownerUser = sessionAuthMiddleware(req, ['owner']);

  let userIdToDelete = url.searchParams.get('id');
  if (!userIdToDelete && (req.method === 'POST' || req.headers.get('content-type')?.includes('json'))) {
    const body = await readJsonBodyLimited(req, 16 * 1024).catch((e:any)=>{ if(e?.statusCode===413) throw e; return null; }) as { id?: unknown } | null;
    if (typeof body?.id === 'string') userIdToDelete = body.id;
  }

  if (typeof userIdToDelete !== 'string' || !userIdToDelete.trim()) {
    throw new InvalidParameterError('ID do usuário não fornecido.');
  }

  const normalizedId = userIdToDelete.trim();
  const target = db.findById(normalizedId);
  if (!target) throw new NotFoundError('Usuário não encontrado.');
  if (target.id === ownerUser.id) {
    throw new ForbiddenError('Você não pode excluir a sua própria conta.');
  }
  if (target.role === 'owner') {
    throw new ForbiddenError('Você não pode excluir a conta de outro owner.');
  }
  const deleted = await db.deleteUserById(normalizedId);

  return Response.json({
    success: deleted,
    message: deleted ? `Usuário ID '${normalizedId}' excluído.` : 'Usuário não encontrado.',
    executedBy: ownerUser.email
  }, { status: deleted ? 200 : 404, headers: { 'Cache-Control': 'no-store' } });
}

import { sessionAuthMiddleware } from '@middlewares/authMiddleware';
import { readJsonBodyLimited } from '@utils/request.util';
import { InvalidParameterError } from '@errors/index';
import { db } from '@utils/db.util';

/**
 * Rotação da própria chave de API em caso de vazamento.
 *
 * Somente sessão autenticada (com origem confiável e CSRF, via
 * sessionAuthMiddleware): a chave de API nunca autentica esta rota, para
 * quem obteve a chave vazada não conseguir rotacioná-la e trancar o dono
 * para fora. A chave anterior é revogada imediatamente, sem janela de
 * graça, e a nova é devolvida uma única vez nesta resposta.
 */
export async function userKeyRotateRoute(req: Request): Promise<Response> {
  const user = sessionAuthMiddleware(req);

  const body:any = await readJsonBodyLimited(req, 16 * 1024).catch((e:any)=>{ if(e?.statusCode===413) throw e; return null; });
  if (!body || typeof body !== 'object' || body.confirm !== true) {
    throw new InvalidParameterError(
      'Confirme a rotação enviando { "confirm": true }. A chave atual deixará de funcionar imediatamente.'
    );
  }

  const rotated = await db.rotateApiKey(user.id, user.id);

  return Response.json(
    {
      success: true,
      apiKey: rotated.apiKey,
      rotatedAt: rotated.rotatedAt,
      rotationCount: rotated.rotationCount,
      message:
        'Chave rotacionada. A chave anterior foi revogada imediatamente e não funciona mais. Atualize suas integrações com a nova chave.'
    },
    {
      status: 200,
      headers: { 'Cache-Control': 'no-store' }
    }
  );
}

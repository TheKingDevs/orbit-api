import { authMiddleware } from '@middlewares/authMiddleware';
import { DangerError, InvalidParameterError } from '@errors/index';
import { jsonResponse } from '@utils/request.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { hashOwnerKey, jobQueue } from '@services/jobQueue.service';
import { generateImage } from '@services/imageGeneration.service';
import { parseImageGenerationBody } from '@routes/api/ai/image';
import type { User } from '@models/User';

/**
 * Trabalhos de geração de imagem.
 *
 * POST /api/ai/image/jobs devolve 202 na hora com o id do trabalho; o
 * trabalho é executado pelo worker da fila (1 por vez, o que serializa as
 * gerações e garante o intervalo mínimo do nível gratuito sem corrida) e
 * o andamento é consultado por GET /api/ai/image/jobs/:id — sem nenhum
 * progresso inventado, só o estado real, a posição real na fila e os
 * instantes reais. DELETE cancela. O POST síncrono /api/ai/image continua
 * como legado.
 *
 * Cobrança: só o POST consome 1 requisição do plano. As consultas de
 * status (GET) e o cancelamento (DELETE) usam autenticação sem consumo
 * (authMiddleware com consumeToken=false), então o polling a cada 2s não
 * cobra nada e não aparece no histórico de uso.
 */

// A consulta antiga /api/ai/image/status (410) foi removida: o andamento
// agora é consultado por GET /api/ai/image/jobs/:id. Caminhos desconhecidos
// continuam devolvendo 404 pelo roteador.

function ownerKeyHash(req: Request, user: User): string {
  const apiKey = req.headers.get('x-apikey') || req.headers.get('x-api-key');
  return hashOwnerKey(apiKey?.trim() ? apiKey.trim() : `session:${user.id}`);
}

function jobIdFromPath(url: URL): string {
  const id = url.pathname.split('/').pop() ?? '';
  if (!id) throw new DangerError('Trabalho não encontrado.', 404);
  return id;
}

export async function submitImageJobRoute(req: Request): Promise<Response> {
  if (req.method !== 'POST') throw new DangerError('Método não permitido. Use POST.', 405);
  const user = authMiddleware(req);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    throw new InvalidParameterError('Envie um corpo JSON válido.');
  }

  const params = parseImageGenerationBody(body);
  const baseUrl = resolvePublicBaseUrl(req, new URL(req.url));
  const ownerHash = ownerKeyHash(req, user);
  const job = jobQueue.submit('image-generation', ownerHash, ({ signal }) =>
    generateImage(params, { baseUrl, signal })
  );
  return jsonResponse({ success: true, job }, 202);
}

export async function getImageJobRoute(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'GET') throw new DangerError('Método não permitido. Use GET.', 405);
  const user = authMiddleware(req, undefined, false);
  const job = jobQueue.get(jobIdFromPath(url), ownerKeyHash(req, user));
  if (!job) throw new DangerError('Trabalho não encontrado.', 404);
  return jsonResponse({ success: true, job });
}

export async function cancelImageJobRoute(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'DELETE') throw new DangerError('Método não permitido. Use DELETE.', 405);
  const user = authMiddleware(req, undefined, false);
  const job = jobQueue.cancel(jobIdFromPath(url), ownerKeyHash(req, user));
  if (!job) throw new DangerError('Trabalho não encontrado.', 404);
  return jsonResponse({ success: true, job });
}

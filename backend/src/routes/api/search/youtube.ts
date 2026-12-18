import { authMiddleware } from '@middlewares/authMiddleware';
import { InvalidParameterError } from '@errors/index';
import { assertReadMethod, jsonResponse, readRequestParam } from '@utils/request.util';
import { devWorldBRService } from '@services/devworldbr.service';

/** limit da busca: inteiro de 1 a 50, padrão 20; fora disso é erro simples. */
export async function readSearchLimit(req: Request, url: URL): Promise<number> {
  const raw = await readRequestParam(req, url, ['limit']);
  if (raw === undefined) return 20;
  if (!/^\d+$/.test(raw)) {
    throw new InvalidParameterError('O parâmetro "limit" deve ser um número inteiro entre 1 e 50.');
  }
  const limit = Number(raw);
  if (limit < 1 || limit > 50) {
    throw new InvalidParameterError('O parâmetro "limit" deve ser um número inteiro entre 1 e 50.');
  }
  return limit;
}

export async function ytSearchRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);
  const query = await readRequestParam(req, url, ['query', 'q', 'search', 'term']);
  const limit = await readSearchLimit(req, url);
  return jsonResponse(await devWorldBRService.ytSearch(query, limit));
}

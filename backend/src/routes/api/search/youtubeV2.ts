import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod, jsonResponse, readRequestParam } from '@utils/request.util';
import { devWorldBRService } from '@services/devworldbr.service';
import { readSearchLimit } from './youtube';

export async function ytSearchV2Route(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);
  const query = await readRequestParam(req, url, ['query', 'q', 'search', 'term']);
  const limit = await readSearchLimit(req, url);
  return jsonResponse(await devWorldBRService.ytSearchV2(query, limit));
}

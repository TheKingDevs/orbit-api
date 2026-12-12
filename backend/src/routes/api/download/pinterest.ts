import { DownloaderService } from '@services/downloader.service';
import { ValidatorUtil } from '@utils/validator.util';
import { authMiddleware } from '@middlewares/authMiddleware';
import { InvalidParameterError, WarningError } from '@errors/index';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';

const downloaderService = new DownloaderService();

export async function downloadPinterestRoute(req: Request, url: URL): Promise<Response> {
  authMiddleware(req);

  const search = url.searchParams.get('query') ||
    url.searchParams.get('q') ||
    url.searchParams.get('search') ||
    url.searchParams.get('termo');

  if (search && search.trim()) {
    // A busca de pins por termo dependia de um serviço externo pago e não
    // tem fonte gratuita equivalente: a página de busca não expõe os pins
    // no HTML. O download por URL do pin continua funcionando.
    throw new WarningError(
      'A busca de pins por termo foi descontinuada. Baixe a mídia informando a URL do pin (?url=...&type=image).',
      410
    );
  }

  const mediaUrl = url.searchParams.get('url') || url.searchParams.get('URL');
  const typeParam = url.searchParams.get('type') || 'image';

  if (!['image', 'gif', 'video'].includes(typeParam)) {
    throw new InvalidParameterError("O parâmetro 'type' é obrigatório para o Pinterest e deve ser: 'image', 'gif' ou 'video'. Exemplo: ?type=image");
  }

  const dto = ValidatorUtil.validateDownloadPayload({
    url: mediaUrl,
    platform: 'pinterest',
    type: typeParam
  });

  const result = await downloaderService.processDownload(dto, {
    baseUrl: resolvePublicBaseUrl(req, url)
  });

  return Response.json(result, { status: 200 });
}

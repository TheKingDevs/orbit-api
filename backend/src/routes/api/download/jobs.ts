import { authMiddleware } from '@middlewares/authMiddleware';
import { DangerError, InvalidParameterError } from '@errors/index';
import { jsonResponse } from '@utils/request.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { ValidatorUtil } from '@utils/validator.util';
import { hashOwnerKey, jobQueue } from '@services/jobQueue.service';
import { DownloaderService } from '@services/downloader.service';
import { spotifyService } from '@services/spotify.service';
import type { DownloadRequestDTO } from '@apptypes/download.type';
import type { User } from '@models/User';

/**
 * Trabalhos de download (genéricos por plataforma).
 *
 * POST /api/download/jobs devolve 202 na hora; o download roda em um dos
 * 3 workers da fila e o andamento é consultado por
 * GET /api/download/jobs/:id — só estado real, posição real na fila e
 * instantes reais, sem progresso inventado. DELETE cancela. As rotas
 * síncronas de download continuam como legado.
 *
 * Cobrança: só o POST consome 1 requisição do plano. GET e DELETE usam
 * autenticação sem consumo, então o polling não cobra nada.
 */

const downloaderService = new DownloaderService();

const JOB_PLATFORMS = ['spotify', 'soundcloud', 'play_audio', 'play_video', 'ytdl_audio', 'ytdl_video'] as const;
type JobPlatform = (typeof JOB_PLATFORMS)[number];

function ownerKeyHash(req: Request, user: User): string {
  const apiKey = req.headers.get('x-apikey') || req.headers.get('x-api-key');
  return hashOwnerKey(apiKey?.trim() ? apiKey.trim() : `session:${user.id}`);
}

function jobIdFromPath(url: URL): string {
  const id = url.pathname.split('/').pop() ?? '';
  if (!id) throw new DangerError('Trabalho não encontrado.', 404);
  return id;
}

interface ParsedDownloadJob {
  platform: JobPlatform;
  dto: DownloadRequestDTO | null;
  url: string;
  name?: string;
}

function parseDownloadJobBody(body: Record<string, unknown>): ParsedDownloadJob {
  const platform = body.platform;
  if (typeof platform !== 'string' || !(JOB_PLATFORMS as readonly string[]).includes(platform)) {
    throw new InvalidParameterError(`O campo "platform" deve ser um dos valores: ${JOB_PLATFORMS.join(', ')}.`);
  }
  const jobPlatform = platform as JobPlatform;

  if (jobPlatform === 'spotify') {
    // Link da faixa ou pesquisa pelo nome da música.
    const spotifyUrl = typeof body.url === 'string' ? body.url.trim() : '';
    const spotifyName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!spotifyUrl && !spotifyName) {
      throw new InvalidParameterError('Informe "url" (link da faixa) ou "name" (nome da música) para a plataforma spotify.');
    }
    return { platform: jobPlatform, dto: null, url: spotifyUrl, name: spotifyName };
  }

  if (jobPlatform === 'play_audio' || jobPlatform === 'play_video') {
    if (typeof body.name !== 'string' || !body.name.trim()) {
      throw new InvalidParameterError('O campo "name" é obrigatório para play áudio/vídeo.');
    }
    const dto = ValidatorUtil.validateDownloadPayload({
      name: body.name.trim().slice(0, 500),
      platform: 'youtube',
      type: jobPlatform === 'play_audio' ? 'audio' : 'video'
    });
    return { platform: jobPlatform, dto, url: '' };
  }

  if (typeof body.url !== 'string' || !body.url.trim()) {
    throw new InvalidParameterError('O campo "url" é obrigatório para esta plataforma.');
  }
  const dto = ValidatorUtil.validateDownloadPayload({
    url: body.url.trim(),
    platform: jobPlatform === 'soundcloud' ? 'soundcloud' : 'youtube',
    type: jobPlatform === 'ytdl_video' ? 'video' : 'audio'
  });
  return { platform: jobPlatform, dto, url: body.url.trim() };
}

async function runDownloadJob(parsed: ParsedDownloadJob, baseUrl: string): Promise<unknown> {
  if (parsed.platform === 'spotify') {
    const result = parsed.url
      ? await spotifyService.downloadTrack(parsed.url)
      : await spotifyService.downloadByName(parsed.name ?? '');
    return {
      success: true,
      message: 'link do áudio pronto para baixar!',
      mediaType: 'audio',
      downloadUrl: `${baseUrl}/storage/${result.stored.filename}`,
      thumbnail: result.metadata.thumbnail,
      metadata: {
        title: result.metadata.title || 'Spotify Audio',
        duration: result.metadata.duration || 0,
        author: result.metadata.author || 'Spotify',
        thumbnail: result.metadata.thumbnail
      }
    };
  }
  if (!parsed.dto) throw new InvalidParameterError('Parâmetros de download inválidos.');
  return downloaderService.processDownload(parsed.dto, { baseUrl });
}

export async function submitDownloadJobRoute(req: Request): Promise<Response> {
  if (req.method !== 'POST') throw new DangerError('Método não permitido. Use POST.', 405);
  const user = authMiddleware(req);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    throw new InvalidParameterError('Envie um corpo JSON válido.');
  }

  const parsed = parseDownloadJobBody(body);
  const baseUrl = resolvePublicBaseUrl(req, new URL(req.url));
  const ownerHash = ownerKeyHash(req, user);
  const job = jobQueue.submit('download', ownerHash, () => runDownloadJob(parsed, baseUrl));
  return jsonResponse({ success: true, job }, 202);
}

export async function getDownloadJobRoute(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'GET') throw new DangerError('Método não permitido. Use GET.', 405);
  const user = authMiddleware(req, undefined, false);
  const job = jobQueue.get(jobIdFromPath(url), ownerKeyHash(req, user));
  if (!job) throw new DangerError('Trabalho não encontrado.', 404);
  return jsonResponse({ success: true, job });
}

export async function cancelDownloadJobRoute(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'DELETE') throw new DangerError('Método não permitido. Use DELETE.', 405);
  const user = authMiddleware(req, undefined, false);
  const job = jobQueue.cancel(jobIdFromPath(url), ownerKeyHash(req, user));
  if (!job) throw new DangerError('Trabalho não encontrado.', 404);
  return jsonResponse({ success: true, job });
}

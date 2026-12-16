import { authMiddleware } from '@middlewares/authMiddleware';
import { DangerError, InvalidParameterError } from '@errors/index';
import { jsonResponse, readJsonBodyLimited } from '@utils/request.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { ValidatorUtil } from '@utils/validator.util';
import { hashOwnerKey, jobQueue, type JobType } from '@services/jobQueue.service';
import { generateImage } from '@services/imageGeneration.service';
import { DownloaderService } from '@services/downloader.service';
import { spotifyService } from '@services/spotify.service';
import { btchDownloaderService } from '@services/btchDownloader.service';
import { devWorldBRService } from '@services/devworldbr.service';
import { downloadCapCut } from '@routes/api/download/capcut';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import { parseImageGenerationBody } from '@routes/api/ai/image';
import type { DownloadRequestDTO } from '@apptypes/download.type';
import type { User } from '@models/User';

/**
 * Trabalhos assíncronos (endpoint único).
 *
 * POST /api/jobs cria um trabalho e devolve 202 na hora com o id:
 * - { type: "image", prompt, width?, height?, seed?, model? }
 *   ("image-generation" é aceito como alias de "image")
 * - { type: "download", platform, url?, name?, mediaType? }
 *   Todas as plataformas de download têm caminho assíncrono: mídia
 *   grande/longa não cabe em 3-5s de resposta síncrona, então o
 *   trabalho responde na hora e o resultado vem da consulta, com
 *   estado real. `mediaType` é o mesmo `type` dos recursos
 *   síncronos (image/video/gif/album/auto, conforme a plataforma).
 *
 * GET /api/jobs lista os trabalhos do próprio usuário (mais recentes
 * primeiro; ?limit= de 1 a 50, padrão 20). GET /api/jobs/:id devolve o
 * andamento real de um trabalho e DELETE /api/jobs/:id cancela. Só
 * estado real, posição real na fila e instantes reais — nenhum campo
 * de progresso inventado. As rotas síncronas continuam como legado.
 *
 * O dono é o usuário (hash de `user:<id>`), não a chave de API: sessão
 * e chave veem os mesmos trabalhos e a rotação de chave não os perde.
 * Trabalho de outro dono devolve 404, nunca 403.
 *
 * Cobrança: só o POST consome 1 requisição do plano, e só depois que o
 * corpo é validado e a fila confirma que cabe — parâmetro inválido
 * (422) e fila cheia (429) não consomem cota. GET (lista e status) e
 * DELETE usam autenticação sem consumo, então o polling não cobra nada.
 *
 * As rotas antigas por recurso (/api/ai/image/jobs e
 * /api/download/jobs, inclusive /:id) foram removidas e respondem
 * 410 Gone apontando para este endpoint.
 */

const downloaderService = new DownloaderService();

const JOB_PLATFORMS = [
  'spotify', 'soundcloud', 'play_audio', 'play_video', 'ytdl_audio', 'ytdl_video',
  'instagram', 'pinterest', 'facebook', 'tiktok_video', 'tiktok_audio', 'tiktok_images',
  'threads', 'twitter', 'capcut', 'google-drive'
] as const;
type JobPlatform = (typeof JOB_PLATFORMS)[number];

/** Tipos de mídia aceitos por plataforma (mesmos dos recursos síncronos). */
const JOB_MEDIA_TYPES: Partial<Record<JobPlatform, { allowed: string[]; fallback: string }>> = {
  instagram: { allowed: ['image', 'video', 'album'], fallback: 'video' },
  pinterest: { allowed: ['image', 'gif', 'video'], fallback: 'image' },
  facebook: { allowed: ['video', 'image'], fallback: 'video' },
  threads: { allowed: ['auto', 'video', 'image'], fallback: 'auto' },
  twitter: { allowed: ['auto', 'video', 'image'], fallback: 'auto' }
};

const LIST_LIMIT_DEFAULT = 20;
const LIST_LIMIT_MAX = 50;

function ownerHash(user: User): string {
  return hashOwnerKey(`user:${user.id}`);
}

function jobIdFromPath(url: URL): string {
  const rest = url.pathname.slice('/api/jobs/'.length);
  if (!rest || rest.includes('/')) throw new DangerError('Trabalho não encontrado.', 404);
  return rest;
}

function parseListLimit(url: URL): number {
  const raw = url.searchParams.get('limit');
  if (raw === null) return LIST_LIMIT_DEFAULT;
  if (!/^\d+$/.test(raw)) {
    throw new InvalidParameterError(`O parâmetro "limit" deve ser um número inteiro entre 1 e ${LIST_LIMIT_MAX}.`);
  }
  const limit = Number(raw);
  if (limit < 1 || limit > LIST_LIMIT_MAX) {
    throw new InvalidParameterError(`O parâmetro "limit" deve ser um número inteiro entre 1 e ${LIST_LIMIT_MAX}.`);
  }
  return limit;
}

interface ParsedDownloadJob {
  platform: JobPlatform;
  dto: DownloadRequestDTO | null;
  url: string;
  name?: string;
  mediaType?: string;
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
  const url = body.url.trim();

  // Plataformas com tipo de mídia: valida o tipo e o link já na
  // criação, para parâmetro inválido responder 422 sem consumir cota
  // nem ocupar a fila.
  const mediaRule = JOB_MEDIA_TYPES[jobPlatform];
  if (mediaRule) {
    const mediaType = typeof body.mediaType === 'string' && body.mediaType.trim()
      ? body.mediaType.trim()
      : mediaRule.fallback;
    if (!mediaRule.allowed.includes(mediaType)) {
      throw new InvalidParameterError(
        `O campo "mediaType" desta plataforma deve ser: ${mediaRule.allowed.join(', ')}.`
      );
    }
    if (jobPlatform === 'threads' || jobPlatform === 'twitter') {
      validateSafeUrl(url, { platform: jobPlatform, fieldName: 'url' });
      return { platform: jobPlatform, dto: null, url, mediaType };
    }
    const dto = ValidatorUtil.validateDownloadPayload({
      url,
      platform: jobPlatform,
      type: mediaType
    });
    return { platform: jobPlatform, dto, url, mediaType };
  }

  if (jobPlatform === 'tiktok_video' || jobPlatform === 'tiktok_audio') {
    const dto = ValidatorUtil.validateDownloadPayload({
      url,
      platform: 'tiktok',
      type: jobPlatform === 'tiktok_video' ? 'video' : 'audio'
    });
    return { platform: jobPlatform, dto, url };
  }
  if (jobPlatform === 'tiktok_images') {
    validateSafeUrl(url, { platform: 'tiktok', fieldName: 'url' });
    return { platform: jobPlatform, dto: null, url };
  }
  if (jobPlatform === 'capcut') {
    validateSafeUrl(url, { platform: 'capcut', fieldName: 'url' });
    return { platform: jobPlatform, dto: null, url };
  }
  if (jobPlatform === 'google-drive') {
    validateSafeUrl(url, { platform: 'google-drive', fieldName: 'url' });
    return { platform: jobPlatform, dto: null, url };
  }

  const dto = ValidatorUtil.validateDownloadPayload({
    url,
    platform: jobPlatform === 'soundcloud' ? 'soundcloud' : 'youtube',
    type: jobPlatform === 'ytdl_video' ? 'video' : 'audio'
  });
  return { platform: jobPlatform, dto, url };
}

async function runDownloadJob(parsed: ParsedDownloadJob, baseUrl: string, signal: AbortSignal): Promise<unknown> {
  if (parsed.platform === 'spotify') {
    const result = parsed.url
      ? await spotifyService.downloadTrack(parsed.url, { signal })
      : await spotifyService.downloadByName(parsed.name ?? '', { signal });
    return {
      success: true,
      message: 'link do áudio pronto para baixar!',
      mediaType: 'audio',
      downloadUrl: `${baseUrl}/storage/${result.stored.filename}`,
      thumbnail: result.metadata.thumbnail,
      metadata: {
        title: result.metadata.title,
        duration: result.metadata.duration,
        author: result.metadata.author,
        thumbnail: result.metadata.thumbnail
      }
    };
  }
  if (parsed.platform === 'threads' || parsed.platform === 'twitter' || parsed.platform === 'google-drive') {
    return btchDownloaderService.download(
      parsed.platform,
      parsed.url,
      (parsed.mediaType ?? 'auto') as 'auto' | 'video' | 'image',
      baseUrl
    );
  }
  if (parsed.platform === 'tiktok_images') {
    return devWorldBRService.tiktokImages(parsed.url);
  }
  if (parsed.platform === 'capcut') {
    return downloadCapCut(parsed.url, baseUrl);
  }
  if (!parsed.dto) throw new InvalidParameterError('Parâmetros de download inválidos.');
  return downloaderService.processDownload(parsed.dto, { baseUrl, signal });
}

interface ParsedJob {
  jobType: JobType;
  run: (signal: AbortSignal) => Promise<unknown>;
}

function parseJobBody(body: Record<string, unknown>, baseUrl: string): ParsedJob {
  const type = body.type;
  if (type === 'image' || type === 'image-generation') {
    const params = parseImageGenerationBody(body);
    return {
      jobType: 'image-generation',
      run: (signal) => generateImage(params, { baseUrl, signal })
    };
  }
  if (type === 'download') {
    const parsed = parseDownloadJobBody(body);
    return {
      jobType: 'download',
      run: (signal) => runDownloadJob(parsed, baseUrl, signal)
    };
  }
  throw new InvalidParameterError(
    'O campo "type" deve ser "image" (geração de imagem; "image-generation" também é aceito) ou "download".'
  );
}

export async function submitJobRoute(req: Request): Promise<Response> {
  if (req.method !== 'POST') throw new DangerError('Método não permitido. Use POST para criar ou GET para listar.', 405);

  // Autentica sem consumir: a cota só é cobrada depois da validação do
  // corpo e da confirmação de espaço na fila (ver cabeçalho do arquivo).
  const user = authMiddleware(req, undefined, false);

  let body: unknown;
  try {
    body = await readJsonBodyLimited(req, 64 * 1024);
  } catch (error) {
    if (error instanceof DangerError && error.statusCode === 413) throw error;
    throw new InvalidParameterError('Envie um corpo JSON válido.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InvalidParameterError('Envie um corpo JSON válido.');
  }

  const baseUrl = resolvePublicBaseUrl(req, new URL(req.url));
  const parsed = parseJobBody(body as Record<string, unknown>, baseUrl);
  const owner = ownerHash(user);
  jobQueue.assertCanSubmit(parsed.jobType, owner);

  // Sem nenhum await entre a checagem de capacidade, o consumo e o
  // enfileiramento: nenhum outro envio ocupa a vaga no meio do caminho.
  authMiddleware(req);
  const job = jobQueue.submit(parsed.jobType, owner, ({ signal }) => parsed.run(signal));
  return jsonResponse({ success: true, job }, 202);
}

export async function listJobsRoute(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'GET') throw new DangerError('Método não permitido. Use GET para listar ou POST para criar.', 405);
  const user = authMiddleware(req, undefined, false);
  const limit = parseListLimit(url);
  const jobs = jobQueue.list(ownerHash(user), limit);
  return jsonResponse({ success: true, jobs });
}

export async function getJobRoute(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'GET') throw new DangerError('Método não permitido. Use GET para consultar ou DELETE para cancelar.', 405);
  const user = authMiddleware(req, undefined, false);
  const job = jobQueue.get(jobIdFromPath(url), ownerHash(user));
  if (!job) throw new DangerError('Trabalho não encontrado.', 404);
  return jsonResponse({ success: true, job });
}

export async function cancelJobRoute(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'DELETE') throw new DangerError('Método não permitido. Use DELETE.', 405);
  const user = authMiddleware(req, undefined, false);
  const job = jobQueue.cancel(jobIdFromPath(url), ownerHash(user));
  if (!job) throw new DangerError('Trabalho não encontrado.', 404);
  return jsonResponse({ success: true, job });
}

/** Rotas antigas por recurso: removidas, respondem 410 apontando para o endpoint único. */
export function legacyJobsRoute(): never {
  throw new DangerError(
    'Este endereço foi removido. Crie trabalhos em POST /api/jobs (JSON com "type": "image" ou "download"), liste em GET /api/jobs e consulte ou cancele em GET/DELETE /api/jobs/:id.',
    410
  );
}

import { authMiddleware } from '@middlewares/authMiddleware';
import { DangerError, InvalidParameterError } from '@errors/index';
import { assertSearchNameLength, jsonResponse, readJsonBodyLimited } from '@utils/request.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { ValidatorUtil } from '@utils/validator.util';
import { hashOwnerKey, jobQueue, type JobType } from '@services/jobQueue.service';
import { generateImage } from '@services/imageGeneration.service';
import { DownloaderService } from '@services/downloader.service';
import { spotifyService } from '@services/spotify.service';
import { storageService } from '@services/storage.service';
import { btchDownloaderService } from '@services/btchDownloader.service';
import { devWorldBRService } from '@services/devworldbr.service';
import { downloadCapCut } from '@routes/api/download/capcut';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import { parseImageGenerationBody } from '@routes/api/ai/image';
import type { DownloadRequestDTO } from '@apptypes/download.type';
import type { User } from '@models/User';
import { TranscriptionService } from '@services/transcription.service';
import { SummarizationService } from '@services/summarization.service';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { getTempDir } from '@utils/temp.util';
import { isDegenerateTranscript } from '@utils/transcriptionQuality.util';
import { runWithCacheHitTracking } from '@utils/cacheHit.util';
import { refundChargeOnFailure } from '@services/chargeRefund.service';
import { db, type ChargeReceipt } from '@utils/db.util';
import { cleanMetadata } from '@utils/metadata.util';
import { SPOTIFY_JOB_DEADLINE_MS } from '@services/spotify.service';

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
 * - { type: "download", platform, url?, name? }
 * - multipart com type "transcription" ou "audio-summary" e o arquivo
 *   no campo "file" (language?, style?, length?): áudio longo leva
 *   minutos em instância pequena, então responde 202 na hora e o
 *   resultado real aparece na consulta — sem segurar a conexão.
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
 * Trabalho que termina em cache ou falha por culpa do
 * servidor/origem (5xx, ocupação 429, prazo) estorna a cota ou o
 * crédito cobrado na criação, sem fazer o contador do dia cair;
 * erro do usuário na execução (4xx, tipo incompatível) e
 * cancelamento mantêm a cobrança.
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
  const quality = typeof body.quality === 'string' || typeof body.quality === 'number'
    ? String(body.quality)
    : undefined;
  if (quality !== undefined && !['ytdl_audio', 'ytdl_video', 'play_audio', 'play_video'].includes(jobPlatform)) {
    throw new InvalidParameterError('O campo "quality" só funciona nas plataformas ytdl_audio, ytdl_video, play_audio e play_video.');
  }

  if (jobPlatform === 'spotify') {
    // Link da faixa ou pesquisa pelo nome da música.
    const spotifyUrl = typeof body.url === 'string' ? body.url.trim() : '';
    const spotifyName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!spotifyUrl && !spotifyName) {
      throw new InvalidParameterError('Informe "url" (link da faixa) ou "name" (nome da música) para a plataforma spotify.');
    }
    return { platform: jobPlatform, dto: null, url: spotifyUrl, name: spotifyName ? assertSearchNameLength(spotifyName) : spotifyName };
  }

  if (jobPlatform === 'play_audio' || jobPlatform === 'play_video') {
    if (typeof body.name !== 'string' || !body.name.trim()) {
      throw new InvalidParameterError('O campo "name" é obrigatório para play áudio/vídeo.');
    }
    const dto = ValidatorUtil.validateDownloadPayload({
      name: assertSearchNameLength(body.name),
      platform: 'youtube',
      type: jobPlatform === 'play_audio' ? 'audio' : 'video',
      quality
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
    type: jobPlatform === 'ytdl_video' ? 'video' : 'audio',
    quality
  });
  return { platform: jobPlatform, dto, url };
}

async function runDownloadJob(parsed: ParsedDownloadJob, baseUrl: string, signal: AbortSignal): Promise<unknown> {
  if (parsed.platform === 'spotify') {
    const result = parsed.url
      ? await spotifyService.downloadTrack(parsed.url, { signal, deadlineMs: SPOTIFY_JOB_DEADLINE_MS })
      : await spotifyService.downloadByName(parsed.name ?? '', { signal, deadlineMs: SPOTIFY_JOB_DEADLINE_MS });
    return {
      success: true,
      message: 'link do áudio pronto para baixar!',
      mediaType: 'audio',
      downloadUrl: storageService.signedUrl(baseUrl, result.stored.filename),
      ...(result.cached ? { cached: true } : {}),
      thumbnail: result.metadata.thumbnail ?? null,
      metadata: cleanMetadata(result.metadata)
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
  onDiscard?: () => void;
}

const MAX_JOB_UPLOAD_BYTES = 50 * 1024 * 1024;
const AUDIO_JOB_TYPES: Record<string, JobType> = {
  transcription: 'transcription',
  transcribe: 'transcription',
  'audio-summary': 'audio-summary',
  'audio-summarize': 'audio-summary',
  'summarize-audio': 'audio-summary'
};

/**
 * Trabalho de áudio enviado por multipart. O arquivo espera em disco
 * (não em memória: fila com vários áudios de 50 MB estouraria a
 * instância) e é removido ao terminar, falhar ou ser cancelado na
 * fila. Validação acontece antes de qualquer consumo de cota.
 */
async function parseAudioJobForm(req: Request): Promise<ParsedJob> {
  const contentLength = Number(req.headers.get('content-length') || 0);
  if (contentLength > MAX_JOB_UPLOAD_BYTES + 1024 * 1024) {
    throw new DangerError('Arquivo muito grande. O limite é de 50 MB.', 413);
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new InvalidParameterError('Não foi possível ler o arquivo enviado. Tente novamente.');
  }
  const typeValue = form.get('type');
  const jobType = typeof typeValue === 'string' ? AUDIO_JOB_TYPES[typeValue.trim().toLowerCase()] : undefined;
  if (!jobType) {
    throw new InvalidParameterError(
      'Com arquivo, o campo "type" deve ser "transcription" ou "audio-summary".'
    );
  }
  const file = form.get('file') ?? form.get('audio') ?? form.get('media');
  if (!(file instanceof Blob)) {
    throw new InvalidParameterError('Envie o arquivo no campo "file".');
  }
  if (file.size === 0) throw new InvalidParameterError('O arquivo de áudio está vazio.');
  if (file.size > MAX_JOB_UPLOAD_BYTES) {
    throw new DangerError('Arquivo muito grande. O limite é de 50 MB.', 413);
  }

  const fields: Record<string, unknown> = {};
  for (const key of ['language', 'idioma', 'lang', 'style', 'length']) {
    const value = form.get(key);
    if (typeof value === 'string') fields[key] = value;
  }
  const transcribeDto = ValidatorUtil.validateTranscribePayload(fields);
  const summaryOptions = jobType === 'audio-summary'
    ? ValidatorUtil.validateAudioSummarizeOptions(fields)
    : undefined;

  const directory = mkdtempSync(join(getTempDir(), 'orbit-job-audio-'));
  const filePath = join(directory, 'input.bin');
  const cleanup = () => {
    try { rmSync(directory, { recursive: true, force: true }); } catch {}
  };
  try {
    await Bun.write(filePath, file);
  } catch {
    cleanup();
    throw new DangerError('Não foi possível iniciar o trabalho agora. Tente novamente.', 500);
  }

  const filename = file instanceof File ? file.name : undefined;
  const mimeType = file.type || undefined;
  return {
    jobType,
    onDiscard: cleanup,
    run: async () => {
      try {
        const data = new Uint8Array(await Bun.file(filePath).arrayBuffer());
        const transcription = await TranscriptionService.transcribe(
          { data, filename, mimeType },
          transcribeDto.language
        );
        if (jobType === 'transcription') {
          return {
            success: true,
            message: 'Transcrição concluída com sucesso.',
            ...transcription
          };
        }
        if (!transcription.text.trim() || isDegenerateTranscript(transcription.text)) {
          throw new DangerError('A transcrição não reconheceu fala suficiente para gerar um resumo.', 422);
        }
        const summary = await SummarizationService.summarize(
          transcription.text,
          summaryOptions!,
          transcription.language
        );
        return {
          success: true,
          message: 'Áudio transcrito e resumido com sucesso.',
          text: transcription.text,
          language: transcription.language,
          requestedLanguage: transcription.requestedLanguage,
          duration: transcription.duration,
          summary
        };
      } finally {
        cleanup();
      }
    }
  };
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
    'O campo "type" deve ser "image", "download", "transcription" ou "audio-summary".'
  );
}

async function runTracked(
  parsed: ParsedJob,
  signal: AbortSignal,
  user: User,
  receipt: ChargeReceipt | undefined
): Promise<unknown> {
  const { result, cacheHit } = await runWithCacheHitTracking(() => parsed.run(signal));
  // Cache integral estorna exatamente o que a criação consumiu, com
  // o recibo guardado no envio — o contador do dia não cai ao
  // terminar. Falha do servidor/origem estorna pelo desfecho
  // terminal da fila (submitChargedJob), que também cobre o prazo
  // vencido com o executor ainda preso; o recibo só volta uma vez.
  if (cacheHit) db.refundRequest(user, receipt);
  return result;
}

/**
 * Enfileira o trabalho já cobrado. Se o enfileiramento falhar depois
 * da cobrança, a régua de estorno vale para esse erro também. No
 * desfecho terminal, falha do servidor/origem (5xx, ocupação 429,
 * prazo; erro sem status é falha interna) devolve a cota ou o
 * crédito da criação; erro do usuário (4xx) e cancelamento mantêm.
 */
function submitChargedJob(
  parsed: ParsedJob,
  owner: string,
  user: User,
  receipt: ChargeReceipt | undefined
) {
  try {
    return jobQueue.submit(
      parsed.jobType,
      owner,
      ({ signal }) => runTracked(parsed, signal, user, receipt),
      parsed.onDiscard,
      (outcome) => {
        if (outcome.status === 'failed') {
          refundChargeOnFailure(user, receipt, outcome.errorStatus ?? 500);
        }
      }
    );
  } catch (error) {
    parsed.onDiscard?.();
    refundChargeOnFailure(user, receipt, error);
    throw error;
  }
}

export async function submitJobRoute(req: Request): Promise<Response> {
  if (req.method !== 'POST') throw new DangerError('Método não permitido. Use POST para criar ou GET para listar.', 405);

  // Autentica sem consumir: a cota só é cobrada depois da validação do
  // corpo e da confirmação de espaço na fila (ver cabeçalho do arquivo).
  const user = authMiddleware(req, undefined, false);

  const contentType = (req.headers.get('content-type') || '').toLowerCase();
  if (contentType.startsWith('multipart/form-data')) {
    const parsed = await parseAudioJobForm(req);
    const owner = ownerHash(user);
    try {
      jobQueue.assertCanSubmit(parsed.jobType, owner);
    } catch (error) {
      parsed.onDiscard?.();
      throw error;
    }
    authMiddleware(req);
    const receipt = db.takeChargeReceipt(req);
    const job = submitChargedJob(parsed, owner, user, receipt);
    return jsonResponse({ success: true, job }, 202);
  }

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
  const receipt = db.takeChargeReceipt(req);
  const job = submitChargedJob(parsed, owner, user, receipt);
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
    'Este endereço foi removido. Crie trabalhos em POST /api/jobs e consulte em GET /api/jobs/:id.',
    410
  );
}

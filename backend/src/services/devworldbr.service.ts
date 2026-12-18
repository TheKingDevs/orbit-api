import { DangerError, InvalidParameterError } from '@errors/index';
import { IDevWorldBRService } from '@interface/IDevWorldBR';
import { Logger } from '@utils/logger';
import { SdkResponse } from '@apptypes/devworldbr.type';
import { validateSafeUrl, TrustedPlatform } from '@utils/urlSecurity.util';
import { firstSuccessful, hedgedFirstSuccessful } from '@utils/async.util';
import { providerTimeoutMs, slowMediaFetchTimeoutMs } from '@utils/timeout.util';
import { readJsonWithLimit, readTextWithLimit } from '@utils/responseLimit.util';
import { rememberYoutubeSearch, youtubeService, type YouTubeSearchItem } from '@services/youtube.service';
import { mediaTypeMismatch } from '@utils/mediaMismatch.util';
import { TtlCache, canonicalMediaUrl, shareInflight, estimatedByteSize } from '@utils/ttlCache.util';
import { cobaltService, type CobaltPickerItem } from '@services/cobalt.service';
import { createWriteStream } from 'node:fs';

const PROMO_KEYS = ['criador', 'whatsapp'] as const;
const DEVWORLD_API_BASE = (process.env.DEVWORLD_API_BASE || 'https://api.devworldbr.site/api').replace(/\/+$/, '');
// Chave do provedor de downloads e IA (ver PROVIDER_API_KEY no .env.example).
// Sem uma chave válida, os recursos que exigem autenticação no provedor
// são rejeitados por ele — a falha é registrada com o código real do
// provedor, sem expor detalhes internos na resposta ao usuário.
// Grafias aceitas para a mesma chave, nome canônico primeiro: se o
// painel foi preenchido com outra grafia, a chave vale igual, sem
// depender de renomear a variável. Aspas em volta do valor colado no
// painel também são removidas — elas nunca fazem parte da chave.
const PROVIDER_KEY_NAMES = ['PROVIDER_API_KEY', 'PROVIDER_APIKEY', 'PROVIDER_KEY'] as const;

function providerApiKey(): string | undefined {
  for (const name of PROVIDER_KEY_NAMES) {
    const raw = process.env[name]?.trim().replace(/^["']|["']$/g, '').trim();
    if (raw) return raw;
  }
  return undefined;
}

/**
 * Causa interna de uma falha da rota de mídia do provedor. Fica só
 * no log do servidor (e no erro interno, para quem chama decidir o
 * disjuntor): a resposta ao usuário continua simples, sem expor
 * configuração, chave nem serviço interno. É esta classificação que
 * separa, no log hospedado, chave ausente de chave recusada, rota
 * recusando este servidor, limite, prazo e resposta que não é mídia.
 */
export type ProviderMediaFailureKind =
  | 'sem_chave'
  | 'chave_recusada'
  | 'rota_recusando'
  | 'limite'
  | 'conteudo_indisponivel'
  | 'indisponivel'
  | 'resposta_nao_midia'
  | 'vazia'
  | 'grande_demais'
  | 'prazo'
  | 'prazo_com_progresso'
  | 'rede'
  | 'ocupado'
  | 'cancelado';

export interface ProviderMediaFailure extends Error {
  providerFailureKind?: ProviderMediaFailureKind;
  providerStatus?: number;
  providerCode?: string;
}

/**
 * Verdadeiro quando a falha é da rota (chave, recusa, limite, prazo,
 * rede): só essas contam para o disjuntor. Conteúdo indisponível,
 * arquivo grande demais, cancelamento e falha local de conversão ou
 * armazenamento não podem fechar a rota para os próximos pedidos.
 */
export function isProviderRouteFailure(error: unknown): boolean {
  const kind = (error as ProviderMediaFailure | null)?.providerFailureKind;
  return kind !== undefined
    && kind !== 'conteudo_indisponivel'
    && kind !== 'grande_demais'
    && kind !== 'cancelado'
    && kind !== 'ocupado'
    && kind !== 'prazo_com_progresso'
    && kind !== 'sem_chave';
}

function providerFailure(
  kind: ProviderMediaFailureKind,
  message: string,
  statusCode: number,
  detail: { status?: number; code?: string } = {}
): ProviderMediaFailure {
  const failure = new DangerError(message, statusCode) as ProviderMediaFailure;
  failure.providerFailureKind = kind;
  if (detail.status !== undefined) failure.providerStatus = detail.status;
  if (detail.code) failure.providerCode = detail.code;
  return failure;
}
const MAX_CONCURRENT_PROVIDER_CALLS = 6;
let activeProviderCalls = 0;

function sanitizeResponse(response: unknown): SdkResponse {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return { data: response };
  }

  const clean = { ...(response as Record<string, unknown>) };

  for (const key of PROMO_KEYS) {
    delete clean[key];
  }

  if (typeof clean.autor === 'string') {
    delete clean.autor;
  }

  return clean as SdkResponse;
}

function normalizeTikTokImages(response: SdkResponse): SdkResponse {
  const result = response.resultado;

  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return response;
  }

  const imagens = Object.entries(result as Record<string, unknown>)
    .filter(([, value]) => typeof value === 'string' && value)
    .sort(([left], [right]) => left.localeCompare(right, undefined, { numeric: true }))
    .map(([, value]) => value as string);

  const { resultado, ...rest } = response;

  return {
    ...rest,
    imagens
  };
}

function requireText(value: string | undefined | null, field: string): string {
  const text = typeof value === 'string' ? value.trim() : '';

  if (!text) {
    throw new InvalidParameterError(`O parâmetro '${field}' é obrigatório.`);
  }

  return text;
}

function requireUrl(value: string | undefined | null, field: string, platform?: TrustedPlatform): string {
  const text = requireText(value, field);
  return validateSafeUrl(text, { platform, fieldName: field });
}

interface ProviderFailure extends Error {
  status?: number;
  code?: string;
}

/**
 * Cliente direto do provedor de downloads e IA, sobre `fetch` (respeita o
 * proxy de egresso do ambiente, ao contrário de transporte HTTPS direto).
 * Envia a chave do provedor quando configurada; sem ela, o provedor rejeita
 * os recursos autenticados e o erro real (status/código) é registrado.
 */
async function providerRequest(endpoint: string, params: Record<string, string>): Promise<unknown> {
  const url = new URL(`${DEVWORLD_API_BASE}/${endpoint}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.append(key, value);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'Orbit-API/2.1.0',
        ...(providerApiKey() ? { 'dwbr-token-id': providerApiKey() as string } : {})
      },
      signal: AbortSignal.timeout(providerTimeoutMs())
    });
  } catch (error: any) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error('provider deadline');
    }
    throw error;
  }

  const data = await readJsonWithLimit(response, 2 * 1024 * 1024).catch(() => null) as Record<string, unknown> | null;
  const providerCode = typeof data?.code === 'string' ? data.code : undefined;
  const providerMessage =
    typeof data?.msg === 'string' ? data.msg
    : typeof data?.message === 'string' ? data.message
    : typeof data?.error === 'string' ? data.error
    : undefined;

  if (!response.ok || data?.status === false) {
    const failure = new Error(providerMessage || `HTTP ${response.status}`) as ProviderFailure;
    failure.status = response.status;
    if (providerCode) failure.code = providerCode;
    throw failure;
  }

  return data;
}

async function execute(label: string, operation: () => Promise<unknown>): Promise<SdkResponse> {
  if (activeProviderCalls >= MAX_CONCURRENT_PROVIDER_CALLS) {
    throw new DangerError('O serviço está ocupado. Tente novamente em instantes.', 503);
  }

  activeProviderCalls += 1;
  const operationPromise = Promise.resolve().then(operation);
  // Liberação idempotente: o slot é devolvido quando a operação termina
  // OU quando o timeout dispara — o que acontecer primeiro. Sem isso, um
  // timeout deixava o slot ocupado até a operação lenta terminar.
  let released = false;
  const releaseSlot = () => {
    if (released) return;
    released = true;
    activeProviderCalls = Math.max(0, activeProviderCalls - 1);
  };
  void operationPromise.then(releaseSlot, releaseSlot);

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const deadlineError = new Error('provider deadline');
  try {
    Logger.info(`Executando ${label} no provedor de downloads e IA`, 'Provedor');
    const response = await Promise.race([
      operationPromise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(deadlineError);
        }, providerTimeoutMs());
      })
    ]);
    return sanitizeResponse(response);
  } catch (error: any) {
    if (error instanceof InvalidParameterError) throw error;
    if (error === deadlineError || error?.message === 'provider deadline') {
      Logger.warning(`Tempo limite excedido em ${label}.`, 'Provedor');
      throw new DangerError('A busca demorou demais. Tente novamente.', 504);
    }

    const status = typeof error?.status === 'number' ? error.status : undefined;
    const code = typeof error?.code === 'string' ? error.code : undefined;
    if (status === 401 || code === 'INVALID_API_KEY' || code === 'INVALID_KEY') {
      Logger.warning(
        `Provedor rejeitou a autenticação em ${label} (HTTP ${status ?? '?'}${code ? `, ${code}` : ''}). Verifique a chave do provedor.`,
        'Provedor'
      );
      // A causa real fica no log acima; para o usuário, erro simples
      // sem detalhe interno de configuração.
      const authError = new DangerError('O serviço está indisponível no momento. Tente novamente em instantes.', 502);
      (authError as DangerError & { providerAuthFailed?: boolean }).providerAuthFailed = true;
      throw authError;
    }

    Logger.error(`Falha em ${label} (HTTP ${status ?? '?'}${code ? `, ${code}` : ''}).`, 'Provedor');
    throw new DangerError('Não foi possível concluir agora. Tente novamente.', 502);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/**
 * Cache de álbuns de fotos resolvidos (10 min) e pedidos simultâneos
 * compartilhados: repetir o mesmo link não consulta a origem de novo.
 */
const tiktokImagesCache = new TtlCache<SdkResponse>(10 * 60 * 1000, 200, 8 * 1024 * 1024, estimatedByteSize);
const inflightTikTokImages = new Map<string, Promise<SdkResponse>>();

/** Invalida o cache de imagens (ex.: testes). */
export function clearTikTokImagesCache(): void {
  tiktokImagesCache.clear();
}


/**
 * Contrato único da busca nas duas versões: success/status/query/
 * total/data sempre presentes. A v1 mantém os campos em português e
 * a v2 os mesmos campos em inglês — documentado no catálogo.
 */
export function normalizeYoutubeSearch(raw: unknown, query: string, language: 'pt' | 'en', limit = 20): SdkResponse {
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const list = Array.isArray(data.data) ? data.data
    : Array.isArray(data.results) ? data.results
    : Array.isArray(data.resultados) ? data.resultados
    : [];
  const items = list.slice(0, Math.max(1, Math.min(limit, 50))).map((entry: any) => {
    const id = String(entry?.id ?? entry?.videoId ?? '');
    const url = String(entry?.url ?? entry?.link ?? (id ? `https://www.youtube.com/watch?v=${id}` : ''));
    const title = entry?.titulo ?? entry?.title ?? '';
    const description = entry?.descricao ?? entry?.description ?? '';
    const duration = entry?.duracao ?? entry?.duration ?? '';
    const seconds = Number(entry?.segundos ?? entry?.seconds ?? 0) || 0;
    const published = entry?.publicado ?? entry?.published ?? '';
    const channel = entry?.canal ?? entry?.channel ?? entry?.autor?.nome ?? '';
    const channelUrl = entry?.canalUrl ?? entry?.channelUrl ?? '';
    const thumbnail = entry?.thumbnail ?? entry?.imagen ?? (id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : '');
    const views = Number(entry?.views ?? 0) || 0;
    return language === 'pt'
      ? { tipo: 'video', id, url, titulo: title, descricao: description, duracao: duration, segundos: seconds, views, publicado: published, canal: channel, canalUrl: channelUrl, thumbnail }
      : { type: 'video', id, url, title, description, duration, seconds, views, published, channel, channelUrl, thumbnail };
  }).filter(item => item.id || item.url);
  return { success: true, status: 200, query, total: items.length, data: items } as unknown as SdkResponse;
}

/**
 * Fotos de um carrossel resolvido pela instância própria de mídia
 * (exportada para testes): só itens de foto viram imagens; carrossel
 * sem foto é tipo incompatível, nunca a capa de um vídeo.
 */
export function tiktokImagesFromPicker(picker: CobaltPickerItem[]): SdkResponse {
  const imagens = picker
    .filter(item => item.type === 'photo' && /^https:\/\//i.test(item.url))
    .map(item => item.url);
  if (imagens.length === 0) {
    throw mediaTypeMismatch('video', 'Use o endpoint de vídeo do TikTok.');
  }
  return { status: 200, titulo: '', autor: '', imagens } as SdkResponse;
}

/**
 * Prazo para a fonte alternativa da busca entrar: a busca direta
 * responde em menos de ~1s no caminho comum (medido local) e na hora
 * quando vem do cache, então disparar as duas sempre só gastava a
 * alternativa. Passado o prazo — ou na falha da direta — ela entra
 * em paralelo e vence quem responder primeiro.
 */
const SEARCH_HEDGE_MS = 1_500;

/** Itens normalizados (pt ou en) de volta ao formato interno do cache. */
function searchItemsToCache(normalized: SdkResponse): YouTubeSearchItem[] {
  const data = Array.isArray((normalized as { data?: unknown }).data)
    ? (normalized as { data: Array<Record<string, any>> }).data
    : [];
  return data.map(entry => ({
    tipo: 'video' as const,
    id: String(entry.id ?? ''),
    url: String(entry.url ?? ''),
    titulo: String(entry.titulo ?? entry.title ?? ''),
    descricao: String(entry.descricao ?? entry.description ?? ''),
    duracao: String(entry.duracao ?? entry.duration ?? ''),
    segundos: Number(entry.segundos ?? entry.seconds ?? 0) || 0,
    views: Number(entry.views ?? 0) || 0,
    publicado: String(entry.publicado ?? entry.published ?? ''),
    canal: String(entry.canal ?? entry.channel ?? ''),
    canalUrl: String(entry.canalUrl ?? entry.channelUrl ?? ''),
    thumbnail: String(entry.thumbnail ?? '')
  }));
}

class DevWorldBRService implements IDevWorldBRService {
  shazam(audioUrl: string | undefined | null): Promise<SdkResponse> {
    const url = requireUrl(audioUrl, 'audioUrl');
    return execute('shazam', () => providerRequest('ferramentas/shazam/v1', { url }));
  }

  async ytSearch(query: string | undefined | null, limit = 20): Promise<SdkResponse> {
    return this.searchVideos(query, limit, 'pt');
  }

  async ytSearchV2(query: string | undefined | null, limit = 20): Promise<SdkResponse> {
    // v2 é a mesma busca enxuta, com os campos em inglês.
    return this.searchVideos(query, limit, 'en');
  }

  /**
   * Busca de vídeos única: é a função do recurso de pesquisa e
   * também a do play áudio/vídeo — mesma consulta, mesmo cache, sem
   * caminho paralelo duplicado. A busca direta sai na frente; a
   * fonte alternativa só entra se ela demorar ou falhar, e o
   * resultado de qualquer uma aquece o cache das próximas.
   */
  private async searchVideos(
    query: string | undefined | null,
    limit: number,
    language: 'pt' | 'en'
  ): Promise<SdkResponse> {
    const text = requireText(query, 'query');
    const label = language === 'pt' ? 'ytsearch' : 'ytsearch_v2';
    const endpoint = language === 'pt' ? 'pesquisas/youtube/v1' : 'pesquisas/youtube/v2';
    try {
      // Lista menor que o limite pedido não vence a corrida sozinha:
      // a alternativa entrega uma página só, e era ela vencendo que
      // cortava limite 50 no tamanho dela. Ela continua de reserva
      // quando a direta falha ou também volta curta; lista direta
      // completa (fonte esgotada) é suficiente mesmo curta.
      const result = await hedgedFirstSuccessful<{ response: SdkResponse; sufficient: boolean }>(
        async () => {
          const direct = await youtubeService.search(text, limit, language);
          if (direct.total <= 0) throw new Error('Busca direta retornou 0 resultados.');
          const { complete, ...response } = direct;
          return {
            response: response as unknown as SdkResponse,
            // `cached` curto só volta depois de a direta tentar
            // completar e falhar: chamar a alternativa de novo
            // devolveria a mesma lista guardada.
            sufficient: Boolean(complete) || Boolean(direct.cached)
              || direct.total >= Math.max(1, Math.min(limit, 50))
          };
        },
        async () => {
          // Lista da alternativa: entra no mesmo cache da busca
          // direta (como incompleta) e a resposta corta no limite.
          const normalized = normalizeYoutubeSearch(
            await execute(label, () => providerRequest(endpoint, { query: text })),
            text,
            language,
            50
          );
          if (Number(normalized.total ?? 0) <= 0) throw new Error('Busca alternativa retornou 0 resultados.');
          rememberYoutubeSearch(text, searchItemsToCache(normalized));
          const data = (normalized.data as unknown[]).slice(0, Math.max(1, Math.min(limit, 50)));
          return {
            response: { ...normalized, total: data.length, data } as SdkResponse,
            sufficient: data.length >= Math.max(1, Math.min(limit, 50))
          };
        },
        SEARCH_HEDGE_MS,
        candidate => candidate.sufficient
      );
      return result.response;
    } catch {
      throw new DangerError('Não foi possível buscar vídeos no momento.', 502);
    }
  }

  youtubeMediaSource(url: string | undefined | null, type: 'audio' | 'video'): string {
    const link = requireUrl(url, 'url', 'youtube');
    return `${DEVWORLD_API_BASE}/downloads/youtube/${type}/v1?link=${encodeURIComponent(link)}`;
  }

  hasProviderKey(): boolean {
    return providerApiKey() !== undefined;
  }

  /**
   * Baixa a mídia do vídeo pela rota do provedor já contratado:
   * saída de rede dele, não a deste servidor — é a rota que pode
   * entregar quando a origem recusa o IP daqui. A chave vai no
   * cabeçalho (nunca na URL), o corpo é lido em fluxo com teto de
   * bytes reais e resposta que não é mídia (erro em JSON/HTML)
   * nunca vira arquivo entregue.
   *
   * Todo desfecho é registrado no log interno com a causa
   * classificada (sem chave, chave recusada, rota recusando, limite,
   * prazo, rede, tipo de conteúdo, tempo e bytes) — sem chave, sem
   * URL e sem detalhe na resposta ao usuário. Sem isso, a falha
   * hospedada era indistinguível: todas viravam a mesma mensagem
   * genérica e ninguém sabia se era painel, recusa ou prazo.
   */
  async downloadYoutubeMediaToFile(
    url: string,
    type: 'audio' | 'video',
    filePath: string,
    options: { signal?: AbortSignal; timeoutMs: number; maxBytes: number }
  ): Promise<void> {
    const startedAt = Date.now();
    const elapsed = () => Date.now() - startedAt;
    const fail = (
      kind: ProviderMediaFailureKind,
      message: string,
      statusCode: number,
      detail: { status?: number; code?: string; contentType?: string; bytes?: number } = {}
    ): ProviderMediaFailure => {
      Logger.warning(
        `Rota alternativa principal de mídia não entregou ${type}: causa=${kind}`
        + `${detail.status !== undefined ? ` http=${detail.status}` : ''}`
        + `${detail.code ? ` codigo=${detail.code}` : ''}`
        + `${detail.contentType ? ` tipo=${detail.contentType.slice(0, 60)}` : ''}`
        + ` tempo=${elapsed()}ms bytes=${detail.bytes ?? 0}.`,
        'Provedor'
      );
      return providerFailure(kind, message, statusCode, detail);
    };
    const key = providerApiKey();
    if (!key) {
      throw fail('sem_chave', 'Não foi possível obter esta mídia agora.', 502);
    }
    if (activeProviderCalls >= MAX_CONCURRENT_PROVIDER_CALLS) {
      throw fail('ocupado', 'O serviço está ocupado. Tente novamente em instantes.', 503);
    }
    activeProviderCalls += 1;
    // Prazo próprio separado do cancelamento de quem chama: só assim
    // o log separa "a rota demorou demais" de "o pedido foi
    // cancelado". Sem primeiro byte em 15s (ou com o fluxo parado
    // por 10s), a rota é abandonada cedo e a outra alternativa
    // ainda tem orçamento para tentar de verdade.
    const controller = new AbortController();
    let timedOut = false;
    let stalled = false;
    const totalTimer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(50, options.timeoutMs));
    totalTimer.unref?.();
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStallTimer = (ms: number) => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => { stalled = true; controller.abort(); }, ms);
      stallTimer.unref?.();
    };
    armStallTimer(Math.min(15_000, Math.max(50, options.timeoutMs)));
    const onExternalAbort = () => controller.abort();
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener('abort', onExternalAbort, { once: true });
    let written = 0;
    try {
      let response: Response;
      try {
        response = await fetch(this.youtubeMediaSource(url, type), {
          // Mesmo agente das outras chamadas ao provedor: esta era a
          // única sem identificação, e borda de rede pode recusar
          // cliente sem agente (403) antes mesmo de olhar a chave —
          // recusa que pareceria chave inválida no log.
          headers: { Accept: '*/*', 'User-Agent': 'Orbit-API/2.1.0', 'dwbr-token-id': key },
          redirect: 'follow',
          signal: controller.signal
        });
      } catch (error) {
        if (options.signal?.aborted && !timedOut && !stalled) {
          throw fail('cancelado', 'Operação cancelada.', 502, { bytes: written });
        }
        if (timedOut || stalled) {
          throw fail('prazo', 'Não foi possível obter esta mídia agora.', 504, { bytes: written });
        }
        throw fail('rede', 'Não foi possível obter esta mídia agora.', 502, { bytes: written });
      }
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      const isMedia = contentType.startsWith('audio/')
        || contentType.startsWith('video/')
        || contentType === 'application/octet-stream'
        || contentType === 'binary/octet-stream';
      if (!response.ok || !response.body || !isMedia) {
        // Corpo de erro é pequeno: lê só o começo para classificar
        // (código do provedor ou bloqueio de borda), sem registrar
        // o texto dele no log.
        let code: string | undefined;
        if (response.body) {
          const text = await readTextWithLimit(response, 16 * 1024).catch(() => '');
          const parsedCode = (() => {
            try {
              const data = JSON.parse(text) as Record<string, unknown>;
              return typeof data?.code === 'string' ? data.code : undefined;
            } catch { return undefined; }
          })();
          if (parsedCode && /^[A-Za-z0-9_.-]{1,64}$/.test(parsedCode)) code = parsedCode;
          else if (/error code:\s*1010/i.test(text)) code = 'borda_1010';
        }
        const kind: ProviderMediaFailureKind =
          response.status === 401 || code === 'INVALID_API_KEY' || code === 'INVALID_KEY'
            ? 'chave_recusada'
            : response.status === 403 ? 'rota_recusando'
            : response.status === 429 ? 'limite'
            : response.status === 404 || response.status === 410 ? 'conteudo_indisponivel'
            : response.status >= 500 ? 'indisponivel'
            : 'resposta_nao_midia';
        throw fail(kind, 'Não foi possível obter esta mídia agora.', kind === 'limite' ? 429 : 502, {
          status: response.status, code, contentType
        });
      }
      const declared = Number(response.headers.get('content-length') || 0);
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        await response.body.cancel().catch(() => undefined);
        throw fail('grande_demais', 'A mídia excede o limite permitido.', 400, {
          status: response.status, contentType, bytes: declared
        });
      }
      const reader = response.body.getReader();
      const stream = createWriteStream(filePath);
      try {
        for (;;) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch {
            if (options.signal?.aborted && !timedOut && !stalled) {
              throw fail('cancelado', 'Operação cancelada.', 502, { status: response.status, contentType, bytes: written });
            }
            if (stalled) {
              throw fail('prazo', 'Não foi possível obter esta mídia agora.', 504, { status: response.status, contentType, bytes: written });
            }
            if (timedOut) {
              // Prazo do orçamento com bytes fluindo: a rota estava
              // entregando, quem acabou foi o orçamento deste pedido
              // (prévia curta). Não fecha a rota para o trabalho.
              throw fail(
                written > 0 ? 'prazo_com_progresso' : 'prazo',
                'Não foi possível obter esta mídia agora.', 504,
                { status: response.status, contentType, bytes: written }
              );
            }
            throw fail('rede', 'Não foi possível obter esta mídia agora.', 502, { status: response.status, contentType, bytes: written });
          }
          if (chunk.done) break;
          written += chunk.value.byteLength;
          armStallTimer(10_000);
          if (written > options.maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw fail('grande_demais', 'A mídia excede o limite permitido.', 400, {
              status: response.status, contentType, bytes: written
            });
          }
          await new Promise<void>((resolveWrite, rejectWrite) => {
            stream.write(chunk.value, error => (error ? rejectWrite(error) : resolveWrite()));
          });
        }
      } finally {
        await new Promise<void>(resolveClose => stream.end(() => resolveClose()));
      }
      if (written === 0) {
        throw fail('vazia', 'Não foi possível obter esta mídia agora.', 502, {
          status: response.status, contentType, bytes: 0
        });
      }
      Logger.info(
        `Rota alternativa principal de mídia entregou ${type}: http=${response.status} tipo=${contentType.slice(0, 60)} tempo=${elapsed()}ms bytes=${written}.`,
        'Provedor'
      );
    } finally {
      clearTimeout(totalTimer);
      if (stallTimer) clearTimeout(stallTimer);
      options.signal?.removeEventListener('abort', onExternalAbort);
      activeProviderCalls = Math.max(0, activeProviderCalls - 1);
    }
  }
  async tiktokImages(url: string | undefined | null): Promise<SdkResponse> {
    const link = requireUrl(url, 'url', 'tiktok');
    const cacheKey = canonicalMediaUrl(link);
    const cached = tiktokImagesCache.get(cacheKey);
    if (cached) return cached;
    return shareInflight(inflightTikTokImages, cacheKey, async () => {
      const resolved = await this.tiktokImagesInner(link);
      tiktokImagesCache.set(cacheKey, resolved);
      return resolved;
    });
  }

  private async tiktokImagesInner(link: string): Promise<SdkResponse> {
    // Link de vídeo não é publicação de fotos: erro direto de tipo,
    // sem devolver a capa como se fosse a imagem da publicação.
    if (/tiktok\.com\/@[^/]+\/video\//i.test(link)) {
      throw mediaTypeMismatch('video', 'Use o endpoint de vídeo do TikTok.');
    }
    let mismatch: unknown;
    try {
      return await firstSuccessful<SdkResponse>([
        async () => {
          const normalized = normalizeTikTokImages(
            await execute('tiktok_images', () => providerRequest('downloads/tiktok/imagens/v1', { link }))
          );
          // Sucesso sem nenhuma imagem não é sucesso: deixa a fonte
          // alternativa responder (ou confirmar o tipo incompatível).
          const imagens = (normalized as { imagens?: unknown }).imagens;
          if (!Array.isArray(imagens) || imagens.length === 0) {
            throw new DangerError('Não foi possível obter as imagens deste post agora. Tente novamente.', 502);
          }
          return normalized;
        },
        // Instância própria de resolução, quando configurada: post de
        // fotos volta como carrossel de fotos. Sem ela, as outras
        // fontes assumem (a alternativa gratuita tem teto diário e já
        // foi vista esgotada, derrubando o recurso inteiro).
        ...(cobaltService.isConfigured()
          ? [async (): Promise<SdkResponse> => {
              try {
                const result = await cobaltService.resolve(link, { downloadMode: 'auto' });
                if (result.status === 'picker') return tiktokImagesFromPicker(result.picker);
                // Link único de mídia é vídeo, não post de fotos.
                throw mediaTypeMismatch('video', 'Use o endpoint de vídeo do TikTok.');
              } catch (error) {
                if (error instanceof Error && 'statusCode' in error && (error as { statusCode?: number }).statusCode === 422) {
                  mismatch = error;
                }
                throw error;
              }
            }]
          : []),
        async () => {
          try {
            const fallback = await this.tiktokImagesFromTikWM(link);
            if (!fallback) throw new DangerError('Não foi possível obter as imagens deste post agora. Tente novamente.', 502);
            return fallback;
          } catch (error) {
            // Tipo incompatível confirmado não vira erro genérico.
            if (error instanceof Error && 'statusCode' in error && (error as { statusCode?: number }).statusCode === 422) {
              mismatch = error;
            }
            throw error;
          }
        }
      ]);
    } catch (error) {
      throw mismatch ?? error;
    }
  }

  private async tiktokImagesFromTikWM(link: string): Promise<SdkResponse | undefined> {
    // A fonte alternativa de mídia do TikTok é lenta (~10s); usa timeout
    // maior e 1 retentativa antes de desistir.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(link)}`;
        const res = await fetch(apiUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
          signal: AbortSignal.timeout(slowMediaFetchTimeoutMs())
        });
        const json = (await readJsonWithLimit(res, 2 * 1024 * 1024)) as any;
        if (json.code === 0 && json.data) {
          const imagens = Array.isArray(json.data.images) ? json.data.images : [];
          if (imagens.length === 0) {
            // Sem fotos: se há vídeo, é tipo incompatível; a capa do
            // vídeo não é imagem da publicação.
            if (json.data.play || json.data.wmplay) {
              throw mediaTypeMismatch('video', 'Use o endpoint de vídeo do TikTok.');
            }
            return undefined;
          }

          return {
            status: 200,
            titulo: json.data.title || '',
            autor: json.data.author?.nickname || '',
            imagens
          };
        }
        Logger.warning(
          `Fonte alternativa de imagens do TikTok respondeu código ${String(json?.code ?? '?')}.`,
          'TikTokDownloader'
        );
        return undefined;
      } catch (error: any) {
        // Tipo incompatível confirmado sobe como 422 direto: engolir
        // aqui transformava publicação de vídeo em erro genérico 502.
        if (error instanceof Error && 'statusCode' in error && (error as { statusCode?: number }).statusCode === 422) {
          throw error;
        }
        if (attempt === 0 && error instanceof Error && error.name === 'TimeoutError') continue;
        Logger.warning(
          `Fonte alternativa de imagens do TikTok falhou: ${error instanceof Error ? error.message.slice(0, 160) : 'erro desconhecido'}`,
          'TikTokDownloader'
        );
        return undefined;
      }
    }

    return undefined;
  }
}

export { sanitizeResponse };
export const devWorldBRService = new DevWorldBRService();

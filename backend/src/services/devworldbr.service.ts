import { DangerError, InvalidParameterError } from '@errors/index';
import { IDevWorldBRService } from '@interface/IDevWorldBR';
import { Logger } from '@utils/logger';
import { SdkResponse } from '@apptypes/devworldbr.type';
import { validateSafeUrl, TrustedPlatform } from '@utils/urlSecurity.util';
import { firstSuccessful } from '@utils/async.util';
import { providerTimeoutMs, slowMediaFetchTimeoutMs } from '@utils/timeout.util';
import { youtubeService } from '@services/youtube.service';
import { mediaTypeMismatch } from '@utils/mediaMismatch.util';
import { askTextAi, type TextAiFlavor } from '@services/textAi.service';

const PROMO_KEYS = ['criador', 'whatsapp'] as const;
const DEVWORLD_API_BASE = (process.env.DEVWORLD_API_BASE || 'https://api.devworldbr.site/api').replace(/\/+$/, '');
// Chave do provedor de downloads e IA (ver PROVIDER_API_KEY no .env.example).
// Sem uma chave válida, os recursos que exigem autenticação no provedor
// são rejeitados por ele — a falha é registrada com o código real do
// provedor, sem expor detalhes internos na resposta ao usuário.
function providerApiKey(): string | undefined {
  const key = process.env.PROVIDER_API_KEY?.trim();
  return key ? key : undefined;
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

  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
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
          releaseSlot();
          reject(deadlineError);
        }, providerTimeoutMs());
      })
    ]);
    return sanitizeResponse(response);
  } catch (error: any) {
    if (error instanceof InvalidParameterError) throw error;
    if (error === deadlineError || error?.message === 'provider deadline') {
      Logger.warning(`Tempo limite excedido em ${label}.`, 'Provedor');
      throw new DangerError('O serviço externo excedeu o tempo limite.', 504);
    }

    const status = typeof error?.status === 'number' ? error.status : undefined;
    const code = typeof error?.code === 'string' ? error.code : undefined;
    if (status === 401 || code === 'INVALID_API_KEY' || code === 'INVALID_KEY') {
      Logger.warning(
        `Provedor rejeitou a autenticação em ${label} (HTTP ${status ?? '?'}${code ? `, ${code}` : ''}). Verifique a chave do provedor.`,
        'Provedor'
      );
      const authError = new DangerError('O provedor externo não aceitou a autenticação configurada.', 502);
      (authError as DangerError & { providerAuthFailed?: boolean }).providerAuthFailed = true;
      throw authError;
    }

    Logger.error(`Falha em ${label} (HTTP ${status ?? '?'}${code ? `, ${code}` : ''}).`, 'Provedor');
    throw new DangerError(`Falha ao executar ${label}: Ocorreu uma falha no serviço.`, 502);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

class DevWorldBRService implements IDevWorldBRService {
  shazam(audioUrl: string | undefined | null): Promise<SdkResponse> {
    const url = requireUrl(audioUrl, 'audioUrl');
    return execute('shazam', () => providerRequest('ferramentas/shazam/v1', { url }));
  }

  /**
   * IA de texto: com a chave do provedor configurada, usa o provedor;
   * sem chave — ou se o provedor falhar — usa a cadeia de fontes
   * gratuitas da IA de texto alternativa, para o recurso responder em
   * vez de falhar por configuração ou limite. Causa real em log.
   */
  private async textAi(
    label: TextAiFlavor,
    endpoint: string,
    query: string | undefined | null
  ): Promise<SdkResponse> {
    const text = requireText(query, 'query');

    if (!providerApiKey()) {
      return { success: true, resposta: await askTextAi(text, label) };
    }

    try {
      return await execute(label, () => providerRequest(endpoint, { query: text }));
    } catch (error) {
      if (error instanceof InvalidParameterError) throw error;
      // Qualquer falha do provedor (chave recusada, limite, tempo ou
      // indisponibilidade) cai para a cadeia de fontes gratuitas em vez
      // de virar erro para o usuário. A causa real fica em log.
      Logger.warning(`Provedor de IA indisponível em ${label}; usando a IA de texto alternativa.`, 'Provedor');
      return { success: true, resposta: await askTextAi(text, label) };
    }
  }

  gpt(query: string | undefined | null): Promise<SdkResponse> {
    return this.textAi('gpt', 'inteligencias-artificiais/chatgpt/v1', query);
  }

  groq(query: string | undefined | null): Promise<SdkResponse> {
    return this.textAi('groq', 'inteligencias-artificiais/groq/v1', query);
  }

  gemini(query: string | undefined | null): Promise<SdkResponse> {
    return this.textAi('gemini', 'inteligencias-artificiais/gemini/v1', query);
  }

  async ytSearch(query: string | undefined | null): Promise<SdkResponse> {
    const text = requireText(query, 'query');
    // Busca direta e alternativa rodam em paralelo; vence a primeira com
    // resultados válidos, sem esperar a mais lenta.
    try {
      return await firstSuccessful<SdkResponse>([
        async () => {
          const direct = await youtubeService.search(text);
          if (direct.total <= 0) throw new Error('Busca direta retornou 0 resultados.');
          return direct as unknown as SdkResponse;
        },
        () => execute('ytsearch', () => providerRequest('pesquisas/youtube/v1', { query: text }))
      ]);
    } catch {
      throw new DangerError('Não foi possível buscar vídeos no momento.', 502);
    }
  }

  async ytSearchV2(query: string | undefined | null): Promise<SdkResponse> {
    const text = requireText(query, 'query');
    try {
      return await firstSuccessful<SdkResponse>([
        async () => {
          const direct = await youtubeService.search(text);
          if (direct.total <= 0) throw new Error('Busca direta retornou 0 resultados.');
          return direct as unknown as SdkResponse;
        },
        () => execute('ytsearch_v2', () => providerRequest('pesquisas/youtube/v2', { query: text }))
      ]);
    } catch {
      throw new DangerError('Não foi possível buscar vídeos no momento.', 502);
    }
  }

  youtubeMediaSource(url: string | undefined | null, type: 'audio' | 'video'): string {
    const link = requireUrl(url, 'url', 'youtube');
    return `${DEVWORLD_API_BASE}/downloads/youtube/${type}/v1?link=${encodeURIComponent(link)}`;
  }

  async tiktokImages(url: string | undefined | null): Promise<SdkResponse> {
    const link = requireUrl(url, 'url', 'tiktok');
    // Link de vídeo não é publicação de fotos: erro direto de tipo,
    // sem devolver a capa como se fosse a imagem da publicação.
    if (/tiktok\.com\/@[^/]+\/video\//i.test(link)) {
      throw mediaTypeMismatch('video', 'Use o endpoint de vídeo do TikTok.');
    }
    let mismatch: unknown;
    try {
      return await firstSuccessful<SdkResponse>([
        async () => normalizeTikTokImages(await execute('tiktok_images', () => providerRequest('downloads/tiktok/imagens/v1', { link }))),
        async () => {
          try {
            const fallback = await this.tiktokImagesFromTikWM(link);
            if (!fallback) throw new DangerError('O fallback de imagens do TikTok não retornou mídia.', 502);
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
        const json = (await res.json()) as any;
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
        return undefined;
      } catch (error: any) {
        if (attempt === 0 && error instanceof Error && error.name === 'TimeoutError') continue;
        return undefined;
      }
    }

    return undefined;
  }
}

export { sanitizeResponse };
export const devWorldBRService = new DevWorldBRService();

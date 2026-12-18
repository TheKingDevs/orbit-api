import { createHash } from 'crypto';

/**
 * Cache em memória com TTL, limite de entradas e (opcional) limite de
 * bytes — evicção FIFO da entrada mais antiga. Para resultados
 * determinísticos (mesmos parâmetros, mesmos bytes) e respostas de
 * busca repetidas. Nunca armazena erros: só o chamador decide o que
 * guardar, após sucesso.
 *
 * O teto de bytes importa em instância pequena: 100 imagens em cache
 * podem passar de 100 MB se só o número de entradas for limitado.
 */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number; bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly maxBytes: number = Number.POSITIVE_INFINITY,
    private readonly sizeOf: (value: V) => number = () => 0
  ) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.deleteEntry(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    const bytes = Math.max(0, this.sizeOf(value) || 0);
    // Valor maior que o teto inteiro não entra: guardá-lo expulsaria
    // todo o resto e ainda estouraria o orçamento de memória.
    if (bytes > this.maxBytes) return;
    this.deleteEntry(key);
    while (
      this.entries.size >= this.maxEntries
      || this.totalBytes + bytes > this.maxBytes
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.deleteEntry(oldest);
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs, bytes });
    this.totalBytes += bytes;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Bytes atualmente guardados (para testes e diagnóstico). */
  get byteSize(): number {
    return this.totalBytes;
  }

  private deleteEntry(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.totalBytes -= entry.bytes;
    this.entries.delete(key);
  }
}

/** Hash estável (SHA-256) de parâmetros normalizados, para chave de cache. */
/**
 * Tamanho estimado de um valor de cache de metadados/texto, para o
 * teto de bytes do TtlCache: sem ele, 200 entradas de JSON grande
 * (álbum, página, transcrição longa) somavam dezenas de MB retidos
 * sem nenhum limite além da contagem de entradas.
 */
export function estimatedByteSize(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

export function hashParams(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * Compartilha uma única execução entre pedidos simultâneos com a
 * mesma chave: dez pedidos iguais ao mesmo tempo fazem uma só
 * resolução na origem, e todos recebem o mesmo resultado (ou o
 * mesmo erro, sem guardar a falha). Sem isso, cada pedido repetido
 * durante a espera disparava a própria extração/download.
 */
export function shareInflight<T>(
  inflight: Map<string, Promise<T>>,
  key: string,
  task: () => Promise<T>
): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing;
  const promise = Promise.resolve()
    .then(task)
    .finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key);
    });
  inflight.set(key, promise);
  return promise;
}

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'igsh', 'igshid', 'mibextid', 'si', 'feature',
  'share_id', 'sender', 'sfo', 'invite_code', 'xmt', 'ref', 'ref_src',
  'ref_url', 's', 't', 'usp', 'rdid', 'share_url', 'is_from_webapp',
  'sender_device', 'web_id', 'checksum', 'sec_uid', 'u_code', 'did',
  '_r', '_t', 'tt_from', 'share_app_id', 'share_link_id'
]);

/**
 * Identidade canônica de uma URL de mídia para cache: o mesmo
 * conteúdo com parâmetros de rastreamento, host alternativo ou
 * formato de link diferente (watch/shorts/youtu.be, /p//reel/)
 * compartilha a mesma entrada, em vez de resolver de novo na
 * origem a cada variação do link colado pelo usuário.
 */
export function canonicalMediaUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed.toLowerCase();
  }
  const host = parsed.hostname.toLowerCase().replace(/^(?:www\.|m\.|mobile\.|music\.|br\.)/, '');
  const path = parsed.pathname.replace(/\/+$/, '') || '/';

  if (host === 'youtube.com' || host === 'youtu.be' || host === 'youtube-nocookie.com') {
    const id = parsed.searchParams.get('v')
      || path.match(/^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{6,})/)?.[1]
      || (host === 'youtu.be' ? path.slice(1).split('/')[0] : undefined);
    if (id && /^[A-Za-z0-9_-]{6,}$/.test(id)) return `youtube:${id}`;
  }
  if (host === 'instagram.com') {
    const code = path.match(/^\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]{5,})/)?.[1];
    if (code) return `instagram:${code}`;
  }
  if (host === 'tiktok.com') {
    const id = path.match(/\/@[^/]+\/(?:video|photo)\/(\d{5,})/)?.[1];
    if (id) return `tiktok:${id}`;
  }
  if (host === 'pinterest.com') {
    const id = path.match(/^\/pin\/(\d{5,})/)?.[1];
    if (id) return `pinterest:${id}`;
  }
  if (host === 'open.spotify.com') {
    const id = path.match(/^\/(?:intl-[a-z-]+\/)?track\/([A-Za-z0-9]{22})/)?.[1];
    if (id) return `spotify:${id}`;
  }
  if (host === 'x.com' || host === 'twitter.com') {
    const id = path.match(/\/status\/(\d{5,})/)?.[1];
    if (id) return `twitter:${id}`;
  }
  if (host === 'threads.com' || host === 'threads.net') {
    const code = path.match(/\/post\/([A-Za-z0-9_-]{5,})/)?.[1];
    if (code) return `threads:${code}`;
  }
  if (host === 'drive.google.com' || host === 'docs.google.com') {
    const id = path.match(/\/d\/([A-Za-z0-9_-]{10,})/)?.[1]
      || parsed.searchParams.get('id') || undefined;
    if (id) return `drive:${host}:${path.split('/d/')[0]}:${id}`;
  }
  if (host === 'soundcloud.com') {
    return `soundcloud:${path.toLowerCase()}`;
  }
  if (host === 'facebook.com' || host === 'fb.watch') {
    const kept = ['v', 'id', 'story_fbid', 'fbid']
      .map(name => parsed.searchParams.get(name))
      .filter(Boolean)
      .join(':');
    return `facebook:${path.toLowerCase()}${kept ? `:${kept}` : ''}`;
  }

  const params = [...parsed.searchParams.entries()]
    .filter(([name]) => !name.toLowerCase().startsWith('utm_') && !TRACKING_PARAMS.has(name.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
  return `${host}${path}${params ? `?${params}` : ''}`;
}

/** Hash SHA-256 do conteúdo, para chave de cache por arquivo. */
export function hashBytes(data: Uint8Array): string {
  return createHash('sha256')
    .update(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    .digest('hex');
}

/**
 * Deduplicação de pedidos idênticos simultâneos: enquanto um pedido
 * com a mesma chave está em andamento, os demais esperam o mesmo
 * resultado em vez de repetir o trabalho (gerar a mesma imagem duas
 * vezes, transcrever o mesmo arquivo duas vezes etc.). Erro também é
 * compartilhado entre quem esperava, mas não fica guardado: o próximo
 * pedido tenta de novo.
 */
export class InFlightDedupe<V> {
  private readonly pending = new Map<string, Promise<V>>();

  run(key: string, task: () => Promise<V>): Promise<V> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const request = (async () => task())();
    this.pending.set(key, request);
    const release = () => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    };
    void request.then(release, release);
    return request;
  }

  get size(): number {
    return this.pending.size;
  }
}

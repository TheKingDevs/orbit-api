import { join } from 'node:path';
import { markCacheHit } from '@utils/cacheHit.util';
import { randomUUID } from 'node:crypto';
import { DangerError, WarningError } from '@errors/index';
import { Logger } from '@utils/logger';
import { readJsonWithLimit, readTextWithLimit } from '@utils/responseLimit.util';
import { getTempDir } from '@utils/temp.util';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import { TtlCache, shareInflight } from '@utils/ttlCache.util';
import { storageService, type StoredMedia } from '@services/storage.service';
import { ytDlpService } from '@services/ytdlp.service';
import { youtubeService } from '@services/youtube.service';
import type { MediaMetadata } from '@interface/IDownload';
import { youtubeOriginCircuit } from '@utils/originCircuit.util';

export interface SpotifyDownload {
  stored: StoredMedia;
  metadata: MediaMetadata;
  cached?: boolean;
}

const MAX_EMBED_BYTES = 512 * 1024;
/**
 * Prazo total de um download de faixa (metadados + busca + áudio).
 * Sem ele, cada candidato empilhava tentativas de minutos e a
 * requisição ficava sem resposta por mais de 200s (e o trabalho,
 * "running" por mais de 7 min). Estourado o prazo, falha rápida
 * com erro de tempo limite — nunca espera sem fim.
 */
export const SPOTIFY_DEADLINE_MS = 40_000;
export const SPOTIFY_JOB_DEADLINE_MS = 60_000;
export const SPOTIFY_CANDIDATE_CAP_MS = 18_000;
const DURATION_TOLERANCE_SECONDS = 10;

/**
 * Cache de faixas resolvidas (25 min, 200 entradas): repetir o mesmo
 * link devolve o mesmo arquivo sem tocar na origem de novo. O arquivo
 * em /storage/ vive 30 min, então a entrada do cache sempre aponta
 * para um arquivo ainda válido. Só sucessos são guardados.
 */
const spotifyDownloadCache = new TtlCache<SpotifyDownload>(25 * 60 * 1000, 200);

/** Downloads em andamento, por faixa/nome: pedidos iguais compartilham um só. */
const inflightSpotify = new Map<string, Promise<SpotifyDownload>>();

/** Invalida o cache de faixas do Spotify (ex.: testes ou mudança de comportamento). */
export function clearSpotifyDownloadCache(): void {
  spotifyDownloadCache.clear();
}

/** Extrai o id da faixa (22 caracteres) de uma URL de track. */
export function extractSpotifyTrackId(rawUrl: string): string | undefined {
  const match = rawUrl.match(/open\.spotify\.com\/track\/([A-Za-z0-9]{22})(?:[?#/]|$)/i)
    || rawUrl.match(/^spotify:track:([A-Za-z0-9]{22})$/i);
  return match?.[1];
}

export interface SpotifyCandidate {
  videoId: string;
  title: string;
  duration: number;
  channel: string;
}

function normalizeText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

const VERSION_PENALTIES = ['live', 'ao vivo', 'cover', 'karaoke', 'remix', 'sped up', 'slowed', 'nightcore', '8d audio', 'instrumental', 'tribute'];

/**
 * Ordena os resultados da busca de vídeo pela correspondência com a
 * faixa: duração próxima da original, título e artista presentes e
 * versão oficial de áudio primeiro; versões ao vivo/cover/remix por
 * último. Antes só o primeiro resultado era aceito e, quando ele era o
 * clipe (mais longo que a faixa), o download inteiro falhava.
 */
export function rankSpotifyCandidates(
  candidates: SpotifyCandidate[],
  track: { title: string; artist: string; duration?: number }
): SpotifyCandidate[] {
  const titleNorm = normalizeText(track.title);
  const artistNorm = normalizeText(track.artist);
  const scored = candidates
    .filter(candidate => /^[A-Za-z0-9_-]{1,20}$/.test(candidate.videoId) && candidate.duration > 0)
    .filter(candidate => !track.duration
      || Math.abs(candidate.duration - track.duration) <= DURATION_TOLERANCE_SECONDS)
    .map(candidate => {
      const title = normalizeText(candidate.title);
      const channel = normalizeText(candidate.channel);
      let score = 0;
      if (track.duration) score -= Math.abs(candidate.duration - track.duration) * 10;
      if (title.includes(titleNorm)) score += 40;
      if (title.includes(artistNorm) || channel.includes(artistNorm)) score += 25;
      if (/official audio|audio oficial/.test(title) || channel.endsWith(' - topic')) score += 30;
      if (/official (music )?video|clipe oficial/.test(title)) score -= 15;
      for (const penalty of VERSION_PENALTIES) {
        if (title.includes(penalty) && !titleNorm.includes(penalty)) score -= 50;
      }
      return { candidate, score };
    })
    .sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  return scored
    .map(entry => entry.candidate)
    .filter(candidate => (seen.has(candidate.videoId) ? false : (seen.add(candidate.videoId), true)));
}

function parseEmbedMetadata(html: string): { title?: string; artist?: string; duration?: number } {
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  let title: string | undefined;
  let artist: string | undefined;
  if (titleMatch?.[1]) {
    const cleaned = titleMatch[1].replace(/\| Spotify\s*$/i, '').trim();
    const separator = cleaned.lastIndexOf(' - ');
    if (separator > 0) {
      title = cleaned.slice(0, separator).trim();
      artist = cleaned.slice(separator + 3).trim();
    } else {
      title = cleaned;
    }
  }
  const durationMatch = html.match(/"duration"\s*:\s*(\d+)/);
  const durationMs = durationMatch ? Number(durationMatch[1]) : NaN;
  return {
    title: title?.slice(0, 200),
    artist: artist?.slice(0, 200),
    duration: Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs / 1000) : undefined
  };
}

/**
 * Download de áudio de faixa do Spotify, sem chave e sem conta.
 * O áudio vem da faixa correspondente no YouTube (mesmo princípio de
 * ferramentas de backup de biblioteca): os metadados são os do Spotify
 * e a correspondência é validada pela duração.
 */
class SpotifyService {
  async downloadTrack(rawUrl: string, options: { signal?: AbortSignal; deadlineMs?: number } = {}): Promise<SpotifyDownload> {
    const startedAt = Date.now();
    const url = validateSafeUrl(rawUrl, { platform: 'spotify', fieldName: 'url' });
    const trackId = extractSpotifyTrackId(url);
    if (!trackId) {
      throw new WarningError('Informe o link de uma faixa do Spotify (open.spotify.com/track/...) ou pesquise pelo nome da música.', 400);
    }

    const cached = spotifyDownloadCache.get(trackId);
    if (cached) { markCacheHit(); return { ...cached, cached: true }; }
    if (!options.signal) {
      return shareInflight(inflightSpotify, trackId, () => this.downloadTrackInner(trackId, startedAt, options));
    }
    return this.downloadTrackInner(trackId, startedAt, options);
  }

  private async downloadTrackInner(
    trackId: string,
    startedAt: number,
    options: { signal?: AbortSignal; deadlineMs?: number }
  ): Promise<SpotifyDownload> {
    const cached = spotifyDownloadCache.get(trackId);
    if (cached) { markCacheHit(); return { ...cached, cached: true }; }
    const metadata = await this.fetchTrackMetadata(trackId);
    if (!metadata.title || !metadata.artist) {
      throw new WarningError('Não foi possível obter os dados desta faixa do Spotify.', 502);
    }
    const result = await this.downloadByMetadata(
      { ...metadata, title: metadata.title, artist: metadata.artist },
      startedAt,
      options.signal,
      options.deadlineMs
    );
    spotifyDownloadCache.set(trackId, result);
    return result;
  }

  /**
   * Alternativa ao link: pesquisa a música pelo nome em catálogo público
   * de faixas (sem chave) para obter título, artista, duração e capa, e
   * baixa o áudio correspondente pelo mesmo caminho do link.
   */
  async downloadByName(rawName: string, options: { signal?: AbortSignal; deadlineMs?: number } = {}): Promise<SpotifyDownload> {
    const startedAt = Date.now();
    const name = rawName.trim().slice(0, 200);
    if (!name) {
      throw new WarningError('Informe o link da faixa ou o nome da música para pesquisar.', 400);
    }
    const cacheKey = `name:${name.toLowerCase().replace(/\s+/g, ' ')}`;
    const cached = spotifyDownloadCache.get(cacheKey);
    if (cached) { markCacheHit(); return { ...cached, cached: true }; }
    if (!options.signal) {
      return shareInflight(inflightSpotify, cacheKey, () => this.downloadByNameInner(name, cacheKey, startedAt, options));
    }
    return this.downloadByNameInner(name, cacheKey, startedAt, options);
  }

  private async downloadByNameInner(
    name: string,
    cacheKey: string,
    startedAt: number,
    options: { signal?: AbortSignal; deadlineMs?: number }
  ): Promise<SpotifyDownload> {
    const cached = spotifyDownloadCache.get(cacheKey);
    if (cached) { markCacheHit(); return { ...cached, cached: true }; }
    const metadata = await this.searchTrackByName(name);
    const result = await this.downloadByMetadata(
      { ...metadata, title: metadata.title, artist: metadata.artist },
      startedAt,
      options.signal,
      options.deadlineMs
    );
    spotifyDownloadCache.set(cacheKey, result);
    return result;
  }

  private async searchTrackByName(name: string): Promise<{
    title: string;
    artist: string;
    duration?: number;
    thumbnail?: string;
  }> {
    let data: any;
    try {
      const response = await fetch(
        `https://itunes.apple.com/search?term=${encodeURIComponent(name)}&media=music&entity=song&limit=5`,
        { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await readJsonWithLimit(response, 1024 * 1024);
    } catch {
      throw new WarningError('Não foi possível pesquisar esta música agora. Tente novamente ou use o link da faixa.', 502);
    }
    const track = (Array.isArray(data?.results) ? data.results : [])
      .find((item: any) => item?.trackName && item?.artistName);
    if (!track) {
      throw new WarningError('Nenhuma música encontrada para o nome informado.', 404);
    }
    return {
      title: String(track.trackName).slice(0, 200),
      artist: String(track.artistName).slice(0, 200),
      duration: Number(track.trackTimeMillis) > 0 ? Math.round(Number(track.trackTimeMillis) / 1000) : undefined,
      thumbnail: typeof track.artworkUrl100 === 'string'
        ? track.artworkUrl100.replace('100x100', '600x600')
        : undefined
    };
  }

  /**
   * Caminho único de download: busca de vídeo interna (duas consultas em
   * paralelo), candidatos ordenados por correspondência com a faixa e
   * tentativa nos melhores até um entregar o áudio. Sem a cadeia antiga
   * de download completo, que levava minutos e ainda falhava no fim.
   */
  private async downloadByMetadata(
    metadata: {
      title: string;
      artist: string;
      duration?: number;
      thumbnail?: string;
    },
    startedAt: number = Date.now(),
    signal?: AbortSignal,
    deadlineMs: number = SPOTIFY_DEADLINE_MS
  ): Promise<SpotifyDownload> {
    const queries = [
      `${metadata.artist} - ${metadata.title} official audio`,
      `${metadata.artist} - ${metadata.title}`
    ];
    // As duas consultas correm em paralelo, mas a primeira que
    // trouxer candidato válido já libera o download: esperar a mais
    // lenta somava segundos sem mudar a escolha na maioria dos casos.
    const pending = new Map(queries.map((query, index) => [
      index,
      youtubeService.search(query).then(
        value => ({ index, value }),
        () => ({ index, value: undefined })
      )
    ]));
    const candidates: SpotifyCandidate[] = [];
    let ranked: SpotifyCandidate[] = [];
    while (pending.size > 0) {
      const { index, value } = await Promise.race(pending.values());
      pending.delete(index);
      for (const item of value?.data ?? []) {
        candidates.push({
          videoId: item.id,
          title: item.titulo || item.title || '',
          duration: Number(item.segundos) || 0,
          channel: item.canal || item.channel || ''
        });
      }
      ranked = rankSpotifyCandidates(candidates, metadata);
      if (ranked.length > 0) break;
    }
    if (ranked.length === 0) {
      throw new WarningError('Não foi encontrado áudio correspondente a esta faixa.', 502);
    }

    const meta: MediaMetadata = {
      title: metadata.title,
      duration: metadata.duration || ranked[0].duration,
      author: metadata.artist,
      thumbnail: metadata.thumbnail
    };
    if (!youtubeOriginCircuit.allow()) {
      throw new WarningError(
        'A origem do áudio está recusando pedidos deste servidor agora. Tente novamente em instantes ou envie como trabalho em POST /api/jobs.',
        502
      );
    }
    const remainingMs = () => deadlineMs - (Date.now() - startedAt);
    if (remainingMs() < 8_000) {
      youtubeOriginCircuit.releaseProbe();
      throw new WarningError(
        'Não foi possível obter o áudio desta faixa dentro do tempo limite. Tente novamente em instantes ou envie como trabalho em POST /api/jobs.',
        504
      );
    }
    // Dois melhores candidatos em paralelo, cada um com teto próprio
    // e cancelamento real do perdedor: em série, três candidatos sem
    // teto consumiam o prazo inteiro antes do erro.
    const top = ranked.slice(0, 2);
    const controllers = top.map(() => new AbortController());
    const onAbort = () => controllers.forEach(c => c.abort());
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // Hedge: o melhor candidato sai na frente; o segundo só entra
      // se o primeiro demorar — corrida pura entregaria o clipe
      // errado só por terminar antes do áudio oficial.
      const winner = await new Promise<{ produced: { path: string; extension: 'm4a' | 'mp3' }; index: number }>((resolvePromise, rejectPromise) => {
        let failures = 0;
        let settled = false;
        const launched = top.map(() => false);
        const launch = (index: number) => {
          if (settled || launched[index]) return;
          launched[index] = true;
          const cap = Math.min(SPOTIFY_CANDIDATE_CAP_MS, remainingMs());
          this.downloadCandidate(top[index], cap, controllers[index].signal).then(
            produced => {
              if (settled) return;
              settled = true;
              resolvePromise({ produced, index });
            },
            error => {
              if (settled) return;
              failures += 1;
              const next = launched.findIndex(done => !done);
              if (next >= 0 && !signal?.aborted) launch(next);
              else if (failures >= launched.filter(Boolean).length && launched.every(Boolean)) {
                settled = true;
                rejectPromise(error);
              }
            }
          );
        };
        launch(0);
        if (top.length > 1) {
          const hedge = setTimeout(() => launch(1), 6_000);
          hedge.unref?.();
        }
      });
      controllers.forEach((c, i) => { if (i !== winner.index) c.abort(); });
      youtubeOriginCircuit.recordSuccess();
      const stored = await storageService.registerLocalFile(winner.produced.path, 'audio', winner.produced.extension);
      return { stored, metadata: meta };
    } catch (error) {
      controllers.forEach(c => c.abort());
      if (signal?.aborted) {
        youtubeOriginCircuit.releaseProbe();
        throw error;
      }
      // Terceiro candidato só se ainda há orçamento real.
      const third = ranked[2];
      if (third && remainingMs() >= 12_000) {
        try {
          const produced = await this.downloadCandidate(
            third,
            Math.min(SPOTIFY_CANDIDATE_CAP_MS, remainingMs()),
            signal
          );
          youtubeOriginCircuit.recordSuccess();
          const stored = await storageService.registerLocalFile(produced.path, 'audio', produced.extension);
          return { stored, metadata: meta };
        } catch (thirdError) {
          if (signal?.aborted) {
            youtubeOriginCircuit.releaseProbe();
            throw thirdError;
          }
          Logger.warning('Candidatos de áudio do Spotify falharam.', 'Spotify');
        }
      }
      youtubeOriginCircuit.recordFailure();
      throw new WarningError(
        'Não foi possível obter o áudio desta faixa agora. Tente novamente em instantes ou envie como trabalho em POST /api/jobs.',
        502
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async downloadCandidate(
    candidate: SpotifyCandidate,
    deadlineMs: number,
    signal?: AbortSignal
  ): Promise<{ path: string; extension: 'm4a' | 'mp3' }> {
    const videoUrl = `https://www.youtube.com/watch?v=${candidate.videoId}`;
    // Entrega o arquivo baixado, não por referência: a origem estrangula
    // a entrega direta e o arquivo chegava truncado. Baixar aqui
    // garante o áudio íntegro.
    const tmpBase = join(getTempDir(), `spotify-${randomUUID()}`);
    return ytDlpService.downloadAudioBest(videoUrl, tmpBase, { deadlineMs, signal });
  }

  /** Metadados da faixa pela página de incorporação pública + oEmbed (em paralelo). */
  async fetchTrackMetadata(trackId: string): Promise<{
    title?: string;
    artist?: string;
    duration?: number;
    thumbnail?: string;
  }> {
    const [embed, oembed] = await Promise.all([
      this.fetchEmbedMetadata(trackId),
      this.fetchOembedMetadata(trackId)
    ]);
    return {
      title: embed.title || oembed.title,
      artist: embed.artist,
      duration: embed.duration,
      thumbnail: oembed.thumbnail
    };
  }

  private async fetchEmbedMetadata(trackId: string): Promise<{
    title?: string;
    artist?: string;
    duration?: number;
  }> {
    try {
      const response = await fetch(`https://open.spotify.com/embed/track/${trackId}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000)
      });
      if (response.ok) {
        return parseEmbedMetadata(await readTextWithLimit(response, MAX_EMBED_BYTES));
      }
    } catch {
      Logger.warning('Página de incorporação do Spotify falhou.', 'Spotify');
    }
    return {};
  }

  private async fetchOembedMetadata(trackId: string): Promise<{
    title?: string;
    thumbnail?: string;
  }> {
    try {
      const response = await fetch(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${trackId}`)}`,
        { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }
      );
      if (response.ok) {
        const data = await readJsonWithLimit(response, 256 * 1024) as Record<string, unknown>;
        return {
          title: typeof data.title === 'string' ? data.title : undefined,
          thumbnail: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined
        };
      }
    } catch {
      Logger.warning('oEmbed do Spotify falhou.', 'Spotify');
    }
    return {};
  }
}

export const spotifyService = new SpotifyService();

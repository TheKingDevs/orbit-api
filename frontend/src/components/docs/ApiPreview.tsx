"use client";

import Image from "next/image";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiFetch, ApiError } from "@lib/auth/http";
import { Icon } from "@components/dashboard/icons";
import type { ApiDoc, DocPreview } from "@lib/docs";
import JobsPlayground, { JobRunner } from "@components/docs/JobPlayground";
import { classifyJobResult, jobOfferForDoc, type JobView } from "@lib/jobs";
import {
  nextRunnerKey,
  rememberExampleValues,
  usePreviewState
} from "@lib/previewState";

const SHAZAM_SAMPLE =
  "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview211/v4/57/a5/85/57a585aa-f1bc-7619-881b-f8a04a5541d5/mzaf_6906185026678279401.plus.aac.p.m4a";
const SOUNDCLOUD_SAMPLE = "https://soundcloud.com/forss/flickermood";
// Fala real de exemplo (25s, inglês): transcrever/resumir sem arquivo
// usa este áudio, nunca a prévia musical do reconhecimento.
const SPEECH_SAMPLE =
  "https://upload.wikimedia.org/wikipedia/commons/transcoded/e/e5/Dr_John_Hall_voice.ogg/Dr_John_Hall_voice.ogg.mp3";
// Imagem de exemplo do OCR, servida pelo próprio site.
const OCR_SAMPLE = "/ocr-exemplo.png";

type JsonObject = Record<string, unknown>;

interface PreviewField {
  name: string;
  label: string;
  placeholder: string;
  hint?: string;
  multiline?: boolean;
  /** Valores fechados viram seletor, sem digitar tipo errado. */
  options?: { value: string; label: string }[];
}

const LANGUAGE_OPTIONS = [
  { value: "auto", label: "Automático" },
  { value: "pt", label: "Português" },
  { value: "en", label: "Inglês" }
];

const STYLE_OPTIONS = [
  { value: "paragraph", label: "Parágrafo" },
  { value: "bullets", label: "Tópicos" }
];

const LENGTH_OPTIONS = [
  { value: "short", label: "Curto" },
  { value: "medium", label: "Médio" },
  { value: "detailed", label: "Detalhado" }
];

const VIDEO_QUALITY_OPTIONS = [
  { value: "360", label: "Até 360p (mais leve)" },
  { value: "480", label: "Até 480p" },
  { value: "720", label: "Até 720p (padrão)" },
  { value: "1080", label: "Até 1080p (mais pesado)" }
];

const AUDIO_QUALITY_OPTIONS = [
  { value: "", label: "Automático (mais rápido)" },
  { value: "128", label: "MP3 128 kbps" },
  { value: "192", label: "MP3 192 kbps" },
  { value: "320", label: "MP3 320 kbps" }
];

interface YouTubeItem {
  title: string;
  url: string | null;
  image: string | null;
  duration: string | null;
  views: number | null;
  channel: string | null;
  posted: string | null;
}

interface PinItem {
  title: string;
  pinUrl: string | null;
  image: string | null;
  uploader: string | null;
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function get(source: unknown, ...path: string[]): unknown {
  let current = source;

  for (const key of path) {
    const object = asObject(current);
    if (!object) return undefined;
    current = object[key];
  }

  return current;
}

function getText(source: unknown, ...path: string[]): string | null {
  return asText(get(source, ...path));
}

function getArray(source: unknown, ...path: string[]): unknown[] {
  return asArray(get(source, ...path));
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/** URL vinda de provedor externo só vira link/mídia se for http(s). */
function safeHttpUrl(value: string | null | undefined): string | null {
  return value && isHttpUrl(value) ? value : null;
}

/**
 * Link do botão Baixar: mídia hospedada aqui baixa como anexo (com
 * o título como nome do arquivo quando houver); link de fora fica
 * como veio, sem parâmetro nosso mexendo na URL alheia.
 */
function downloadHref(url: string, name?: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.pathname.includes("/storage/")) {
      parsed.searchParams.set("download", "1");
      if (name) parsed.searchParams.set("name", name);
      return parsed.toString();
    }
  } catch {}
  return url;
}

function formatDuration(value: string | null): string | null {
  if (!value) return null;

  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(value);

  if (!match) return value;

  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function fieldsFor(doc: ApiDoc, preview: DocPreview): PreviewField[] {
  switch (preview) {
    case "summarize":
      return [
        { name: "text", label: "Texto para resumir", placeholder: "Cole aqui o texto que deseja resumir.", multiline: true },
        { name: "language", label: "Idioma", placeholder: "auto", options: LANGUAGE_OPTIONS },
        { name: "style", label: "Formato", placeholder: "paragraph", options: STYLE_OPTIONS },
        { name: "length", label: "Tamanho", placeholder: "medium", options: LENGTH_OPTIONS }
      ];
    case "audio-summarize":
      return [
        { name: "language", label: "Idioma do áudio", placeholder: "auto", options: LANGUAGE_OPTIONS },
        { name: "style", label: "Formato do resumo", placeholder: "paragraph", options: STYLE_OPTIONS },
        { name: "length", label: "Tamanho do resumo", placeholder: "medium", options: LENGTH_OPTIONS }
      ];
    case "ocr":
      return [
        { name: "language", label: "Idioma do texto", placeholder: "auto", options: LANGUAGE_OPTIONS }
      ];
    case "ai":
      return [
        {
          name: "query",
          label: "Pergunta ou instrução",
          placeholder: "Explique o que é a Orbit API em uma frase."
        },
        {
          name: "model",
          label: "Perfil da resposta",
          placeholder: "rapido",
          options: [
            { value: "rapido", label: "Rápido" },
            { value: "equilibrado", label: "Equilibrado" }
          ]
        }
      ];
    case "image-generation":
      return [
        { name: "prompt", label: "Descrição da imagem", placeholder: "An orange cat wearing a blue hat, detailed digital illustration", hint: "Descrições em inglês costumam ser seguidas com mais fidelidade." },
        { name: "width", label: "Largura", placeholder: "1024" },
        { name: "height", label: "Altura", placeholder: "1024" },
        { name: "seed", label: "Semente (opcional)", placeholder: "42" },
        { name: "model", label: "Modelo", placeholder: "flux", options: [{ value: "flux", label: "Flux (mais qualidade)" }, { value: "turbo", label: "Turbo (mais rápido)" }] }
      ];
    case "youtube":
      return [
        {
          name: "query",
          label: "Termo de pesquisa",
          placeholder: "gatos fofos"
        },
        {
          name: "limit",
          label: "Quantos vídeos",
          placeholder: "20",
          hint: "De 1 a 50. Padrão: 20.",
          options: [
            { value: "5", label: "5 vídeos" },
            { value: "10", label: "10 vídeos" },
            { value: "20", label: "20 vídeos" },
            { value: "50", label: "50 vídeos" }
          ]
        }
      ];
    case "pinterest":
      return [
        {
          name: "url",
          label: "URL do pin",
          placeholder: "https://br.pinterest.com/pin/..."
        },
        {
          name: "type",
          label: "Tipo de mídia",
          placeholder: "image",
          options: [
            { value: "image", label: "Imagem" },
            { value: "gif", label: "GIF" },
            { value: "video", label: "Vídeo" }
          ]
        }
      ];
    case "shazam":
      return [
        {
          name: "audioUrl",
          label: "URL do áudio",
          placeholder: "https://exemplo.com/audio.mp3"
        }
      ];
    case "tiktok-images":
      return [
        {
          name: "url",
          label: "URL do post",
          placeholder: "https://www.tiktok.com/@usuario/photo/..."
        }
      ];
    case "download": {
      const platform = doc.slug[1];
      const examples: Record<string, string> = {
        spotify: "https://open.spotify.com/track/...",
        threads: "https://www.threads.com/@usuario/post/...",
        "google-drive": "https://drive.google.com/file/d/.../view",
        capcut: "https://www.capcut.com/template-detail/...",
        twitter: "https://x.com/usuario/status/..."
      };
      const fields: PreviewField[] = [
        {
          name: "url",
          label: "URL pública",
          placeholder: examples[platform] ?? "https://...",
          hint: "Link público."
        }
      ];
      if (platform === "threads" || platform === "twitter") {
        fields.push({
          name: "type",
          label: "Tipo de mídia",
          placeholder: "auto",
          options: [
            { value: "auto", label: "Automático" },
            { value: "video", label: "Vídeo" },
            { value: "image", label: "Imagem" }
          ]
        });
      }
      return fields;
    }
    case "media":
      if (doc.path.endsWith("/play_audio")) {
        return [
          {
            name: "name",
            label: "Nome da música",
            placeholder: "Shape of You"
          },
          {
            name: "quality",
            label: "Qualidade do áudio",
            placeholder: "",
            options: AUDIO_QUALITY_OPTIONS
          }
        ];
      }
      if (doc.path.endsWith("/play_video")) {
        return [
          {
            name: "name",
            label: "Nome do vídeo",
            placeholder: "Vídeo de gatos fofos"
          },
          {
            name: "quality",
            label: "Qualidade do vídeo",
            placeholder: "720",
            options: VIDEO_QUALITY_OPTIONS
          }
        ];
      }
      if (doc.path.endsWith("/ytdl_audio") || doc.path.endsWith("/ytdl_video")) {
        const audio = doc.path.endsWith("/ytdl_audio");
        return [
          {
            name: "url",
            label: "URL do vídeo do YouTube",
            placeholder: "https://www.youtube.com/watch?v=..."
          },
          {
            name: "quality",
            label: audio ? "Qualidade do áudio" : "Qualidade do vídeo",
            placeholder: audio ? "" : "720",
            options: audio ? AUDIO_QUALITY_OPTIONS : VIDEO_QUALITY_OPTIONS
          }
        ];
      }
      if (doc.path.endsWith("/instagram")) {
        return [
          {
            name: "url",
            label: "URL do Reel ou post",
            placeholder: "https://www.instagram.com/reel/..."
          },
          {
            name: "type",
            label: "Tipo de mídia",
            placeholder: "video",
            hint: "Álbum traz todas as imagens.",
            options: [
              { value: "video", label: "Vídeo" },
              { value: "image", label: "Imagem" },
              { value: "album", label: "Álbum" }
            ]
          }
        ];
      }
      if (doc.path.includes("/tiktok_")) {
        return [
          {
            name: "url",
            label: doc.path.endsWith("/tiktok_audio")
              ? "URL do vídeo do TikTok"
              : "URL do post do TikTok",
            placeholder: "https://vm.tiktok.com/..."
          }
        ];
      }
      if (doc.path.endsWith("/facebook")) {
        return [
          {
            name: "url",
            label: "URL da publicação do Facebook",
            placeholder: "https://www.facebook.com/.../videos/..."
          },
          {
            name: "type",
            label: "Tipo de mídia",
            placeholder: "video",
            options: [
              { value: "video", label: "Vídeo" },
              { value: "image", label: "Imagem" }
            ]
          }
        ];
      }
      if (doc.path.endsWith("/soundcloud")) {
        return [
          {
            name: "url",
            label: "URL da faixa",
            placeholder: "https://soundcloud.com/usuario/faixa"
          }
        ];
      }
      if (doc.path.endsWith("/spotify")) {
        return [
          {
            name: "url",
            label: "URL da faixa",
            placeholder: "https://open.spotify.com/track/..."
          },
          {
            name: "name",
            label: "Ou pesquise pelo nome da música",
            placeholder: "Shape of You Ed Sheeran"
          }
        ];
      }
      if (doc.path.endsWith("/capcut")) {
        return [
          {
            name: "url",
            label: "URL do template",
            placeholder: "https://www.capcut.com/template-detail/..."
          }
        ];
      }
      return [
        {
          name: "url",
          label: "URL do conteúdo",
          placeholder: "https://www.youtube.com/watch?v=..."
        }
      ];
    case "effects":
      return [
        {
          name: "url",
          label: "URL da imagem",
          placeholder: "https://images.unsplash.com/photo-..."
        },
        {
          name: "effect",
          label: "Efeito",
          placeholder: "circle, invert, blur, pixel, mirror...",
          hint: "invert, blur, mirror, circle, gray, pixel, upscale"
        },
        {
          name: "format",
          label: "Formato de saída",
          placeholder: "png",
          options: [
            { value: "png", label: "PNG" },
            { value: "webp", label: "WebP" }
          ]
        },
        {
          name: "size",
          label: "Tamanho máximo",
          placeholder: "16 a 2048"
        },
        {
          name: "blurRadius",
          label: "Raio do desfoque (blur)",
          placeholder: "8",
          hint: "De 0.1 a 50. Só com o efeito blur."
        },
        {
          name: "pixelSize",
          label: "Tamanho do bloco (pixel)",
          placeholder: "16",
          hint: "De 2 a 128. Só com o efeito pixel."
        },
        {
          name: "upscaleFactor",
          label: "Fator de ampliação (upscale)",
          placeholder: "2",
          hint: "De 1.1 a 4. Só com o efeito upscale."
        },
        {
          name: "mirrorDirection",
          label: "Direção do espelho (mirror)",
          placeholder: "horizontal",
          hint: "Só com o efeito mirror.",
          options: [
            { value: "horizontal", label: "Horizontal" },
            { value: "vertical", label: "Vertical" },
            { value: "both", label: "Horizontal e vertical" }
          ]
        }
      ];
    case "transcribe":
      return [
        {
          name: "language",
          label: "Idioma do áudio",
          placeholder: "auto",
          options: LANGUAGE_OPTIONS
        }
      ];
    case "to-gif":
      return [];
    default:
      return [];
  }
}

// O campo do playground nasce do mesmo exemplo do catálogo que o
// exemplo em JavaScript usa: uma fonte só, sem divergência entre o
// que a pessoa testa e o código que ela copia. Os padrões abaixo só
// completam o que o exemplo não traz (tipo, formato, amostra).
function defaultsFor(doc: ApiDoc, preview: DocPreview): Record<string, string> {
  const fromExample: Record<string, string> = {};
  for (const [name, value] of Object.entries(doc.example ?? {})) {
    if (typeof value === "string") fromExample[name] = value;
  }
  return { ...fromExample, ...playgroundDefaults(doc, preview) };
}

function playgroundDefaults(doc: ApiDoc, preview: DocPreview): Record<string, string> {
  switch (preview) {
    case "ai":
      return { query: "Explique o que é a Orbit API em uma frase.", model: "rapido" };
    case "summarize":
      return {
        language: "pt",
        style: "bullets",
        length: "short"
      };
    case "audio-summarize":
      return { language: "auto", style: "paragraph", length: "medium" };
    case "ocr":
      return { language: "auto" };
    case "image-generation":
      return {
        prompt: "An orange cat wearing a blue hat, sitting on a red chair next to a window, detailed digital illustration",
        width: "1024",
        height: "1024",
        model: "flux"
      };
    case "youtube":
      return { query: "gatos fofos", limit: "20" };
    case "pinterest":
      return { url: "https://br.pinterest.com/pin/769834130090232508/", type: "image" };
    case "shazam":
      return { audioUrl: SHAZAM_SAMPLE };
    case "download": {
      // Exemplos públicos reais, conferidos: cada um retorna mídia.
      const examples: Record<string, Record<string, string>> = {
        threads: { url: "https://www.threads.com/@nasa/post/DdmUzAeFFDu", type: "auto" },
        "google-drive": {
          url: "https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit"
        },
        twitter: { url: "https://x.com/TheEllenShow/status/440322224407314432", type: "auto" }
      };
      return examples[doc.slug[1]] ?? {};
    }
    case "media":
      if (doc.path.endsWith("/play_audio")) {
        return { name: "Shape of You", quality: "" };
      }
      if (doc.path.endsWith("/play_video")) {
        return { quality: "720" };
      }
      if (doc.path.endsWith("/ytdl_audio")) {
        return { url: "https://www.youtube.com/watch?v=kJQP7kiw5Fk", quality: "" };
      }
      if (doc.path.endsWith("/ytdl_video")) {
        return { url: "https://www.youtube.com/watch?v=kJQP7kiw5Fk", quality: "720" };
      }
      if (doc.path.endsWith("/instagram")) {
        return { type: "video" };
      }
      if (doc.path.includes("/tiktok_")) {
        return { url: "https://vm.tiktok.com/ZSpk6mMKE/" };
      }
      if (doc.path.endsWith("/facebook")) {
        return { url: "https://www.facebook.com/cnn/videos/10155529876156509/", type: "video" };
      }
      if (doc.path.endsWith("/soundcloud")) {
        return { url: SOUNDCLOUD_SAMPLE };
      }
      if (doc.path.endsWith("/spotify")) {
        return { url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC" };
      }
      if (doc.path.endsWith("/capcut")) {
        return { url: "https://www.capcut.com/template-detail/7558294474535750973" };
      }
      return { url: "https://www.youtube.com/watch?v=kJQP7kiw5Fk" };
    case "tiktok-images":
      // Post de fotos de verdade (o exemplo antigo era um vídeo e
      // gerava erro de tipo incompatível).
      return { url: "https://www.tiktok.com/@pazeamores/photo/7641950797319703815" };
    case "effects":
      return {
        url: "https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=400",
        effect: "circle",
        format: "png",
        size: "512",
        mirrorDirection: "horizontal"
      };
    case "transcribe":
      return { language: "auto" };
    case "to-gif":
      return {};
    default:
      return {};
  }
}

function RemoteImage({ src, alt, fit = "cover" }: { src: string; alt: string; fit?: "cover" | "contain" }) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-white/[0.03] text-zinc-600">
        <Icon name="image" className="h-6 w-6" />
      </div>
    );
  }

  return (
    <Image
      src={src}
      alt={alt}
      fill
      unoptimized
      sizes="(max-width: 640px) 50vw, 240px"
      onError={() => setFailed(true)}
      className={fit === "contain" ? "object-contain" : "object-cover"}
    />
  );
}

const downloadButtonClass =
  "inline-flex items-center gap-1.5 rounded-lg border border-violet-400/20 bg-violet-400/[0.08] px-3 py-1.5 text-xs font-medium text-violet-200 transition hover:bg-violet-400/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60";

const carouselButtonClass =
  "absolute top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-black/55 text-white backdrop-blur transition hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/70";

/**
 * Carrossel de imagens: mostra uma por vez, com botão para avançar,
 * botão para voltar a partir da segunda, posição real (ex.: 2/9),
 * setas do teclado e deslize no toque.
 */
function CarouselShell({
  total,
  index,
  onIndexChange,
  label,
  viewport,
  footer
}: {
  total: number;
  index: number;
  onIndexChange: (index: number) => void;
  label: string;
  viewport: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const touchX = useRef<number | null>(null);
  const go = (next: number) => onIndexChange(Math.min(Math.max(next, 0), total - 1));

  return (
    <div className="space-y-3">
      <div
        role="region"
        aria-roledescription="carrossel"
        aria-label={label}
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") { event.preventDefault(); go(index + 1); }
          if (event.key === "ArrowLeft") { event.preventDefault(); go(index - 1); }
          if (event.key === "Home") { event.preventDefault(); go(0); }
          if (event.key === "End") { event.preventDefault(); go(total - 1); }
        }}
        onTouchStart={(event) => { touchX.current = event.touches[0]?.clientX ?? null; }}
        onTouchEnd={(event) => {
          const start = touchX.current;
          const end = event.changedTouches[0]?.clientX;
          touchX.current = null;
          if (start === null || end === undefined || Math.abs(end - start) < 40) return;
          go(end < start ? index + 1 : index - 1);
        }}
        className="relative overflow-hidden rounded-xl border border-white/[0.07] bg-[#0c0c0e] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60"
      >
        {viewport}
        {index > 0 && (
          <button type="button" onClick={() => go(index - 1)} aria-label="Imagem anterior" className={`${carouselButtonClass} left-3`}>
            <Icon name="chevron" className="h-5 w-5 rotate-180" />
          </button>
        )}
        {index < total - 1 && (
          <button type="button" onClick={() => go(index + 1)} aria-label="Próxima imagem" className={`${carouselButtonClass} right-3`}>
            <Icon name="chevron" className="h-5 w-5" />
          </button>
        )}
        <span aria-hidden="true" className="absolute right-3 top-3 rounded-full bg-black/55 px-2.5 py-1 text-xs font-medium text-white backdrop-blur">
          {index + 1}/{total}
        </span>
        <span aria-live="polite" className="sr-only">
          Imagem {index + 1} de {total}
        </span>
      </div>
      {total > 1 && total <= 12 && (
        <div className="flex justify-center gap-1.5" aria-hidden="false">
          {Array.from({ length: total }, (_, dot) => (
            <button
              key={dot}
              type="button"
              onClick={() => go(dot)}
              aria-label={`Ir para a imagem ${dot + 1}`}
              aria-current={dot === index || undefined}
              className={`h-1.5 rounded-full transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60 ${dot === index ? "w-5 bg-violet-300" : "w-1.5 bg-white/20 hover:bg-white/40"}`}
            />
          ))}
        </div>
      )}
      {footer}
    </div>
  );
}

function RemoteImageCarousel({ images, alt, links }: { images: string[]; alt: string; links?: (string | null)[] }) {
  const [index, setIndex] = useState(0);
  const current = Math.min(index, images.length - 1);
  const src = images[current];
  return (
    <CarouselShell
      total={images.length}
      index={current}
      onIndexChange={setIndex}
      label={alt}
      viewport={
        <div className="relative aspect-[3/4] max-h-[520px] w-full sm:aspect-[4/3]">
          <RemoteImage key={src} src={src} alt={`${alt} ${current + 1} de ${images.length}`} fit="contain" />
        </div>
      }
      footer={
        <div className="flex justify-end">
          <a href={links?.[current] ?? downloadHref(src)} target="_blank" rel="noreferrer" className={downloadButtonClass}>
            <Icon name="download" className="h-3.5 w-3.5" />
            Baixar esta imagem
          </a>
        </div>
      }
    />
  );
}

function EmptyResult({ message }: { message: string }) {
  return (
    <div className="rounded-xl border border-dashed border-white/[0.12] bg-white/[0.02] px-5 py-8 text-center text-sm text-zinc-500">
      {message}
    </div>
  );
}

function GeneratedImageResult({ generation }: { generation: JsonObject }) {
  const image = asText(generation.img) ?? asText(generation.image) ?? asText(generation.url);
  const [failed, setFailed] = useState(false);

  if (!image || failed) {
    return (
      <EmptyResult
        message={generation.censored === true
          ? "Esta imagem foi ocultada pelo filtro de segurança."
          : "A geração terminou sem uma imagem para mostrar."}
      />
    );
  }

  const src = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(image) || isHttpUrl(image)
    ? image
    : `data:image/webp;base64,${image}`;

  return (
    <div className="space-y-3">
      <div className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#0c0c0e]">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt="Imagem gerada"
          onError={() => setFailed(true)}
          className="mx-auto max-h-[560px] max-w-full object-contain"
        />
      </div>
      <div className="flex justify-end">
        <a href={src} download="imagem-gerada.png" className={downloadButtonClass}>
          <Icon name="download" className="h-3.5 w-3.5" />
          Baixar imagem
        </a>
      </div>
    </div>
  );
}

function AiResult({ data }: { data: unknown }) {
  const summary = getText(data, "summary");
  const texts = getArray(data, "data")
    .map((item) => getText(item, "resposta") ?? getText(item, "response") ?? getText(item, "text"))
    .filter((text): text is string => Boolean(text));

  const direct = summary ?? getText(data, "resposta") ?? getText(data, "resultado", "resposta");

  if (texts.length === 0 && direct) texts.push(direct);
  if (texts.length === 0) {
    return <EmptyResult message="A IA não retornou uma resposta em texto." />;
  }

  return (
    <div className="space-y-3">
      {texts.map((text, index) => (
        <div
          key={index}
          className="rounded-xl border border-white/[0.07] bg-[#0c0c0e] p-4"
        >
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-200">{text}</p>
        </div>
      ))}
    </div>
  );
}

function OcrResult({ data }: { data: unknown }) {
  const text = getText(data, "text") ?? "";

  if (!text) return <EmptyResult message="Nenhum texto foi encontrado na imagem." />;

  return (
    <p className="select-all whitespace-pre-wrap rounded-xl border border-white/[0.07] bg-[#0c0c0e] p-4 text-sm leading-relaxed text-zinc-100">
      {text}
    </p>
  );
}

function AudioSummarizeResult({ data }: { data: unknown }) {
  const summary = getText(data, "summary") ?? "";
  const transcript = getText(data, "text") ?? "";
  if (!summary) return <EmptyResult message="O áudio foi processado, mas não retornou um resumo." />;

  return (
    <div className="space-y-3">
      <AiResult data={{ summary }} />
      {transcript && (
        <details className="rounded-xl border border-white/[0.07] bg-[#151517] p-4">
          <summary className="cursor-pointer text-xs font-semibold text-zinc-300">Ver transcrição</summary>
          <p className="mt-3 whitespace-pre-wrap border-t border-white/[0.06] pt-3 text-sm leading-relaxed text-zinc-400">{transcript}</p>
        </details>
      )}
    </div>
  );
}

function parseYouTube(data: unknown): YouTubeItem[] {
  const source = getArray(data, "data").length > 0
    ? getArray(data, "data")
    : getArray(data, "videos");

  return source
    .map((entry) => {
      const item = asObject(entry);

      return {
        title: getText(item, "titulo") ?? getText(item, "title") ?? "Vídeo sem título",
        url: safeHttpUrl(getText(item, "link") ?? getText(item, "url")),
        image: safeHttpUrl(getText(item, "imagen") ?? getText(item, "thumbnail")),
        duration: getText(item, "duracao") ?? getText(item, "duration"),
        views: asNumber(get(item, "views")) ?? asNumber(get(item, "viewCount")),
        channel: getText(item, "canal") ?? getText(item, "autor", "nome") ?? getText(item, "channel"),
        posted: getText(item, "publicado") ?? getText(item, "published") ?? getText(item, "postado")
      };
    })
    .filter((item) => item.url !== null || item.title !== "Vídeo sem título");
}

function YouTubeResult({ data }: { data: unknown }) {
  const items = parseYouTube(data);

  if (items.length === 0) {
    return <EmptyResult message="Nenhum vídeo encontrado para este termo." />;
  }

  return (
    <div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((item, index) => (
          <a
            key={`${item.url ?? item.title}-${index}`}
            href={item.url ?? "#"}
            target={item.url ? "_blank" : undefined}
            rel={item.url ? "noreferrer" : undefined}
            className="group overflow-hidden rounded-xl border border-white/[0.07] bg-[#151517] transition hover:border-violet-400/30"
          >
            <div className="relative aspect-video bg-white/[0.03]">
              {item.image ? (
                <RemoteImage src={item.image} alt={item.title} />
              ) : (
                <div className="flex h-full items-center justify-center text-zinc-600">
                  <Icon name="youtube" className="h-7 w-7" />
                </div>
              )}
            </div>
            <div className="p-3">
              <p className="line-clamp-2 text-sm font-medium text-zinc-100 group-hover:text-white">
                {item.title}
              </p>
              <p className="mt-1 line-clamp-1 text-xs text-zinc-500">
                {[item.channel, formatDuration(item.duration)]
                  .filter((part): part is string => Boolean(part))
                  .join(" · ")}
              </p>
            </div>
          </a>
        ))}
      </div>
    </div>
  );
}

function TikTokImagesResult({ data }: { data: unknown }) {
  const images = getArray(data, "imagens").filter(
    (value): value is string => typeof value === "string" && isHttpUrl(value)
  );
  const description = getText(data, "descricao");

  if (images.length === 0) {
    return <EmptyResult message="Nenhuma imagem retornada para este post." />;
  }

  return (
    <div className="space-y-3">
      {description && <p className="text-sm leading-relaxed text-zinc-300">{description}</p>}
      <RemoteImageCarousel images={images} alt="Imagem do post" />
    </div>
  );
}

function ShazamResult({ data }: { data: unknown }) {
  const track = asObject(get(data, "resultado"));

  if (!track) {
    return <EmptyResult message="Não foi possível identificar uma música neste áudio." />;
  }

  const title = getText(track, "titulo") ?? "Música identificada";
  const artist = getText(track, "artista");
  const cover = safeHttpUrl(getText(track, "capa"));
  const preview = safeHttpUrl(getText(track, "preview"));
  const url = safeHttpUrl(getText(track, "url_shazam"));

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-white/[0.07] bg-[#151517] p-4 sm:flex-row">
      <div className="relative h-36 w-36 shrink-0 overflow-hidden rounded-xl border border-white/[0.07] bg-white/[0.03]">
        {cover ? (
          <RemoteImage src={cover} alt={title} />
        ) : (
          <div className="flex h-full items-center justify-center text-zinc-600">
            <Icon name="mic" className="h-8 w-8" />
          </div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <h3 className="text-lg font-semibold text-white">{title}</h3>
        <p className="text-sm text-zinc-400">{artist ?? "Artista desconhecido"}</p>


        {preview && (
          <audio controls preload="none" src={preview} className="mt-4 h-9 w-full">
            Seu navegador não suporta a reprodução de áudio.
          </audio>
        )}

        {url && (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-violet-300 transition hover:text-violet-200"
          >
            Abrir a música
            <Icon name="chevron" className="h-3.5 w-3.5" />
          </a>
        )}
      </div>
    </div>
  );
}

function parsePinterest(data: unknown): { query: string | null; count: number | null; pins: PinItem[] } {
  const result = asObject(get(data, "result"));

  if (!result) {
    return { query: null, count: null, pins: [] };
  }

  const pins = getArray(result, "result")
    .map((entry) => {
      const pin = asObject(entry);

      return {
        title: getText(pin, "title") ?? "",
        pinUrl: safeHttpUrl(getText(pin, "pin_url")),
        image: safeHttpUrl(
          getText(pin, "image_url") ??
          getText(pin, "images", "large") ??
          getText(pin, "images", "original")
        ),
        uploader:
          getText(pin, "uploader", "full_name") ?? getText(pin, "uploader", "username")
      };
    })
    .filter((pin) => Boolean(pin.image));

  return {
    query: getText(result, "query"),
    count: asNumber(get(result, "count")),
    pins
  };
}

function DownloadMediaResult({ data }: { data: unknown }) {
  const url = safeHttpUrl(getText(data, "downloadUrl"));
  const mediaType = getText(data, "mediaType");
  const [failed, setFailed] = useState(false);

  if (!url) {
    return <EmptyResult message="Nenhuma mídia retornada para este link." />;
  }

  return (
    <div className="space-y-3">
      <div className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#0c0c0e]">
        {mediaType === "video" ? (
          <video controls preload="metadata" src={url} onError={() => setFailed(true)} className="max-h-[420px] w-full bg-black" />
        ) : mediaType === "audio" ? (
          <div className="p-4">
            <audio controls preload="metadata" src={url} onError={() => setFailed(true)} className="w-full" />
          </div>
        ) : (
          <div className="relative aspect-[3/4] max-h-[520px] w-full sm:aspect-[4/3]">
            <RemoteImage src={url} alt="Mídia baixada" fit="contain" />
          </div>
        )}
      </div>
      {failed && <p className="text-xs text-red-400">Não foi possível carregar a mídia.</p>}
      <div className="flex justify-end">
        <a href={downloadHref(url)} target="_blank" rel="noreferrer" className={downloadButtonClass}>
          <Icon name="download" className="h-3.5 w-3.5" />
          Baixar
        </a>
      </div>
    </div>
  );
}

function PinterestResult({ data }: { data: unknown }) {
  const { pins } = parsePinterest(data);

  if (pins.length === 0) {
    if (getText(data, "downloadUrl")) {
      return <DownloadMediaResult data={data} />;
    }
    return <EmptyResult message="Nenhum pin encontrado." />;
  }

  const images = pins.map((pin) => pin.image).filter((image): image is string => Boolean(image));
  return <RemoteImageCarousel images={images} alt="Pin" links={pins.map((pin) => pin.pinUrl)} />;
}

/**
 * Resultado de mídia (Instagram, TikTok, Facebook, SoundCloud,
 * CapCut, Pinterest e demais downloads): o link devolvido já abre
 * direto no navegador, então o player toca por partes, sem baixar
 * o arquivo inteiro antes, e o botão Baixar entrega o anexo.
 */
function MediaResult({ data }: { data: unknown }) {
  const downloadUrl = getText(data, "downloadUrl") || getText(data, "url");
  const mediaType = getText(data, "mediaType");
  // Título real quando a origem informa; sem ele, o autor real.
  // Nada de título genérico inventado na tela.
  const title = getText(data, "metadata", "title")
    ?? getText(data, "title")
    ?? getText(data, "metadata", "author")
    ?? getText(data, "author");
  const thumbnail = safeHttpUrl(getText(data, "metadata", "thumbnail") || getText(data, "thumbnail"));
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  const isAudio = mediaType === "audio" || /\.(mp3|m4a|ogg|opus)($|\?)/i.test(downloadUrl || "");
  const isVideo = mediaType === "video" || /\.(mp4|webm|mkv|mov)($|\?)/i.test(downloadUrl || "");
  const isImage = !isAudio && !isVideo;
  const albumImages = getArray(data, "images").filter(
    (value): value is string => typeof value === "string" && isHttpUrl(value)
  );

  // Álbum: uma imagem por vez, no carrossel.
  if (albumImages.length > 1) {
    return (
      <div className="space-y-3">
        {title && <p className="text-sm font-medium text-zinc-200">{title}</p>}
        <RemoteImageCarousel
          images={albumImages}
          alt={title ?? "Imagem do álbum"}
          links={albumImages.map((image) => downloadHref(image, title ?? undefined))}
        />
      </div>
    );
  }

  const src = safeHttpUrl(downloadUrl);
  if (!src) {
    return <EmptyResult message="Não foi possível baixar esta mídia." />;
  }
  const failed = failedSrc === src;

  return (
    <div className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#151517] p-4 flex flex-col sm:flex-row gap-4">
      {isImage ? (
        <div className="relative aspect-square max-h-[360px] w-full shrink-0 overflow-hidden rounded-xl border border-white/[0.07] bg-white/[0.03]">
          {failed ? (
            <div className="flex h-full items-center justify-center px-4 text-center text-sm text-zinc-500">
              Não foi possível carregar a mídia.
            </div>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={src} alt={title ?? "Imagem baixada"} onError={() => setFailedSrc(src)} className="h-full w-full object-contain" />
          )}
        </div>
      ) : (
        <div className="relative h-44 w-full sm:h-36 sm:w-36 shrink-0 overflow-hidden rounded-xl border border-white/[0.07] bg-white/[0.03]">
          {thumbnail ? (
            <RemoteImage src={thumbnail} alt={title ?? "Capa da mídia"} />
          ) : isAudio ? (
            <div className="flex h-full items-center justify-center text-zinc-600">
              <Icon name="mic" className="h-8 w-8" />
            </div>
          ) : (
            <div className="flex h-full items-center justify-center text-zinc-600">
              <Icon name="youtube" className="h-8 w-8" />
            </div>
          )}
        </div>
      )}

      <div className="min-w-0 flex-1">
        {title && <h3 className="text-base font-semibold text-white sm:text-lg">{title}</h3>}

        {failed && !isImage && <p className="mt-3 text-xs text-red-400">Não foi possível carregar a mídia.</p>}

        {isAudio ? (
          <audio controls preload="metadata" src={src} onError={() => setFailedSrc(src)} className="mt-4 h-9 w-full">
            Seu navegador não suporta a reprodução de áudio.
          </audio>
        ) : isVideo ? (
          <video controls preload="metadata" src={src} poster={thumbnail ?? undefined} onError={() => setFailedSrc(src)} className="mt-4 max-h-[360px] w-full rounded-lg bg-black" />
        ) : null}

        <div className="mt-4 flex flex-wrap gap-2">
          <a href={downloadHref(src, title ?? undefined)} target="_blank" rel="noreferrer" className={downloadButtonClass}>
            <Icon name="download" className="h-3.5 w-3.5" />
            Baixar
          </a>
        </div>
      </div>
    </div>
  );
}

function EffectsResult({ data }: { data: unknown }) {
  const blobUrl = getText(data, "blobUrl");

  if (!blobUrl) {
    return <EmptyResult message="Não foi possível aplicar o efeito nesta imagem." />;
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-center overflow-hidden rounded-xl border border-white/[0.07] bg-[#0c0c0e]">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={blobUrl} alt="Imagem com efeito aplicado" className="max-h-[420px] max-w-full object-contain" />
      </div>
      <div className="flex justify-end">
        <a href={blobUrl} download="imagem-com-efeito.png" className={downloadButtonClass}>
          <Icon name="download" className="h-3.5 w-3.5" />
          Baixar imagem
        </a>
      </div>
    </div>
  );
}

function TranscribeResult({ data }: { data: unknown }) {
  const text = getText(data, "text") ?? "";
  const [copied, setCopied] = useState(false);

  function copyText() {
    if (!text) return;
    navigator.clipboard?.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  if (!text) {
    return <EmptyResult message="Nenhum texto foi reconhecido neste áudio." />;
  }

  return (
    <div className="space-y-3">
      <p className="select-all whitespace-pre-wrap rounded-xl border border-white/[0.07] bg-[#0c0c0e] p-4 text-sm leading-relaxed text-zinc-100">
        {text}
      </p>
      <div className="flex justify-end">
        <button
          type="button"
          onClick={copyText}
          className="rounded-lg border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60"
        >
          {copied ? "Copiado!" : "Copiar texto"}
        </button>
      </div>
    </div>
  );
}

function ToGifResult({ data }: { data: unknown }) {
  const blobUrl = getText(data, "blobUrl");

  if (!blobUrl) {
    return <EmptyResult message="Não foi possível converter esta imagem." />;
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-center overflow-hidden rounded-xl border border-white/[0.07] bg-[#0c0c0e]">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={blobUrl} alt="GIF convertido" className="max-h-[420px] max-w-full object-contain" />
      </div>
      <div className="flex justify-end">
        <a href={blobUrl} download="orbit-convertido.gif" className={downloadButtonClass}>
          <Icon name="download" className="h-3.5 w-3.5" />
          Baixar GIF
        </a>
      </div>
    </div>
  );
}

interface DownloadMediaItem {
  type: "video" | "image" | "gif";
  url: string;
  thumbnail: string | null;
}

function parseDownloadMedia(data: unknown): DownloadMediaItem[] {
  const items: DownloadMediaItem[] = [];
  const push = (type: unknown, url: unknown, thumbnail?: unknown) => {
    const text = asText(url);
    if (!text || !isHttpUrl(text) || items.some((item) => item.url === text)) return;
    const kind = asText(type)?.toLowerCase() ?? "";
    items.push({
      type: kind.includes("video") || /\.(mp4|webm|mov)($|\?)/i.test(text)
        ? "video"
        : kind.includes("gif") || /\.gif($|\?)/i.test(text)
          ? "gif"
          : "image",
      url: text,
      thumbnail: safeHttpUrl(asText(thumbnail))
    });
  };

  for (const entry of getArray(data, "media")) {
    push(get(entry, "type"), get(entry, "url") ?? get(entry, "download"), get(entry, "thumbnail"));
  }
  for (const image of getArray(data, "images")) {
    push("image", typeof image === "string" ? image : get(image, "url"));
  }
  if (items.length === 0) {
    push(get(data, "type") ?? get(data, "mediaType"), get(data, "video"));
    push(get(data, "type") ?? get(data, "mediaType"), get(data, "image"));
  }
  if (items.length === 0) {
    push(get(data, "mediaType") ?? get(data, "type"), get(data, "downloadUrl") ?? get(data, "download"));
  }
  return items;
}

/** Tamanho do arquivo em texto curto; número é bytes, texto vem pronto. */
function formatFileSize(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const units = ["B", "KB", "MB", "GB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 100 || unit === 0 ? Math.round(size) : size.toFixed(1).replace(".", ",")} ${units[unit]}`;
}

/**
 * Resultado de download (Threads, X/Twitter, Google Drive): mostra a
 * mídia de verdade — vídeo tocável, imagem ou arquivo limpo — em
 * vez dos metadados em JSON.
 */
function DownloadResult({ data }: { data: unknown }) {
  const filename = getText(data, "filename") ?? getText(data, "data", "filename");
  const downloadUrl = safeHttpUrl(getText(data, "downloadUrl") ?? getText(data, "data", "downloadUrl"));

  // Arquivo do Drive: mídia toca/mostra aqui mesmo, com o link
  // devolvido; documento e planilha aparecem limpos, com nome,
  // tamanho e download. Prévia incorporada de terceiro não entra:
  // o navegador bloqueia esse conteúdo.
  if (filename && downloadUrl) {
    const rawPreviewUrl = safeHttpUrl(getText(data, "previewUrl") ?? getText(data, "data", "previewUrl"));
    const previewUrl = rawPreviewUrl && !/^https:\/\/drive\.google\.com\/file\/d\/[^/]+\/preview/i.test(rawPreviewUrl)
      ? rawPreviewUrl
      : downloadUrl;
    const declaredKind = getText(data, "mediaType") ?? getText(data, "data", "mediaType");
    const extension = filename.split(".").pop()?.toLowerCase() ?? "";
    const kind = declaredKind && declaredKind !== "file"
      ? declaredKind
      : ["mp4", "webm", "mov", "mkv"].includes(extension)
        ? "video"
        : ["mp3", "m4a", "ogg", "oga", "opus"].includes(extension)
          ? "audio"
          : ["jpg", "jpeg", "png", "webp", "gif"].includes(extension)
            ? "image"
            : "file";
    const size = formatFileSize(get(data, "filesize") ?? get(data, "size") ?? get(data, "data", "filesize"));
    return (
      <div className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#151517]">
        {kind === "video" ? (
          <video controls preload="metadata" src={previewUrl} className="max-h-[420px] w-full bg-black" />
        ) : kind === "audio" ? (
          <div className="p-4">
            <audio controls preload="metadata" src={previewUrl} className="w-full" />
          </div>
        ) : kind === "image" ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={previewUrl} alt={filename} className="max-h-[420px] w-full object-contain" />
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-zinc-200">{filename}</p>
            {size && <p className="mt-0.5 text-xs text-zinc-500">{size}</p>}
          </div>
          <a
            href={downloadHref(downloadUrl, filename)}
            target="_blank"
            rel="noreferrer"
            className={downloadButtonClass}
          >
            <Icon name="download" className="h-3.5 w-3.5" />
            Baixar arquivo
          </a>
        </div>
      </div>
    );
  }

  const items = parseDownloadMedia(data);
  if (items.length === 0) {
    return <EmptyResult message="A publicação não retornou mídia exibível." />;
  }

  const title = getText(data, "text") ?? getText(data, "title");
  const videos = items.filter((item) => item.type === "video");
  const images = items.filter((item) => item.type !== "video");

  return (
    <div className="space-y-3">
      {title && <p className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-300">{title}</p>}
      {videos.map((item, index) => (
        <div key={`${item.url}-${index}`} className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#151517]">
          <video
            controls
            preload="metadata"
            src={item.url}
            poster={item.thumbnail ?? undefined}
            className="max-h-[420px] w-full bg-black"
          />
          <div className="flex justify-end p-3">
            <a
              href={downloadHref(item.url)}
              target="_blank"
              rel="noreferrer"
              className={downloadButtonClass}
            >
              <Icon name="download" className="h-3.5 w-3.5" />
              Baixar vídeo
            </a>
          </div>
        </div>
      ))}
      {images.length > 0 && (
        <RemoteImageCarousel images={images.map((item) => item.url)} alt="Imagem da publicação" links={images.map((item) => downloadHref(item.url))} />
      )}
    </div>
  );
}

function JsonFallback() {
  return <EmptyResult message="Resultado recebido, mas sem uma prévia para mostrar aqui." />;
}

function PreviewResult({
  preview,
  data
}: {
  preview: DocPreview;
  data: unknown;
}) {
  switch (preview) {
    case "ai":
    case "summarize":
      return <AiResult data={data} />;
    case "audio-summarize":
      return <AudioSummarizeResult data={data} />;
    case "ocr":
      return <OcrResult data={data} />;
    case "image-generation": {
      const imageUrl = asText((data as JsonObject | null)?.imageUrl);
      if (imageUrl) return <GeneratedImageResult generation={{ image: imageUrl }} />;
      const generations = getArray(data, "generations");
      const first = asObject(generations[0]);
      return first ? <GeneratedImageResult generation={first} /> : <EmptyResult message="A geração terminou sem retornar uma imagem exibível." />;
    }
    case "youtube":
      return <YouTubeResult data={data} />;
    case "shazam":
      return <ShazamResult data={data} />;
    case "tiktok-images":
      return <TikTokImagesResult data={data} />;
    case "pinterest":
      return <PinterestResult data={data} />;
    case "download":
      return <DownloadResult data={data} />;
    case "media":
      return <MediaResult data={data} />;
    case "effects":
      return <EffectsResult data={data} />;
    case "transcribe":
      return <TranscribeResult data={data} />;
    case "to-gif":
      return <ToGifResult data={data} />;
    default:
      return <JsonFallback />;
  }
}

/** Resultado real de um trabalho no preview limpo do tipo certo. */
function renderJobResult(job: JobView) {
  switch (classifyJobResult(job.result)) {
    case "image":
      return <PreviewResult preview="image-generation" data={job.result} />;
    case "media":
      return <MediaResult data={job.result} />;
    case "download":
      return <DownloadResult data={job.result} />;
    case "tiktok-images":
      return <TikTokImagesResult data={job.result} />;
    case "summary":
      return <AudioSummarizeResult data={job.result} />;
    case "text":
      return <TranscribeResult data={job.result} />;
    default:
      return <EmptyResult message="Trabalho concluído, mas sem mídia para mostrar aqui." />;
  }
}

interface ImageJobStatus {
  id: string;
  status: string;
  queuePosition: number | null;
  result?: unknown;
  error?: { message?: string };
}

/** Espera que pode ser interrompida pelo cancelamento. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException("Abortado", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new DOMException("Abortado", "AbortError"));
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface PreviewRunState {
  values: Record<string, string>;
  selectedFile: File | null;
  result: unknown;
  error: string | null;
  loading: boolean;
  // Estado real do trabalho de geração de imagem (sem progresso
  // inventado): só status, posição real na fila e o instante do
  // envio, do qual os segundos decorridos são calculados.
  jobInfo: { status: string; queuePosition: number | null } | null;
  jobStartedAt: number | null;
  errorStatus: number | null;
  offerRunner: { key: string; payload: Record<string, unknown> } | null;
}

/**
 * Controle da consulta de estado da geração de imagem, fora do
 * estado exibido: cancelar precisa alcançar a consulta mesmo depois
 * de sair da página e voltar.
 */
const imageJobControls = new Map<
  string,
  { controller: AbortController; jobId: string | null }
>();

export function previewStateKey(doc: ApiDoc): string {
  return `preview:${doc.slug.join("/")}:${doc.variantId ?? ""}`;
}

export default function ApiPreview({
  doc,
  preview,
  onValuesChange
}: {
  doc: ApiDoc;
  preview: DocPreview;
  /** Estado atual dos campos, para o exemplo de código acompanhar. */
  onValuesChange?: (values: Record<string, string>) => void;
}) {
  const fields = fieldsFor(doc, preview);
  // Formulário, execução e resultado moram no registro da prévia,
  // não no componente: navegar para outra página do painel e voltar
  // mostra tudo como foi deixado, e a execução em andamento continua
  // e entrega o resultado aqui.
  const stateKey = previewStateKey(doc);
  const [state, update] = usePreviewState<PreviewRunState>(stateKey, () => ({
    values: defaultsFor(doc, preview),
    selectedFile: null,
    result: null,
    error: null,
    loading: false,
    jobInfo: null,
    jobStartedAt: null,
    errorStatus: null,
    offerRunner: null
  }));
  const {
    values,
    selectedFile,
    result,
    error,
    loading,
    jobInfo,
    errorStatus,
    offerRunner
  } = state;
  const setValues = (
    next:
      | Record<string, string>
      | ((current: Record<string, string>) => Record<string, string>)
  ) =>
    update((current) => ({
      values: typeof next === "function" ? next(current.values) : next
    }));
  const setSelectedFile = (file: File | null) => update({ selectedFile: file });

  // Segundos decorridos da geração, recalculados do envio: voltar
  // para a página mostra o tempo real, não um contador reiniciado.
  const [jobElapsedSec, setJobElapsedSec] = useState(0);
  const jobStartedAt = state.jobStartedAt;
  useEffect(() => {
    const tick = () =>
      setJobElapsedSec(
        jobStartedAt === null
          ? 0
          : Math.max(0, Math.floor((Date.now() - jobStartedAt) / 1000))
      );
    tick();
    if (!loading || jobStartedAt === null) return;
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [loading, jobStartedAt]);

  // Escrita no registro da prévia: vale com a tela montada ou não,
  // então a execução termina e o resultado espera aqui mesmo que a
  // pessoa navegue para outra página no meio.
  const setResult = (result: unknown) => update({ result });
  const setError = (error: string | null) => update({ error });
  const setLoading = (loading: boolean) => update({ loading });
  const setErrorStatus = (errorStatus: number | null) => update({ errorStatus });
  const setJobInfo = (jobInfo: PreviewRunState["jobInfo"]) => update({ jobInfo });
  const setOfferRunner = (offerRunner: PreviewRunState["offerRunner"]) =>
    update({ offerRunner });

  const onValuesChangeRef = useRef(onValuesChange);
  useEffect(() => {
    onValuesChangeRef.current = onValuesChange;
  });
  useEffect(() => {
    // Na página de trabalhos quem reporta os campos é o playground
    // de trabalhos; reportar daqui sobrescreveria com o catálogo.
    if (preview === "jobs") return;
    rememberExampleValues(stateKey, values);
    onValuesChangeRef.current?.(values);
  }, [values, preview, stateKey]);

  async function cancelImageJob(): Promise<void> {
    const control = imageJobControls.get(stateKey);
    if (!control?.jobId) return;
    try {
      await apiFetch(`/api/jobs/${control.jobId}`, { method: "DELETE" });
    } catch {
      // O abort abaixo encerra a consulta; se o cancelamento falhar
      // no servidor, o status real aparece na próxima consulta.
    }
    control.controller.abort();
    setError("Geração cancelada.");
  }

  if (preview === "jobs") {
    return (
      <JobsPlayground
        stateKey={stateKey}
        renderResult={renderJobResult}
        onValuesChange={onValuesChange}
      />
    );
  }

  // Play, Spotify e YTDL: a origem recusa este servidor com frequência.
  // O playground oferece enviar como trabalho (mais tempo e nova
  // tentativa de resolução), com o custo dito antes do clique.
  const jobOffer = jobOfferForDoc(doc.path, values);

  function sendAsJob(): void {
    if (!jobOffer) return;
    setOfferRunner({ key: nextRunnerKey(stateKey), payload: jobOffer.payload });
    setError(null);
    setErrorStatus(null);
    setResult(null);
  }

  const hasValues =
    preview === "to-gif" ||
    preview === "transcribe" ||
    preview === "audio-summarize" ||
    preview === "ocr" ||
    (preview === "shazam" && Boolean(selectedFile)) ||
    fields.length === 0 ||
    fields.some((field) => Boolean(values[field.name]?.trim()));

  async function runPreview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Já executando (inclusive execução retomada ao voltar para a
    // página): enviar de novo consumiria outro request à toa.
    if (loading) return;

    if (preview === "image-generation") {
      // Geração por trabalhos: envia, recebe 202 na hora e consulta o
      // status real a cada 2s. A consulta não consome cota do plano.
      // Nenhum texto aqui inventa tempo ou progresso: só o estado real,
      // a posição real na fila e os segundos decorridos desde o envio.
      const controller = new AbortController();
      const control = { controller, jobId: null as string | null };
      imageJobControls.set(stateKey, control);
      update({
        loading: true,
        error: null,
        result: null,
        jobInfo: null,
        jobStartedAt: Date.now()
      });
      try {
        const body: Record<string, unknown> = { type: "image", prompt: values.prompt?.trim() };
        for (const name of ["width", "height", "seed"]) {
          const value = Number(values[name]);
          if (Number.isFinite(value) && value > 0) body[name] = value;
        }
        if (values.model?.trim()) body.model = values.model.trim();
        const submitted = await apiFetch<{ job: ImageJobStatus }>("/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal
        });
        const jobId = submitted.job.id;
        control.jobId = jobId;
        setJobInfo({ status: submitted.job.status, queuePosition: submitted.job.queuePosition });
        for (;;) {
          await abortableSleep(2000, controller.signal);
          const data = await apiFetch<{ job: ImageJobStatus }>(`/api/jobs/${jobId}`, {
            signal: controller.signal
          });
          const job = data.job;
          setJobInfo({ status: job.status, queuePosition: job.queuePosition });
          if (job.status === "succeeded") {
            setResult(job.result ?? null);
            break;
          }
          if (job.status === "failed") {
            setError(job.error?.message || "A geração falhou.");
            break;
          }
          if (job.status === "cancelled") {
            setError("Geração cancelada.");
            break;
          }
          if (job.status === "expired") {
            setError("A geração expirou antes de terminar. Envie novamente.");
            break;
          }
        }
      } catch (requestError) {
        if (!controller.signal.aborted) {
          setError(
            requestError instanceof ApiError
              ? requestError.message
              : requestError instanceof Error
                ? requestError.message
                : "Não foi possível gerar a imagem."
          );
        }
      } finally {
        update({ loading: false, jobStartedAt: null });
        if (imageJobControls.get(stateKey) === control) {
          imageJobControls.delete(stateKey);
        }
      }
      return;
    }

    if (preview === "summarize") {
      setLoading(true);
      setError(null);
      setResult(null);

      try {
        const body: Record<string, string> = { text: values.text?.trim() ?? "" };
        for (const name of ["language", "style", "length"]) {
          const value = values[name]?.trim();
          if (value) body[name] = value;
        }
        const data = await apiFetch<unknown>(doc.path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        });
        setResult(data);
      } catch (requestError) {
        setError(requestError instanceof ApiError ? requestError.message : "Não foi possível gerar o resumo.");
      } finally {
        setLoading(false);
      }
      return;
    }

    if (preview === "ocr") {
      setLoading(true);
      setError(null);
      setResult(null);

      try {
        const formData = new FormData();
        if (selectedFile) {
          formData.append("file", selectedFile);
        } else {
          const sampleRes = await fetch(OCR_SAMPLE);
          if (!sampleRes.ok) throw new Error("Não foi possível carregar a imagem de exemplo.");
          formData.append("file", await sampleRes.blob(), "ocr-exemplo.png");
        }
        if (values.language?.trim()) formData.append("language", values.language.trim());
        const data = await apiFetch<unknown>(doc.path, { method: "POST", body: formData });
        setResult(data);
      } catch (requestError) {
        setError(requestError instanceof ApiError ? requestError.message : "Não foi possível extrair o texto da imagem.");
      } finally {
        setLoading(false);
      }
      return;
    }

    if (preview === "audio-summarize") {
      setLoading(true);
      setError(null);
      setResult(null);

      try {
        const formData = new FormData();
        if (selectedFile) {
          formData.append("file", selectedFile);
        } else {
          const sampleRes = await fetch(SPEECH_SAMPLE);
          if (!sampleRes.ok) throw new Error("Não foi possível carregar o áudio de exemplo.");
          const sampleBlob = await sampleRes.blob();
          formData.append("file", sampleBlob, "sample.mp3");
        }
        for (const name of ["language", "style", "length"]) {
          const value = values[name]?.trim();
          if (value) formData.append(name, value);
        }
        const data = await apiFetch<unknown>(doc.path, { method: "POST", body: formData });
        setResult(data);
      } catch (requestError) {
        setError(requestError instanceof ApiError ? requestError.message : "Não foi possível resumir o áudio.");
      } finally {
        setLoading(false);
      }
      return;
    }

    if (preview === "transcribe") {
      setLoading(true);
      setError(null);
      setResult(null);

      try {
        const formData = new FormData();
        if (selectedFile) {
          formData.append("file", selectedFile);
        } else {
          const sampleRes = await fetch(SPEECH_SAMPLE);
          if (!sampleRes.ok) throw new Error("Não foi possível carregar o áudio de exemplo.");
          const sampleBlob = await sampleRes.blob();
          formData.append("file", sampleBlob, "sample.mp3");
        }
        if (values.language?.trim()) {
          formData.append("language", values.language.trim());
        }
        const data = await apiFetch<unknown>("/api/transcribe", {
          method: "POST",
          body: formData
        });
        setResult(data);
      } catch (requestError) {
        setError(
          requestError instanceof ApiError
            ? requestError.message
            : "Não foi possível executar a transcrição."
        );
      } finally {
        setLoading(false);
      }
      return;
    }

    if (preview === "shazam" && selectedFile) {
      setLoading(true);
      setError(null);
      setResult(null);
      try {
        const formData = new FormData();
        formData.append("file", selectedFile);
        const data = await apiFetch<unknown>(doc.path, { method: "POST", body: formData });
        setResult(data);
      } catch (requestError) {
        setError(requestError instanceof ApiError ? requestError.message : "Não foi possível identificar este áudio.");
      } finally {
        setLoading(false);
      }
      return;
    }

    if (preview === "to-gif") {
      setLoading(true);
      setError(null);
      setResult(null);

      try {
        let fileBlob: Blob | null = selectedFile;
        if (!fileBlob) {
          const sampleRes = await fetch("/api/sticker/brat?text=Orbit&preview=docs");
          fileBlob = await sampleRes.blob();
        }
        const formData = new FormData();
        formData.append("file", fileBlob, "sticker.png");
        const data = await apiFetch<{ blobUrl: string }>("/api/utility/to-gif", {
          method: "POST",
          body: formData
        });
        setResult(data);
      } catch (requestError) {
        setError(
          requestError instanceof ApiError
            ? requestError.message
            : "Não foi possível converter a imagem para GIF."
        );
      } finally {
        setLoading(false);
      }
      return;
    }

    if (preview === "effects") {
      setLoading(true);
      setError(null);
      setResult(null);

      try {
        const params = new URLSearchParams();
        if (values.url?.trim()) params.set("url", values.url.trim());
        if (values.effect?.trim()) params.set("effect", values.effect.trim());
        if (values.format?.trim()) params.set("format", values.format.trim());
        if (values.size?.trim()) params.set("size", values.size.trim());
        if (values.blurRadius?.trim()) params.set("blurRadius", values.blurRadius.trim());
        if (values.pixelSize?.trim()) params.set("pixelSize", values.pixelSize.trim());
        if (values.upscaleFactor?.trim()) params.set("upscaleFactor", values.upscaleFactor.trim());
        if (values.mirrorDirection?.trim()) params.set("mirrorDirection", values.mirrorDirection.trim());
        params.set("preview", "docs");

        const data = await apiFetch<{ blobUrl: string }>(`${doc.path}?${params.toString()}`);
        setResult({ ...data, effect: values.effect || "efeito", originalUrl: values.url });
      } catch (requestError) {
        setError(
          requestError instanceof ApiError
            ? requestError.message
            : "Não foi possível aplicar os efeitos na imagem."
        );
      } finally {
        setLoading(false);
      }
      return;
    }

    const params = new URLSearchParams();

    if (preview === "pinterest") {
      const url = values.url?.trim();
      const type = values.type?.trim();

      if (url) params.set("url", url);
      if (type) params.set("type", type);
    } else {
      for (const field of fields) {
        const value = values[field.name]?.trim();
        if (value) params.set(field.name, value);
      }
    }

    if (!params.toString()) {
      setError("Preencha os campos para executar a pré-visualização.");
      return;
    }

    setLoading(true);
    setError(null);
    setErrorStatus(null);
    setOfferRunner(null);
    setResult(null);

    try {
      const data = await apiFetch<unknown>(`${doc.path}?${params.toString()}`);
      setResult(data);
    } catch (requestError) {
      setErrorStatus(requestError instanceof ApiError ? requestError.status : null);
      setError(
        requestError instanceof ApiError
          ? requestError.message
          : "Não foi possível concluir o teste. Tente novamente."
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mt-7">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-200">
            <Icon name="eye" className="h-4 w-4 text-violet-300" />
            Pré-visualização
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-zinc-500">
            Teste aqui e veja o resultado.
          </p>
        </div>

        <span className="rounded-full border border-amber-400/20 bg-amber-400/[0.08] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-amber-200">
          Consome 1 request
        </span>
      </div>

      <form onSubmit={runPreview} className="mt-4 space-y-3">
        {fields.length > 0 && (
          <div className={fields.length > 1 ? "grid gap-3 sm:grid-cols-2" : ""}>
            {fields.map((field) => (
              <label key={field.name} className="block">
                <span className="mb-1.5 block text-xs font-medium text-zinc-500">
                  {field.label}
                </span>
                {field.options ? (
                  <select
                    value={values[field.name] ?? field.placeholder}
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [field.name]: event.target.value }))
                    }
                    className="h-11 w-full rounded-xl border border-white/[0.08] bg-[#0c0c0e] px-3 text-sm text-white outline-none transition focus:border-white/20"
                  >
                    {field.options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                ) : field.multiline ? (
                  <textarea
                    value={values[field.name] ?? ""}
                    onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
                    placeholder={field.placeholder}
                    rows={6}
                    spellCheck={false}
                    className="w-full resize-y rounded-xl border border-white/[0.08] bg-[#0c0c0e] px-3 py-3 text-sm leading-relaxed text-white outline-none transition placeholder:text-zinc-600 focus:border-white/20"
                  />
                ) : (
                  <input
                    type="text"
                    value={values[field.name] ?? ""}
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [field.name]: event.target.value }))
                    }
                    placeholder={field.placeholder}
                    autoComplete="off"
                    spellCheck={false}
                    className="h-11 w-full rounded-xl border border-white/[0.08] bg-[#0c0c0e] px-3 text-sm text-white outline-none transition placeholder:text-zinc-600 focus:border-white/20"
                  />
                )}
                {field.hint && (
                  <span className="mt-1 block text-[11px] text-zinc-600">{field.hint}</span>
                )}
              </label>
            ))}
          </div>
        )}

        {(preview === "transcribe" || preview === "audio-summarize" || preview === "shazam") && (
          <div className="rounded-xl border border-white/[0.08] bg-[#0c0c0e] p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-400">Arquivo de áudio (máx. 50 MB)</span>
              <span className="text-[11px] text-zinc-500 truncate max-w-[200px]">
                {selectedFile ? selectedFile.name : preview === "shazam" ? "Nenhum selecionado (usará áudio de exemplo)" : "Nenhum selecionado (usará fala de exemplo)"}
              </span>
            </div>
            <input
              type="file"
              accept={preview === "shazam" ? "audio/*" : "audio/*,video/*"}
              onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
              className="block w-full text-xs text-zinc-400 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-white/10 file:bg-white/[0.04] file:text-xs file:font-semibold file:text-zinc-200 file:cursor-pointer hover:file:bg-white/[0.08]"
            />
          </div>
        )}

        {preview === "ocr" && (
          <div className="rounded-xl border border-white/[0.08] bg-[#0c0c0e] p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-400">Imagem para OCR</span>
              <span className="text-[11px] text-zinc-500 truncate max-w-[200px]">
                {selectedFile ? selectedFile.name : "Nenhuma selecionada (usará imagem de exemplo)"}
              </span>
            </div>
            <input
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp,image/bmp,image/tiff"
              onChange={(event) => setSelectedFile(event.target.files?.[0] ?? null)}
              className="block w-full text-xs text-zinc-400 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-white/10 file:bg-white/[0.04] file:text-xs file:font-semibold file:text-zinc-200 file:cursor-pointer hover:file:bg-white/[0.08]"
            />
          </div>
        )}

        {preview === "to-gif" && (
          <div className="rounded-xl border border-white/[0.08] bg-[#0c0c0e] p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-400">Imagem para converter</span>
              <span className="text-[11px] text-zinc-500 truncate max-w-[200px]">
                {selectedFile ? selectedFile.name : "Nenhum arquivo (usará sticker de exemplo)"}
              </span>
            </div>
            <input
              type="file"
              accept="image/webp,image/*"
              onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
              className="block w-full text-xs text-zinc-400 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-white/10 file:bg-white/[0.04] file:text-xs file:font-semibold file:text-zinc-200 file:cursor-pointer hover:file:bg-white/[0.08]"
            />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="submit"
            disabled={loading || !hasValues}
            className="flex h-10 items-center justify-center rounded-xl border border-violet-400/20 bg-violet-400/[0.08] px-4 text-sm font-semibold text-violet-200 transition hover:border-violet-300/40 hover:bg-violet-400/15 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            {loading ? "Executando..." : "Executar pré-visualização"}
          </button>
                  </div>
      </form>

      {error && (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-red-400/20 bg-red-400/[0.06] px-4 py-3 text-xs leading-relaxed text-red-200"
        >
          {error}
        </div>
      )}

      {error && jobOffer && !offerRunner && errorStatus !== null && errorStatus >= 500 && (
        <div className="mt-3 rounded-xl border border-violet-400/20 bg-violet-400/[0.06] px-4 py-3">
          <p className="text-xs leading-relaxed text-zinc-300">
            Você pode enviar como trabalho: ele roda em segundo plano com mais tempo e
            uma nova tentativa de resolução. Criar consome mais 1 request; acompanhar e
            cancelar não consomem. Se a origem continuar recusando, o trabalho mostra o
            erro real aqui.
          </p>
          <button
            type="button"
            onClick={sendAsJob}
            className="mt-3 flex h-9 items-center justify-center rounded-lg border border-violet-400/25 bg-violet-400/[0.1] px-4 text-xs font-semibold text-violet-100 transition hover:bg-violet-400/20"
          >
            Enviar como trabalho
          </button>
        </div>
      )}

      {offerRunner && (
        <div className="mt-4">
          <JobRunner
            key={offerRunner.key}
            storeKey={offerRunner.key}
            payload={offerRunner.payload}
            renderResult={renderJobResult}
          />
        </div>
      )}

      <div className="mt-4" aria-live="polite">
        {loading ? (
          <div className="flex min-w-0 items-center gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] px-4 py-4">
            <span aria-hidden="true" className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-violet-400/25 border-t-violet-300 motion-reduce:animate-none" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-zinc-300">
                {preview === "image-generation"
                  ? jobInfo?.status === "queued"
                    ? "Na fila para gerar"
                    : jobInfo?.status === "running"
                      ? "Gerando imagem…"
                      : "Criando sua imagem"
                  : "Processando..."}
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">
                {preview === "image-generation"
                  ? jobInfo?.status === "queued"
                    ? `Na fila — posição ${jobInfo.queuePosition ?? "—"} · aguardando há ${jobElapsedSec}s`
                    : jobInfo?.status === "running"
                      ? `Gerando imagem… · em execução há ${jobElapsedSec}s`
                      : "Enviando o pedido de geração."
                  : "Isso pode levar alguns segundos."}
              </p>
            </div>
            {preview === "image-generation" && (
              <button
                type="button"
                onClick={() => void cancelImageJob()}
                className="shrink-0 rounded-lg border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.08]"
              >
                Cancelar
              </button>
            )}
          </div>
        ) : result !== null ? (
          <PreviewResult preview={preview} data={result} />
        ) : (
          !error && !offerRunner && (
            <div className="rounded-xl border border-dashed border-white/[0.12] bg-white/[0.02] px-5 py-7 text-center text-xs text-zinc-600">
              Preencha os campos e execute para ver o resultado.
            </div>
          )
        )}
      </div>
    </div>
  );
}

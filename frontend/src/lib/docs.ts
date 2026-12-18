export interface DocParam {
  name: string;
  type: string;
  required: boolean;
  description: string;
}

export type DocPlayground = "welcome" | "goodbye" | "ttp" | "attp" | "brat" | "abrat";

export type DocPreview =
  | "ai"
  | "youtube"
  | "shazam"
  | "tiktok-images"
  | "pinterest"
  | "media"
  | "effects"
  | "transcribe"
  | "audio-summarize"
  | "download"
  | "ocr"
  | "summarize"
  | "to-gif"
  | "image-generation"
  | "jobs";

/**
 * Um tipo dentro de um recurso unificado no menu (ex.: TikTok com
 * vídeo, áudio e imagens). Cada tipo mantém seu endereço, método,
 * parâmetros, exemplo e prévia próprios; só a página é uma só.
 */
export interface DocVariant {
  id: string;
  label: string;
  description: string;
  method: string;
  path: string;
  params: DocParam[];
  playground?: DocPlayground;
  preview?: DocPreview;
  example?: Record<string, string>;
}

export interface ApiDoc {
  slug: string[];
  section: string;
  title: string;
  description: string;
  method: string;
  path: string;
  cost?: string;
  params: DocParam[];
  playground?: DocPlayground;
  preview?: DocPreview;
  example?: Record<string, string>;
  comingSoon?: boolean;
  /** Tipos do recurso unificado; ausente em recurso de tipo único. */
  variants?: DocVariant[];
  /** Rótulo do seletor de tipo (ex.: "Tipo", "Estilo", "Versão"). */
  variantLabel?: string;
  /** Tipo aplicado quando a página resolve uma variante. */
  variantId?: string;
}

const APIKEY_PARAM: DocParam = {
  name: "x-apikey",
  type: "header",
  required: true,
  description:
    "Sua chave de API."
};

const TOKEN_PARAM: DocParam = APIKEY_PARAM;

function canvasCardDoc(
  slug: "welcome" | "goodbye",
  title: string,
  description: string
): ApiDoc {
  return {
    slug: ["canvas", slug],
    section: "Canvas",
    title,
    description,
    method: "GET/POST",
    path: `/api/canvas/${slug}`,
    cost: "1 request",
    playground: slug,
    params: [
      TOKEN_PARAM,
      {
        name: "username",
        type: "text",
        required: true,
        description: "Nome no cartão (1 a 100 caracteres)."
      },
      {
        name: "title",
        type: "text",
        required: false,
        description:
          "Título do cartão (máx. 200 caracteres)."
      },
      {
        name: "titulo",
        type: "text",
        required: false,
        description: "Mesmo que title."
      },
      {
        name: "subtitle",
        type: "text",
        required: false,
        description:
          "Subtítulo do cartão (máx. 200 caracteres)."
      },
      {
        name: "subtitulo",
        type: "text",
        required: false,
        description: "Mesmo que subtitle."
      },
      {
        name: "avatarUrl",
        type: "link",
        required: false,
        description:
          "URL pública do avatar. Sem ela, usa a inicial do nome; se o link não carregar, a resposta é erro simples."
      },
      {
        name: "bgUrl",
        type: "link",
        required: false,
        description:
          "URL pública do fundo. Se o link não carregar, a resposta é erro simples."
      }
    ]
  };
}

function stickerParams(defaults: {
  textColor: string;
  backgroundColor: string;
  position: string;
  animated: boolean;
  effectDefault?: string;
}): DocParam[] {
  const params: DocParam[] = [
    TOKEN_PARAM,
    {
      name: "text",
      type: "text",
      required: true,
      description: "Texto do sticker."
    },
    {
      name: "textColor",
      type: "text",
      required: false,
      description: `Cor do texto. Padrão: ${defaults.textColor}.`
    },
    {
      name: "backgroundColor",
      type: "text",
      required: false,
      description: `Cor de fundo. Padrão: ${defaults.backgroundColor}.`
    },
    {
      name: "position",
      type: "text",
      required: false,
      description: `Alinhamento: left, center ou right. Padrão: ${defaults.position}.`
    },
    {
      name: "fontSize",
      type: "number",
      required: false,
      description: "Tamanho da fonte entre 16 e 110. Padrão: 72."
    }
  ];
  // Efeito, duração e fps só existem no sticker animado: no parado
  // eles não aparecem aqui e, se enviados, a resposta é erro simples
  // apontando o recurso animado.
  if (defaults.animated) {
    params.push(
      {
        name: "effect",
        type: "text",
        required: false,
        description: `Efeito: pulse, wave, typing, rainbow, glow ou zoomin. Padrão: ${defaults.effectDefault ?? "pulse"}.`
      },
      {
        name: "duration",
        type: "number",
        required: false,
        description: "Duração da animação em segundos (1 a 8). Padrão: 3."
      },
      {
        name: "fps",
        type: "number",
        required: false,
        description: "Quadros por segundo (5 a 20). Padrão: 12."
      }
    );
  }
  return params;
}

const TTP_PARAMS = stickerParams({
  textColor: "#ffffff",
  backgroundColor: "#0f172a",
  position: "center",
  animated: false
});
const ATTP_PARAMS = stickerParams({
  textColor: "#ffffff",
  backgroundColor: "#0f172a",
  position: "center",
  animated: true
});
// Brat e Abrat usam os mesmos parâmetros de TTP/ATTP, mas com padrões
// próprios: texto preto sobre fundo branco, alinhado à esquerda.
const BRAT_PARAMS = stickerParams({
  textColor: "#000000",
  backgroundColor: "#ffffff",
  position: "left",
  animated: false
});
const ABRAT_PARAMS = stickerParams({
  textColor: "#000000",
  backgroundColor: "#ffffff",
  position: "left",
  animated: true,
  effectDefault: "zoomin"
});

function ttpDoc(
  section: "Canvas" | "Stickers",
  slug: string,
  title: string,
  description: string,
  path: string,
  playground?: DocPlayground
): ApiDoc {
  const params =
    slug === "brat"
      ? BRAT_PARAMS
      : slug === "abrat"
        ? ABRAT_PARAMS
        : slug === "attp"
          ? ATTP_PARAMS
          : TTP_PARAMS;
  return {
    slug: [section === "Canvas" ? "canvas" : "stickers", slug],
    section,
    title,
    description,
    method: "GET/POST",
    path,
    cost: "1 request",
    playground,
    params
  };
}

interface DownloadDocOptions {
  preview?: DocPreview;
  includeUrl?: boolean;
  example?: Record<string, string>;
  method?: string;
}

function downloadDoc(
  slug: string,
  route: string,
  title: string,
  description: string,
  extra: DocParam[] = [],
  { preview, includeUrl = true, example, method = "GET" }: DownloadDocOptions = {}
): ApiDoc {
  return {
    slug: ["downloads", slug],
    section: "Downloads",
    title,
    description,
    method,
    path: `/api/download/${route}`,
    cost: "1 request",
    preview,
    example,
    params: [
      TOKEN_PARAM,
      ...(includeUrl
        ? [
            {
              name: "url",
              type: "link" as const,
              required: true,
              description: "URL do conteúdo."
            }
          ]
        : []),
      ...extra
    ]
  };
}

function comingSoon(
  slug: string[],
  section: string,
  title: string,
  description: string
): ApiDoc {
  return {
    slug,
    section,
    title,
    description,
    method: "",
    path: "",
    params: [],
    comingSoon: true
  };
}

function variantFromDoc(id: string, label: string, doc: ApiDoc): DocVariant {
  return {
    id,
    label,
    description: doc.description,
    method: doc.method,
    path: doc.path,
    params: doc.params,
    playground: doc.playground,
    preview: doc.preview,
    example: doc.example
  };
}

interface UnifiedDocOptions {
  slug: string[];
  section: string;
  title: string;
  description: string;
  variantLabel: string;
  variants: DocVariant[];
}

/**
 * Recurso unificado: um item de menu com seletor de tipo. Os campos
 * do topo espelham o primeiro tipo, para quem lê o catálogo sem
 * resolver a variante continuar vendo um endereço válido.
 */
function unifiedDoc(options: UnifiedDocOptions): ApiDoc {
  const first = options.variants[0];
  return {
    slug: options.slug,
    section: options.section,
    title: options.title,
    description: options.description,
    method: first.method,
    path: first.path,
    cost: "1 request",
    params: first.params,
    playground: first.playground,
    preview: first.preview,
    example: first.example,
    variants: options.variants,
    variantLabel: options.variantLabel,
    variantId: first.id
  };
}

export const DOCS: ApiDoc[] = [
  unifiedDoc({
    slug: ["canvas", "cartoes"],
    section: "Canvas",
    title: "Cartões",
    description: "Cria cartões de boas-vindas e despedida para grupos.",
    variantLabel: "Cartão",
    variants: [
      variantFromDoc(
        "boas-vindas",
        "Boas-vindas",
        canvasCardDoc("welcome", "Bem-vindo", "Cria um cartão de boas-vindas para grupos.")
      ),
      variantFromDoc(
        "despedida",
        "Despedida",
        canvasCardDoc("goodbye", "Adeus", "Cria um cartão de despedida para grupos.")
      )
    ]
  }),
  {
    slug: ["canvas", "effects"],
    section: "Canvas",
    title: "Efeitos",
    description:
      "Aplica efeitos em uma imagem.",
    method: "GET/POST",
    path: "/api/canvas/effects",
    cost: "1 request",
    preview: "effects",
    example: {
      url: "https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=400",
      effect: "circle"
    },
    params: [
      TOKEN_PARAM,
      {
        name: "url",
        type: "link",
        required: false,
        description:
          "URL da imagem."
      },
      {
        name: "file",
        type: "file",
        required: false,
        description:
          "Imagem por upload."
      },
      {
        name: "effect",
        type: "text",
        required: false,
        description:
          "invert, blur, mirror, circle, gray, pixel ou upscale; aceita vários por vírgula. circle recorta um quadrado com o círculo no centro; pixel reduz a imagem em blocos."
      },
      {
        name: "format",
        type: "text",
        required: false,
        description: "Formato de saída: png ou webp. Padrão: png."
      },
      {
        name: "size",
        type: "number",
        required: false,
        description: "Lado final da imagem, entre 16 e 2048: a saída é exatamente size×size, com a imagem centralizada sem distorcer."
      },
      {
        name: "blurRadius",
        type: "number",
        required: false,
        description: "Raio do desfoque (0.1 a 50). Padrão: 8. Fora da faixa é erro."
      },
      {
        name: "pixelSize",
        type: "number",
        required: false,
        description: "Tamanho do bloco do pixel (2 a 128). Padrão: 16. A imagem final fica menor, na proporção do bloco."
      },
      {
        name: "upscaleFactor",
        type: "number",
        required: false,
        description: "Fator de ampliação (1.1 a 4). Padrão: 2. Fora da faixa é erro."
      },
      {
        name: "mirrorDirection",
        type: "text",
        required: false,
        description: "Direção do espelho: horizontal, vertical ou both. Padrão: horizontal."
      }
    ]
  },
  unifiedDoc({
    slug: ["audio", "transcricao"],
    section: "Audio AI",
    title: "Transcrever e resumir",
    description: "Transcreve um áudio ou vídeo, com resumo se quiser.",
    variantLabel: "Modo",
    variants: [
      {
        id: "transcrever",
        label: "Transcrever",
        description: "Transcreve um áudio ou vídeo.",
        method: "POST",
        path: "/api/transcribe",
        preview: "transcribe",
        example: { language: "auto" },
        params: [
          TOKEN_PARAM,
          {
            name: "language",
            type: "text",
            required: false,
            description: "Idioma do áudio: auto, pt ou en. Padrão: auto."
          },
          {
            name: "file",
            type: "file",
            required: true,
            description: "Áudio ou vídeo por upload (até 50 MB e 10 minutos)."
          }
        ]
      },
      {
        id: "resumir",
        label: "Resumir",
        description: "Transcreve um áudio ou vídeo e resume o conteúdo.",
        method: "POST",
        path: "/api/audio/summarize",
        preview: "audio-summarize",
        example: { language: "auto", style: "paragraph", length: "medium" },
        params: [
          TOKEN_PARAM,
          { name: "file", type: "file", required: true, description: "Áudio ou vídeo por upload (até 50 MB e 10 minutos)." },
          { name: "language", type: "text", required: false, description: "Idioma do áudio: auto, pt ou en. Padrão: auto." },
          { name: "style", type: "text", required: false, description: "Formato: paragraph ou bullets. Padrão: paragraph." },
          { name: "length", type: "text", required: false, description: "Tamanho: short, medium ou detailed. Padrão: medium." }
        ]
      }
    ]
  }),
  downloadDoc(
    "instagram",
    "instagram",
    "Instagram",
    "Baixa vídeos, imagens e álbuns públicos do Instagram.",
    [
      {
        name: "type",
        type: "text",
        required: true,
        description: "Tipo de mídia: video, image ou album."
      }
    ],
    {
      preview: "media",
      method: "GET/POST",
      example: {
        url: "https://www.instagram.com/reel/DWK3Ku9jDpZ/",
        type: "video"
      }
    }
  ),
  {
    slug: ["downloads", "pinterest"],
    section: "Downloads",
    title: "Pinterest",
    description:
      "Baixa imagem, GIF ou vídeo de um pin do Pinterest.",
    method: "GET/POST",
    path: "/api/download/pinterest",
    cost: "1 request",
    preview: "pinterest",
    example: { url: "https://br.pinterest.com/pin/769834130090232508/", type: "image" },
    params: [
      TOKEN_PARAM,
      {
        name: "url",
        type: "link",
        required: true,
        description: "URL do pin para download."
      },
      {
        name: "type",
        type: "text",
        required: false,
        description: "Tipo de mídia: image, gif ou video. Padrão: image."
      }
    ]
  },
  unifiedDoc({
    slug: ["downloads", "play"],
    section: "Downloads",
    title: "Play",
    description: "Pesquisa pelo nome e baixa o áudio ou o vídeo.",
    variantLabel: "Tipo",
    variants: [
      variantFromDoc(
        "audio",
        "Áudio",
        downloadDoc(
          "play-audio",
          "play_audio",
          "Play Audio",
          "Pesquisa uma música pelo nome e baixa o MP3.",
          [
            {
              name: "name",
              type: "text",
              required: true,
              description: "Nome da música (máx. 500 caracteres)."
            }
          ],
          {
            preview: "media",
            method: "GET/POST",
            includeUrl: false,
            example: { name: "Shape of You" }
          }
        )
      ),
      variantFromDoc(
        "video",
        "Vídeo",
        downloadDoc(
          "play-video",
          "play_video",
          "Play Video",
          "Pesquisa um vídeo pelo nome e baixa o MP4.",
          [
            {
              name: "name",
              type: "text",
              required: true,
              description: "Nome do vídeo (máx. 500 caracteres)."
            }
          ],
          {
            preview: "media",
            method: "GET/POST",
            includeUrl: false,
            example: { name: "Vídeo de gatos" }
          }
        )
      )
    ]
  }),
  unifiedDoc({
    slug: ["downloads", "ytdl"],
    section: "Downloads",
    title: "YTDL",
    description: "Baixa o áudio ou o vídeo de um link do YouTube.",
    variantLabel: "Tipo",
    variants: [
      {
        id: "audio",
        label: "Áudio",
        description: "Baixa o áudio de um vídeo do YouTube.",
        method: "GET/POST",
        path: "/api/download/ytdl_audio",
        preview: "media",
        example: { url: "https://www.youtube.com/watch?v=kJQP7kiw5Fk" },
        params: [
          TOKEN_PARAM,
          {
            name: "url",
            type: "link",
            required: true,
            description: "URL do vídeo do YouTube."
          }
        ]
      },
      {
        id: "video",
        label: "Vídeo",
        description: "Baixa um vídeo do YouTube em MP4.",
        method: "GET/POST",
        path: "/api/download/ytdl_video",
        preview: "media",
        example: { url: "https://www.youtube.com/watch?v=kJQP7kiw5Fk" },
        params: [
          TOKEN_PARAM,
          {
            name: "url",
            type: "link",
            required: true,
            description: "URL do vídeo do YouTube."
          }
        ]
      }
    ]
  }),
  unifiedDoc({
    slug: ["downloads", "tiktok"],
    section: "Downloads",
    title: "TikTok",
    description: "Baixa vídeo, áudio ou as imagens de um post do TikTok.",
    variantLabel: "Tipo",
    variants: [
      variantFromDoc(
        "video",
        "Vídeo",
        downloadDoc(
          "tiktok-video",
          "tiktok_video",
          "TikTok Video",
          "Baixa um vídeo do TikTok sem marca d'água.",
          [],
          {
            preview: "media",
            method: "GET/POST",
            example: { url: "https://vm.tiktok.com/ZSpk6mMKE/" }
          }
        )
      ),
      variantFromDoc(
        "audio",
        "Áudio",
        downloadDoc(
          "tiktok-audio",
          "tiktok_audio",
          "TikTok Audio",
          "Baixa o áudio de um vídeo do TikTok.",
          [],
          {
            preview: "media",
            method: "GET/POST",
            example: { url: "https://vm.tiktok.com/ZSpk6mMKE/" }
          }
        )
      ),
      variantFromDoc(
        "imagens",
        "Imagens",
        downloadDoc(
          "tiktok-images",
          "tiktok_images",
          "TikTok Imagens",
          "Baixa todas as imagens de um post do TikTok.",
          [],
          {
            preview: "tiktok-images",
            method: "GET/POST",
            example: { url: "https://www.tiktok.com/@pazeamores/photo/7641950797319703815" }
          }
        )
      )
    ]
  }),
  downloadDoc(
    "facebook",
    "facebook",
    "Facebook",
    "Baixa vídeo ou imagem pública do Facebook.",
    [
      {
        name: "type",
        type: "text",
        required: false,
        description: "Tipo de mídia: video (padrão) ou image."
      }
    ],
    {
      preview: "media",
      method: "GET/POST",
      example: { url: "https://www.facebook.com/cnn/videos/10155529876156509/" }
    }
  ),
  downloadDoc(
    "soundcloud",
    "soundcloud",
    "SoundCloud",
    "Baixa o áudio de uma faixa do SoundCloud.",
    [],
    {
      preview: "media",
      method: "GET/POST",
      example: { url: "https://soundcloud.com/forss/flickermood" }
    }
  ),
  downloadDoc(
    "spotify",
    "spotify",
    "Spotify",
    "Baixa o áudio de uma música do Spotify, pelo link ou pelo nome.",
    [
      {
        name: "name",
        type: "text",
        required: false,
        description: "Nome da música, se não tiver o link (máx. 500 caracteres)."
      }
    ],
    {
      preview: "media",
      method: "GET/POST",
      example: { url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC" }
    }
  ),
  downloadDoc(
    "threads",
    "threads",
    "Threads",
    "Baixa vídeo ou imagens públicas do Threads.",
    [
      {
        name: "type",
        type: "text",
        required: false,
        description: "Tipo de mídia: auto (padrão), video ou image."
      }
    ],
    {
      preview: "download",
      method: "GET/POST",
      example: { url: "https://www.threads.com/@nasa/post/DdmUzAeFFDu", type: "auto" }
    }
  ),
  downloadDoc(
    "google-drive",
    "google-drive",
    "Google Drive",
    "Baixa um arquivo público do Google Drive.",
    [],
    {
      preview: "download",
      method: "GET/POST",
      example: { url: "https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit" }
    }
  ),
  downloadDoc(
    "capcut",
    "capcut",
    "CapCut",
    "Baixa o vídeo de um template do CapCut.",
    [],
    {
      preview: "media",
      method: "GET/POST",
      example: { url: "https://www.capcut.com/template-detail/7558294474535750973" }
    }
  ),
  downloadDoc(
    "twitter",
    "twitter",
    "Twitter / X",
    "Baixa imagens e vídeos públicos do Twitter/X.",
    [
      {
        name: "type",
        type: "text",
        required: false,
        description: "Tipo de mídia: auto (padrão), video ou image."
      }
    ],
    {
      preview: "download",
      method: "GET/POST",
      example: { url: "https://x.com/TheEllenShow/status/440322224407314432", type: "auto" }
    }
  ),
  unifiedDoc({
    slug: ["stickers", "gerar"],
    section: "Stickers",
    title: "Stickers",
    description: "Gera um sticker de texto, parado ou animado.",
    variantLabel: "Estilo",
    variants: [
      variantFromDoc(
        "ttp",
        "TTP",
        ttpDoc("Stickers", "ttp", "TTP", "Gera um sticker de texto em PNG.", "/api/sticker/ttp", "ttp")
      ),
      variantFromDoc(
        "attp",
        "ATTP",
        ttpDoc("Stickers", "attp", "ATTP", "Gera um sticker animado de texto em GIF.", "/api/sticker/attp", "attp")
      ),
      variantFromDoc(
        "brat",
        "Brat",
        ttpDoc("Stickers", "brat", "Brat", "Gera um sticker de texto no estilo brat.", "/api/sticker/brat", "brat")
      ),
      variantFromDoc(
        "abrat",
        "Abrat",
        ttpDoc("Stickers", "abrat", "Abrat", "Gera um sticker animado no estilo brat.", "/api/sticker/abrat", "abrat")
      )
    ]
  }),
  {
    slug: ["utilitarios", "to-gif"],
    section: "Utilitários",
    title: "Converter para GIF",
    description: "Converte uma imagem em GIF animado.",
    method: "POST",
    path: "/api/utility/to-gif",
    cost: "1 request",
    preview: "to-gif",
    params: [
      TOKEN_PARAM,
      {
        name: "file",
        type: "file",
        required: true,
        description: "Imagem por upload."
      }
    ]
  },
  {
    slug: ["image-ai", "stable-diffusion"],
    section: "Image AI",
    title: "Geração de imagem",
    description:
      "Gera uma imagem a partir de uma descrição.",
    method: "POST",
    path: "/api/ai/image",
    cost: "1 request",
    preview: "image-generation",
    example: {
      prompt: "An orange cat wearing a blue hat, sitting on a red chair next to a window, detailed digital illustration",
      width: "1024",
      height: "1024",
      model: "flux"
    },
    params: [
      TOKEN_PARAM,
      { name: "prompt", type: "text", required: true, description: "Descrição da imagem (máx. 2000 caracteres). Em inglês funciona melhor." },
      { name: "width", type: "number", required: false, description: "Largura em pixels (64 a 2048)." },
      { name: "height", type: "number", required: false, description: "Altura em pixels (64 a 2048)." },
      { name: "seed", type: "number", required: false, description: "Semente para reproduzir a mesma imagem." },
      { name: "model", type: "text", required: false, description: "Modelo: flux (mais qualidade) ou turbo (mais rápido)." },
      { name: "params", type: "object", required: false, description: "Ajustes agrupados: {width, height, seed, model}." }
    ]
  },
  {
    slug: ["ferramentas", "jobs"],
    section: "Ferramentas",
    title: "Trabalhos (Jobs)",
    description:
      "Cria um trabalho de imagem, download, transcrição ou resumo de áudio e acompanha o andamento. Criar: POST /api/jobs. Listar os seus: GET /api/jobs (aceita ?limit= de 1 a 50, padrão 20). Consultar um: GET /api/jobs/:id. Cancelar: DELETE /api/jobs/:id. Só criar consome requisição.",
    method: "POST",
    path: "/api/jobs",
    cost: "1 request ao criar",
    preview: "jobs",
    example: {
      type: "image",
      prompt: "An orange cat wearing a blue hat, sitting on a red chair next to a window, detailed digital illustration"
    },
    params: [
      TOKEN_PARAM,
      { name: "type", type: "text", required: true, description: "Tipo do trabalho: image (alias image-generation), download, transcription (alias transcribe) ou audio-summary (aliases audio-summarize e summarize-audio)." },
      { name: "file", type: "file", required: false, description: "Áudio ou vídeo (máx. 50 MB), para transcription e audio-summary." },
      { name: "language", type: "text", required: false, description: "Idioma do áudio: auto, pt ou en. Padrão: auto." },
      { name: "style", type: "text", required: false, description: "Resumo de áudio: paragraph ou bullets. Padrão: paragraph." },
      { name: "length", type: "text", required: false, description: "Resumo de áudio: short, medium ou detailed. Padrão: medium." },
      { name: "prompt", type: "text", required: false, description: "Descrição da imagem (type image)." },
      { name: "width", type: "number", required: false, description: "Largura em pixels (64 a 2048)." },
      { name: "height", type: "number", required: false, description: "Altura em pixels (64 a 2048)." },
      { name: "seed", type: "number", required: false, description: "Semente para reproduzir a mesma imagem." },
      { name: "model", type: "text", required: false, description: "Modelo: flux ou turbo." },
      { name: "params", type: "object", required: false, description: "Imagem: ajustes agrupados {width, height, seed, model}." },
      { name: "platform", type: "text", required: false, description: "Plataforma: spotify, soundcloud, play_audio, play_video, ytdl_audio, ytdl_video, instagram, pinterest, facebook, tiktok_video, tiktok_audio, tiktok_images, threads, twitter, capcut ou google-drive." },
      { name: "url", type: "text", required: false, description: "Link da mídia." },
      { name: "mediaType", type: "text", required: false, description: "Tipo da mídia quando a plataforma tem mais de um. Padrão por plataforma: instagram video (image, video, album), pinterest image (image, gif, video), facebook video (video, image), threads e twitter auto (auto, video, image)." },
      { name: "name", type: "text", required: false, description: "Nome da música ou vídeo (play e spotify, máx. 500 caracteres)." },
      { name: "limit", type: "number", required: false, description: "Só na listagem GET /api/jobs?limit=: quantos trabalhos listar (1 a 50). Padrão: 20. Não vai no POST de criação." }
    ]
  },
  {
    slug: ["conta", "saldo"],
    section: "Conta",
    title: "Saldo e plano",
    description:
      "Mostra seu plano, uso e saldo.",
    method: "GET",
    path: "/api/user/balance",
    cost: "0 requests",
    params: [TOKEN_PARAM]
  },
  {
    slug: ["conta", "rotacionar-chave"],
    section: "Conta",
    title: "Rotacionar chave de API",
    description:
      "Gera uma chave nova e revoga a anterior. Exige estar logado no painel (sessão da conta); só a chave de API não rotaciona.",
    method: "POST",
    path: "/api/user/key/rotate",
    cost: "0 requests",
    example: { confirm: "true" },
    params: [
      {
        name: "confirm",
        type: "boolean",
        required: true,
        description: "Envie { \"confirm\": true } para confirmar."
      }
    ]
  },
  {
    slug: ["image-ai", "ocr"],
    section: "Image AI",
    title: "OCR de imagem",
    description:
      "Extrai o texto de uma imagem.",
    method: "POST",
    path: "/api/ai/ocr",
    cost: "1 request",
    preview: "ocr",
    params: [
      TOKEN_PARAM,
      { name: "file", type: "file", required: true, description: "Imagem por upload (máx. 15 MB)." },
      { name: "language", type: "text", required: false, description: "Idioma do texto: auto, pt ou en. Padrão: auto." }
    ]
  },
  {
    slug: ["text-ai", "texto"],
    section: "Text AI",
    title: "IA de texto",
    description:
      "Responde perguntas e instruções em texto.",
    method: "GET/POST",
    path: "/api/ai/texto",
    cost: "1 request",
    preview: "ai",
    params: [
      TOKEN_PARAM,
      {
        name: "query",
        type: "text",
        required: true,
        description: "Pergunta ou instrução (máx. 8.000 caracteres)."
      },
      {
        name: "model",
        type: "text",
        required: false,
        description: "Perfil da resposta: rapido (padrão) ou equilibrado."
      }
    ]
  },
  {
    slug: ["text-ai", "summarize"],
    section: "Text AI",
    title: "Resumir texto",
    description:
      "Resume um texto em parágrafos ou tópicos.",
    method: "POST",
    path: "/api/ai/summarize",
    cost: "1 request",
    preview: "summarize",
    example: {
      text: "A Orbit API reúne recursos de downloads, inteligência artificial, canvas, stickers e utilitários em uma única integração.",
      language: "pt",
      style: "bullets",
      length: "short"
    },
    params: [
      TOKEN_PARAM,
      { name: "text", type: "text", required: true, description: "Texto para resumir (máx. 10.000 caracteres)." },
      { name: "language", type: "text", required: false, description: "Idioma do resumo: auto, pt ou en. Padrão: auto. Se o resumo for gerado no servidor, ele mantém o idioma do texto e o campo language da resposta diz o idioma real." },
      { name: "style", type: "text", required: false, description: "Formato: paragraph ou bullets. Padrão: paragraph." },
      { name: "length", type: "text", required: false, description: "Tamanho: short, medium ou detailed. Padrão: medium." }
    ]
  },
  unifiedDoc({
    slug: ["pesquisa", "youtube"],
    section: "Pesquisa",
    title: "YouTube Search",
    description: "Pesquisa vídeos no YouTube.",
    variantLabel: "Versão",
    variants: [
      {
        id: "v1",
        label: "v1",
        description: "Pesquisa vídeos no YouTube, com os campos em português.",
        method: "GET/POST",
        path: "/api/search/youtube",
        preview: "youtube",
        example: { query: "gatos fofos" },
        params: [
          TOKEN_PARAM,
          {
            name: "query",
            type: "text",
            required: true,
            description: "Termo de pesquisa."
          },
          {
            name: "limit",
            type: "number",
            required: false,
            description: "Quantos vídeos retornar (1 a 50). Padrão: 20."
          }
        ]
      },
      {
        id: "v2",
        label: "v2",
        description: "Pesquisa vídeos no YouTube, com os campos em inglês.",
        method: "GET/POST",
        path: "/api/search/youtube/v2",
        preview: "youtube",
        example: { query: "gatos fofos" },
        params: [
          TOKEN_PARAM,
          {
            name: "query",
            type: "text",
            required: true,
            description: "Termo de pesquisa."
          },
          {
            name: "limit",
            type: "number",
            required: false,
            description: "Quantos vídeos retornar (1 a 50). Padrão: 20."
          }
        ]
      }
    ]
  }),
  {
    slug: ["ferramentas", "shazam"],
    section: "Ferramentas",
    title: "Shazam",
    description:
      "Identifica uma música pelo link ou arquivo de áudio.",
    method: "GET/POST",
    path: "/api/ai/shazam",
    cost: "1 request",
    preview: "shazam",
    params: [
      TOKEN_PARAM,
      {
        name: "audioUrl",
        type: "link",
        required: false,
        description: "URL pública do áudio."
      },
      {
        name: "file",
        type: "file",
        required: false,
        description: "Áudio por upload (até 50 MB)."
      }
    ]
  },
  comingSoon(
    ["bot-de-exemplo"],
    "Outros",
    "Bot de exemplo",
    "Exemplos de integração da Orbit API em bots."
  ),
  comingSoon(
    ["sugestao"],
    "Outros",
    "Sugestões e Erros",
    "Envie sugestões ou reporte erros da plataforma."
  ),
  comingSoon(
    ["suporte"],
    "Outros",
    "Grupo de suporte",
    "Entre no grupo de suporte para tirar dúvidas."
  )
];

/**
 * Endereços antigos de recursos que viraram um item só no menu.
 * O link antigo continua abrindo a página, já no tipo certo.
 */
const DOC_ALIASES: Record<string, { slug: string[]; variantId: string }> = {
  "canvas/welcome": { slug: ["canvas", "cartoes"], variantId: "boas-vindas" },
  "canvas/goodbye": { slug: ["canvas", "cartoes"], variantId: "despedida" },
  "audio/transcribe": { slug: ["audio", "transcricao"], variantId: "transcrever" },
  "audio/summarize": { slug: ["audio", "transcricao"], variantId: "resumir" },
  "downloads/play-audio": { slug: ["downloads", "play"], variantId: "audio" },
  "downloads/play-video": { slug: ["downloads", "play"], variantId: "video" },
  "downloads/ytdl-audio": { slug: ["downloads", "ytdl"], variantId: "audio" },
  "downloads/ytdl-video": { slug: ["downloads", "ytdl"], variantId: "video" },
  "downloads/tiktok-video": { slug: ["downloads", "tiktok"], variantId: "video" },
  "downloads/tiktok-audio": { slug: ["downloads", "tiktok"], variantId: "audio" },
  "downloads/tiktok-images": { slug: ["downloads", "tiktok"], variantId: "imagens" },
  "stickers/ttp": { slug: ["stickers", "gerar"], variantId: "ttp" },
  "stickers/attp": { slug: ["stickers", "gerar"], variantId: "attp" },
  "stickers/brat": { slug: ["stickers", "gerar"], variantId: "brat" },
  "stickers/abrat": { slug: ["stickers", "gerar"], variantId: "abrat" },
  "pesquisa/youtube_search": { slug: ["pesquisa", "youtube"], variantId: "v1" },
  "pesquisa/youtube-v2": { slug: ["pesquisa", "youtube"], variantId: "v2" }
};

export interface ResolvedDoc {
  doc: ApiDoc;
  variantId?: string;
}

/** Resolve o endereço da página, incluindo os endereços antigos. */
export function resolveDoc(slug: string[]): ResolvedDoc | undefined {
  const key = slug.join("/");
  const alias = DOC_ALIASES[key];
  const target = alias ? alias.slug.join("/") : key;
  const doc = DOCS.find((entry) => entry.slug.join("/") === target);

  if (!doc) return undefined;
  return { doc, variantId: alias?.variantId };
}

export function findDoc(slug: string[]): ApiDoc | undefined {
  return resolveDoc(slug)?.doc;
}

/** Tipo válido do recurso, ou o primeiro quando o pedido não existe. */
export function docVariant(doc: ApiDoc, variantId?: string): DocVariant | undefined {
  if (!doc.variants?.length) return undefined;
  return doc.variants.find((variant) => variant.id === variantId) ?? doc.variants[0];
}

/**
 * Página com o tipo aplicado: endereço, método, parâmetros, exemplo
 * e prévia passam a ser os do tipo escolhido. O título e o endereço
 * da página continuam os do recurso unificado.
 */
export function effectiveDoc(doc: ApiDoc, variantId?: string): ApiDoc {
  const variant = docVariant(doc, variantId);
  if (!variant) return doc;
  return {
    ...doc,
    description: variant.description,
    method: variant.method,
    path: variant.path,
    params: variant.params,
    playground: variant.playground,
    preview: variant.preview,
    example: variant.example,
    variantId: variant.id
  };
}

export function slugHref(slug: string[]): string {
  return `/app/doc/${slug.join("/")}`;
}

export function docHref(doc: ApiDoc): string {
  return slugHref(doc.slug);
}

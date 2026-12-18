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
  | "image-generation";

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
}

const APIKEY_PARAM: DocParam = {
  name: "x-apikey",
  type: "header",
  required: true,
  description:
    "Sua chave de API, no header x-apikey."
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
    method: "GET",
    path: `/api/canvas/${slug}`,
    cost: "1 request",
    playground: slug,
    params: [
      TOKEN_PARAM,
      {
        name: "username",
        type: "text",
        required: true,
        description: "Nome de usuário usado no cartão (1 a 100 caracteres)."
      },
      {
        name: "title",
        type: "text",
        required: false,
        description:
          "Título do cartão, em maiúsculas (máx. 200 caracteres)."
      },
      {
        name: "titulo",
        type: "text",
        required: false,
        description: "Alias em português de title."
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
        description: "Alias em português de subtitle."
      },
      {
        name: "avatarUrl",
        type: "link",
        required: false,
        description:
          "URL pública do avatar; sem ela, usa a inicial do nome."
      },
      {
        name: "bgUrl",
        type: "link",
        required: false,
        description:
          "URL pública da imagem de fundo."
      }
    ]
  };
}

const TTP_PARAMS: DocParam[] = [
  TOKEN_PARAM,
  {
    name: "text",
    type: "text",
    required: true,
    description: "Texto que será renderizado."
  },
  {
    name: "textColor",
    type: "text",
    required: false,
    description: "Cor do texto. Padrão: #ffffff."
  },
  {
    name: "backgroundColor",
    type: "text",
    required: false,
    description: "Cor de fundo. Padrão: #0f172a."
  },
  {
    name: "position",
    type: "text",
    required: false,
    description: "Alinhamento: left, center ou right. Padrão: center."
  },
  {
    name: "fontSize",
    type: "number",
    required: false,
    description: "Tamanho da fonte entre 16 e 120. Padrão: 72."
  },
  {
    name: "effect",
    type: "text",
    required: false,
    description: "Efeito: pulse, wave, typing, rainbow, glow ou zoomin. Padrão: pulse."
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
];

// Brat e Abrat usam os mesmos parâmetros de TTP/ATTP, mas com padrões
// próprios: texto preto sobre fundo branco, alinhado à esquerda.
const BRAT_PARAMS: DocParam[] = [
  TOKEN_PARAM,
  {
    name: "text",
    type: "text",
    required: true,
    description: "Texto que será renderizado."
  },
  {
    name: "textColor",
    type: "text",
    required: false,
    description: "Cor do texto. Padrão: #000000."
  },
  {
    name: "backgroundColor",
    type: "text",
    required: false,
    description: "Cor de fundo. Padrão: #ffffff."
  },
  {
    name: "position",
    type: "text",
    required: false,
    description: "Alinhamento: left, center ou right. Padrão: left."
  },
  {
    name: "fontSize",
    type: "number",
    required: false,
    description: "Tamanho da fonte entre 16 e 120. Padrão: 72."
  },
  {
    name: "effect",
    type: "text",
    required: false,
    description: "Efeito: pulse, wave, typing, rainbow, glow ou zoomin. Padrão: pulse."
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
];

const ABRAT_PARAMS: DocParam[] = BRAT_PARAMS.map((param) =>
  param.name === "effect"
    ? {
        ...param,
        description: "Efeito: pulse, wave, typing, rainbow, glow ou zoomin. Padrão: zoomin."
      }
    : param
);

function ttpDoc(
  section: "Canvas" | "Stickers",
  slug: string,
  title: string,
  description: string,
  path: string,
  playground?: DocPlayground
): ApiDoc {
  const params =
    slug === "brat" ? BRAT_PARAMS : slug === "abrat" ? ABRAT_PARAMS : TTP_PARAMS;
  return {
    slug: [section === "Canvas" ? "canvas" : "stickers", slug],
    section,
    title,
    description,
    method: "GET",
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

export const DOCS: ApiDoc[] = [
  canvasCardDoc(
    "welcome",
    "Bem-vindo",
    "Cria um cartão de boas-vindas para recepção em grupos."
  ),
  canvasCardDoc(
    "goodbye",
    "Adeus",
    "Cria um cartão de despedida para membros que saem do grupo."
  ),
  {
    slug: ["canvas", "effects"],
    section: "Canvas",
    title: "Efeitos",
    description:
      "Aplica efeitos em uma imagem por URL ou upload.",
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
          "URL da imagem (ou envie por upload)."
      },
      {
        name: "file",
        type: "file",
        required: false,
        description:
          "Imagem por upload (ou informe a URL)."
      },
      {
        name: "effect",
        type: "text",
        required: false,
        description:
          "invert, blur, mirror, circle, gray, pixel ou upscale; aceita vários por vírgula."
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
        description: "Tamanho máximo da imagem entre 16 e 2048."
      },
      {
        name: "blurRadius",
        type: "number",
        required: false,
        description: "Raio do desfoque (0.1 a 50). Padrão: 8."
      },
      {
        name: "pixelSize",
        type: "number",
        required: false,
        description: "Tamanho do bloco do pixel (2 a 128). Padrão: 16."
      },
      {
        name: "upscaleFactor",
        type: "number",
        required: false,
        description: "Fator de ampliação (1.1 a 4). Padrão: 2."
      },
      {
        name: "mirrorDirection",
        type: "text",
        required: false,
        description: "Direção do espelho: horizontal, vertical ou both. Padrão: horizontal."
      }
    ]
  },
  {
    slug: ["audio", "transcribe"],
    section: "Audio AI",
    title: "Transcrever",
    description:
      "Transcreve um áudio ou vídeo.",
    method: "POST",
    path: "/api/transcribe",
    cost: "1 request",
    preview: "transcribe",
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
        description:
          "Áudio ou vídeo enviado por upload (até 50 MB e 10 minutos)."
      }
    ]
  },
  {
    slug: ["audio", "summarize"],
    section: "Audio AI",
    title: "Resumir áudio",
    description:
      "Transcreve um áudio ou vídeo e resume o conteúdo.",
    method: "POST",
    path: "/api/audio/summarize",
    cost: "1 request",
    preview: "audio-summarize",
    params: [
      TOKEN_PARAM,
      { name: "file", type: "file", required: true, description: "Áudio ou vídeo enviado por upload (até 50 MB e 10 minutos)." },
      { name: "language", type: "text", required: false, description: "Idioma do áudio: auto, pt ou en. Padrão: auto." },
      { name: "style", type: "text", required: false, description: "Formato: paragraph ou bullets. Padrão: paragraph." },
      { name: "length", type: "text", required: false, description: "Tamanho: short, medium ou detailed. Padrão: medium." }
    ]
  },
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
      "Baixa imagem, GIF ou vídeo de um pin público do Pinterest.",
    method: "GET",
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
  downloadDoc(
    "play-audio",
    "play_audio",
    "Play Audio",
    "Pesquisa uma música pelo nome e baixa só o áudio em MP3.",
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
      includeUrl: false,
      example: { name: "Shape of You" }
    }
  ),
  downloadDoc(
    "play-video",
    "play_video",
    "Play Video",
    "Pesquisa um vídeo pelo nome e baixa em MP4 720p.",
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
      includeUrl: false,
      example: { name: "Vídeo de gatos" }
    }
  ),
  {
    slug: ["downloads", "ytdl-audio"],
    section: "Downloads",
    title: "YTDL Áudio",
    description:
      "Baixa só o áudio de um vídeo do YouTube.",
    method: "GET",
    path: "/api/download/ytdl_audio",
    cost: "1 request",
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
    slug: ["downloads", "ytdl-video"],
    section: "Downloads",
    title: "YTDL Vídeo",
    description:
      "Baixa um vídeo do YouTube em MP4 720p.",
    method: "GET",
    path: "/api/download/ytdl_video",
    cost: "1 request",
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
  downloadDoc(
    "tiktok-audio",
    "tiktok_audio",
    "TikTok Audio",
    "Extrai o áudio de um vídeo público do TikTok.",
    [],
    {
      preview: "media",
      example: { url: "https://vm.tiktok.com/ZSpk6mMKE/" }
    }
  ),
  downloadDoc(
    "tiktok-video",
    "tiktok_video",
    "TikTok Video",
    "Baixa um vídeo público do TikTok em HD, sem marca d'água.",
    [],
    {
      preview: "media",
      example: { url: "https://vm.tiktok.com/ZSpk6mMKE/" }
    }
  ),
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
  ),
  downloadDoc(
    "facebook",
    "facebook",
    "Facebook",
    "Baixa vídeo ou imagem de uma publicação pública do Facebook.",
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
    "Baixa o áudio de uma faixa pública do SoundCloud.",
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
    "Baixa o áudio de uma faixa do Spotify pelo link ou nome.",
    [
      {
        name: "name",
        type: "text",
        required: false,
        description: "Nome da música (alternativa à URL)."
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
    "Baixa o vídeo ou as imagens de uma publicação pública do Threads.",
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
    "Baixa o vídeo de um template público do CapCut.",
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
    "Baixa imagens e vídeos de uma publicação pública do Twitter/X.",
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
  ttpDoc(
    "Stickers",
    "ttp",
    "TTP",
    "Gera um sticker de texto em PNG.",
    "/api/sticker/ttp",
    "ttp"
  ),
  ttpDoc(
    "Stickers",
    "attp",
    "ATTP",
    "Gera um sticker animado de texto em GIF.",
    "/api/sticker/attp",
    "attp"
  ),
  ttpDoc(
    "Stickers",
    "brat",
    "Brat",
    "Gera um sticker de texto com fundo personalizável.",
    "/api/sticker/brat",
    "brat"
  ),
  ttpDoc(
    "Stickers",
    "abrat",
    "Abrat",
    "Gera um sticker animado no estilo brat.",
    "/api/sticker/abrat",
    "abrat"
  ),
  {
    slug: ["utilitarios", "to-gif"],
    section: "Utilitários",
    title: "Converter para GIF",
    description: "Converte uma imagem em GIF animado (até 20 MB).",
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
        description: "Imagem enviada por upload."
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
      { name: "prompt", type: "text", required: true, description: "Descrição da imagem que deseja gerar (máx. 2000 caracteres). Em inglês, o resultado costuma seguir a descrição com mais fidelidade." },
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
      "Cria um trabalho de imagem, download, transcrição ou resumo de áudio e acompanha o andamento. A posição aparece só enquanto está na fila; cancelar já responde cancelado. Download tem prazo máximo de 3 minutos: passou disso, falha com erro de tempo limite. Para áudio longo, envie multipart com type transcription ou audio-summary e o arquivo no campo file: a resposta é imediata e o resultado aparece na consulta.",
    method: "POST",
    path: "/api/jobs",
    cost: "1 request",
    example: {
      type: "image",
      prompt: "An orange cat wearing a blue hat, sitting on a red chair next to a window, detailed digital illustration"
    },
    params: [
      TOKEN_PARAM,
      { name: "type", type: "text", required: true, description: "Tipo do trabalho: image, download, transcription ou audio-summary (os dois últimos com arquivo em multipart)." },
      { name: "file", type: "file", required: false, description: "Arquivo de áudio/vídeo (máx. 50 MB), para transcription e audio-summary." },
      { name: "language", type: "text", required: false, description: "Idioma do áudio: auto, pt ou en. Padrão: auto." },
      { name: "prompt", type: "text", required: false, description: "Descrição da imagem (type image)." },
      { name: "width", type: "number", required: false, description: "Largura em pixels (64 a 2048), para type image." },
      { name: "height", type: "number", required: false, description: "Altura em pixels (64 a 2048), para type image." },
      { name: "seed", type: "number", required: false, description: "Semente para reproduzir a mesma imagem, para type image." },
      { name: "model", type: "text", required: false, description: "Modelo: flux ou turbo, para type image." },
      { name: "platform", type: "text", required: false, description: "Plataforma do download: spotify, soundcloud, play_audio, play_video, ytdl_audio, ytdl_video, instagram, pinterest, facebook, tiktok_video, tiktok_audio, tiktok_images, threads, twitter, capcut ou google-drive." },
      { name: "url", type: "text", required: false, description: "Link da mídia, para as plataformas de link." },
      { name: "mediaType", type: "text", required: false, description: "Tipo da mídia quando a plataforma tem mais de um: image, video, gif, album ou auto." },
      { name: "name", type: "text", required: false, description: "Nome da música ou vídeo (play_audio, play_video e spotify)." },
      { name: "limit", type: "number", required: false, description: "Quantidade na lista de trabalhos (1 a 50). Padrão: 20." }
    ]
  },
  {
    slug: ["conta", "saldo"],
    section: "Conta",
    title: "Saldo e plano",
    description:
      "Mostra seu plano, uso e saldo. Plano ilimitado vem com limit e remainingRequests nulos e unlimited verdadeiro.",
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
      "Gera uma chave nova e revoga a anterior. Exige login no painel; a chave de API não autentica esta rota.",
    method: "POST",
    path: "/api/user/key/rotate",
    cost: "0 requests",
    example: { confirm: "true" },
    params: [
      {
        name: "confirm",
        type: "boolean",
        required: true,
        description: "Confirmação obrigatória: { \"confirm\": true }."
      }
    ]
  },
  {
    slug: ["image-ai", "ocr"],
    section: "Image AI",
    title: "OCR de imagem",
    description:
      "Extrai o texto de uma imagem (até 15 MB).",
    method: "POST",
    path: "/api/ai/ocr",
    cost: "1 request",
    preview: "ocr",
    params: [
      TOKEN_PARAM,
      { name: "file", type: "file", required: true, description: "Imagem enviada por upload (máx. 15 MB). No playground, sem arquivo usa a imagem de exemplo." },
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
        description: "Pergunta ou instrução para a IA (máx. 8.000 caracteres)."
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
      "Resume um texto longo em poucos parágrafos ou tópicos.",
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
      { name: "language", type: "text", required: false, description: "Idioma: auto, pt ou en. Padrão: auto." },
      { name: "style", type: "text", required: false, description: "Formato: paragraph ou bullets. Padrão: paragraph." },
      { name: "length", type: "text", required: false, description: "Tamanho: short, medium ou detailed. Padrão: medium." }
    ]
  },
  {
    slug: ["pesquisa", "youtube_search"],
    section: "Pesquisa",
    title: "YouTube Search",
    description:
      "Pesquisa vídeos no YouTube. Resposta com success, total e data em português: id, url, titulo, duracao, segundos, views, canal e thumbnail.",
    method: "GET/POST",
    path: "/api/search/youtube",
    cost: "1 request",
    preview: "youtube",
    params: [
      TOKEN_PARAM,
      {
        name: "query",
        type: "text",
        required: true,
        description: "Termo de pesquisa."
      }
    ]
  },
  {
    slug: ["pesquisa", "youtube-v2"],
    section: "Pesquisa",
    title: "YouTube Search v2",
    description:
      "Pesquisa vídeos no YouTube, com success, total e data em inglês: id, url, title, duration, seconds, views, channel e thumbnail.",
    method: "GET/POST",
    path: "/api/search/youtube/v2",
    cost: "1 request",
    preview: "youtube",
    example: { query: "gatos fofos" },
    params: [
      TOKEN_PARAM,
      {
        name: "query",
        type: "text",
        required: true,
        description: "Termo de pesquisa."
      }
    ]
  },
  {
    slug: ["ferramentas", "shazam"],
    section: "Ferramentas",
    title: "Shazam",
    description:
      "Identifica uma música a partir de um link ou arquivo de áudio.",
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
        description: "Arquivo de áudio por upload (até 50 MB)."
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

export function findDoc(slug: string[]): ApiDoc | undefined {
  const key = slug.join("/");

  if (key === "pesquisa/youtube") {
    return DOCS.find((doc) => doc.slug.join("/") === "pesquisa/youtube_search");
  }

  return DOCS.find((doc) => doc.slug.join("/") === key);
}

export function slugHref(slug: string[]): string {
  return `/app/doc/${slug.join("/")}`;
}

export function docHref(doc: ApiDoc): string {
  return slugHref(doc.slug);
}

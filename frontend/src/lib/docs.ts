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
    "Sua chave de API, enviada no header x-apikey. Nunca coloque a chave na URL."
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
          "URL pública do avatar. Sem ela, usa a inicial do nome."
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
              description: "URL do conteúdo que será processado."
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
      "Aplica efeitos em uma imagem enviada por URL ou upload.",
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
          "URL da imagem. Dispense se enviar por upload."
      },
      {
        name: "file",
        type: "file",
        required: false,
        description:
          "Imagem enviada por upload. Dispensa a URL."
      },
      {
        name: "effect",
        type: "text",
        required: false,
        description:
          "Efeito: invert, blur, mirror, circle, gray, pixel ou upscale. Aceita vários, separados por vírgula."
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
      "Transcreve um áudio ou vídeo e retorna o texto.",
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
    "Baixa vídeos com som, imagens e álbuns públicos do Instagram. Se o tipo não combina, a resposta diz o tipo certo.",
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
      "Baixa a imagem, o GIF animado ou o vídeo de um pin público do Pinterest. Se o tipo não combina, a resposta diz o tipo certo.",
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
        description: "Nome da música para pesquisar e baixar só o áudio em MP3 (máx. 500 caracteres)."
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
    "Pesquisa um vídeo pelo nome e baixa o MP4 com som.",
    [
      {
        name: "name",
        type: "text",
        required: true,
        description: "Nome do vídeo para pesquisar e baixar como MP4 com som (máx. 500 caracteres)."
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
      "Baixa um vídeo do YouTube em MP4.",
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
    "Baixa um vídeo público do TikTok.",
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
      example: { url: "https://vm.tiktok.com/ZSpk6mMKE/" }
    }
  ),
  downloadDoc(
    "facebook",
    "facebook",
    "Facebook",
    "Baixa o vídeo com som ou a imagem de uma publicação pública do Facebook. Se o tipo não combina, a resposta diz o tipo certo.",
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
    "Baixa o áudio de uma faixa do Spotify, pelo link ou pelo nome da música.",
    [
      {
        name: "name",
        type: "text",
        required: false,
        description: "Nome da música. Use name ou url — um dos dois é obrigatório."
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
      example: { url: "https://www.threads.com/@usuario/post/POST_ID" }
    }
  ),
  downloadDoc(
    "google-drive",
    "google-drive",
    "Google Drive",
    "Baixa um arquivo público do Google Drive, com prévia.",
    [],
    {
      preview: "download",
      method: "GET/POST",
      example: { url: "https://drive.google.com/file/d/FILE_ID/view" }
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
    "Baixa as imagens e/ou o vídeo de uma publicação pública do Twitter/X.",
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
      example: { url: "https://x.com/usuario/status/POST_ID" }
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
      "Gera uma imagem a partir de uma descrição. Para não travar a conexão, prefira os Trabalhos.",
    method: "POST",
    path: "/api/ai/image",
    cost: "1 request",
    preview: "image-generation",
    example: {
      prompt: "Uma raposa em uma floresta iluminada por vaga-lumes, ilustração digital",
      width: "1024",
      height: "1024"
    },
    params: [
      TOKEN_PARAM,
      { name: "prompt", type: "text", required: true, description: "Descrição da imagem que deseja gerar (máx. 2000 caracteres)." },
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
      "Crie um trabalho de imagem ou download e acompanhe o andamento sem travar a conexão. Só a criação consome cota.",
    method: "POST",
    path: "/api/jobs",
    cost: "1 request",
    example: {
      type: "image",
      prompt: "Uma raposa em uma floresta iluminada por vaga-lumes, ilustração digital"
    },
    params: [
      TOKEN_PARAM,
      { name: "type", type: "text", required: true, description: "Tipo do trabalho: image ou download." },
      { name: "prompt", type: "text", required: false, description: "Descrição da imagem. Obrigatório para type image." },
      { name: "width", type: "number", required: false, description: "Largura em pixels (64 a 2048), para type image." },
      { name: "height", type: "number", required: false, description: "Altura em pixels (64 a 2048), para type image." },
      { name: "seed", type: "number", required: false, description: "Semente para reproduzir a mesma imagem, para type image." },
      { name: "model", type: "text", required: false, description: "Modelo: flux ou turbo, para type image." },
      { name: "platform", type: "text", required: false, description: "Plataforma: spotify, soundcloud, play_audio, play_video, ytdl_audio ou ytdl_video." },
      { name: "url", type: "text", required: false, description: "Link da mídia (obrigatório em soundcloud e ytdl; no spotify, alternativa ao nome)." },
      { name: "name", type: "text", required: false, description: "Nome da música ou do vídeo (obrigatório em play_audio e play_video)." },
      { name: "limit", type: "number", required: false, description: "Quantidade na lista de trabalhos (1 a 50). Padrão: 20." }
    ]
  },
  {
    slug: ["conta", "saldo"],
    section: "Conta",
    title: "Saldo e plano",
    description:
      "Mostra seu plano, uso e saldo de requisições, sem consumir cota. O saldo pago acumula ao renovar.",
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
      "Gera uma chave nova e revoga a anterior na hora. A nova chave aparece uma única vez — guarde bem.",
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
      { name: "file", type: "file", required: true, description: "Imagem enviada por upload (máx. 15 MB)." },
      { name: "language", type: "text", required: false, description: "Idioma do texto: auto, pt ou en. Padrão: auto (português e inglês)." }
    ]
  },
  {
    slug: ["text-ai", "gpt"],
    section: "Text AI",
    title: "GPT",
    description:
      "Conversa com a IA e recebe a resposta em texto.",
    method: "GET/POST",
    path: "/api/ai/gpt",
    cost: "1 request",
    preview: "ai",
    params: [
      TOKEN_PARAM,
      {
        name: "query",
        type: "text",
        required: true,
        description: "Pergunta ou instrução para a IA."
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
      { name: "language", type: "text", required: false, description: "Idioma: auto, pt ou en. Padrão: auto (mesmo idioma do texto)." },
      { name: "style", type: "text", required: false, description: "Formato: paragraph ou bullets. Padrão: paragraph." },
      { name: "length", type: "text", required: false, description: "Tamanho: short, medium ou detailed. Padrão: medium." }
    ]
  },
  {
    slug: ["text-ai", "groq"],
    section: "Text AI",
    title: "Groq",
    description:
      "Conversa com a IA e recebe a resposta em texto.",
    method: "GET/POST",
    path: "/api/ai/groq",
    cost: "1 request",
    preview: "ai",
    params: [
      TOKEN_PARAM,
      {
        name: "query",
        type: "text",
        required: true,
        description: "Pergunta ou instrução para a IA."
      }
    ]
  },
  {
    slug: ["text-ai", "gemini"],
    section: "Text AI",
    title: "Gemini",
    description:
      "Conversa com a IA e recebe a resposta em texto.",
    method: "GET/POST",
    path: "/api/ai/gemini",
    cost: "1 request",
    preview: "ai",
    params: [
      TOKEN_PARAM,
      {
        name: "query",
        type: "text",
        required: true,
        description: "Pergunta ou instrução para a IA."
      }
    ]
  },
  {
    slug: ["pesquisa", "youtube_search"],
    section: "Pesquisa",
    title: "YouTube Search",
    description:
      "Pesquisa vídeos no YouTube.",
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
      "Pesquisa vídeos no YouTube (versão 2 da busca).",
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
        description: "URL pública do áudio. Use audioUrl ou file."
      },
      {
        name: "file",
        type: "file",
        required: false,
        description: "Arquivo de áudio por upload (até 50 MB). Use file ou audioUrl."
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

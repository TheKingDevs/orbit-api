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
    "Sua chave de API para consumir os recursos. Envie no header x-apikey ou x-api-key; não coloque a chave na URL."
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
          "Título exibido no cartão, renderizado em maiúsculas. Máx. 200 caracteres; sem valor, usa o padrão do cartão."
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
          "Subtítulo exibido no cartão. Máx. 200 caracteres; sem valor, usa o padrão do cartão."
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
          "URL pública da imagem de avatar (máx. 2048 caracteres). Opcional: sem avatarUrl, o cartão usa a inicial do username como avatar padrão."
      },
      {
        name: "bgUrl",
        type: "link",
        required: false,
        description:
          "URL pública da imagem de fundo (máx. 2048 caracteres). Opcional: sem bgUrl, o cartão usa o fundo padrão."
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
      "Aplica efeitos em uma imagem enviada por URL, multipart ou corpo bruto.",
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
          "URL da imagem que receberá os efeitos. Opcional quando a imagem é enviada por upload (multipart, JSON com base64 ou corpo bruto)."
      },
      {
        name: "file",
        type: "file",
        required: false,
        description:
          "Imagem enviada em multipart/form-data (campos file, image, photo, imagem, sticker ou media). Dispensa o parâmetro url."
      },
      {
        name: "effect",
        type: "text",
        required: false,
        description:
          "Efeito: invert, blur, mirror, circle, gray, pixel ou upscale. Aceita vários separados por vírgula. Aliases em português: inverter, espelhar, cinza, pixelar, ampliar."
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
        description: "Raio do desfoque (0.1 a 50). Padrão: 8. Alias: sigma, intensidade."
      },
      {
        name: "pixelSize",
        type: "number",
        required: false,
        description: "Tamanho do bloco do efeito pixel (2 a 128). Padrão: 16. Alias: blockSize."
      },
      {
        name: "upscaleFactor",
        type: "number",
        required: false,
        description: "Fator de ampliação do efeito upscale (1.1 a 4). Padrão: 2. Aliases: scale, escala."
      },
      {
        name: "mirrorDirection",
        type: "text",
        required: false,
        description: "Direção do espelho: horizontal, vertical ou both. Padrão: horizontal. Aliases: direction, direcao."
      }
    ]
  },
  {
    slug: ["audio", "transcribe"],
    section: "Audio AI",
    title: "Transcrever",
    description:
      "Transcreve áudios usando o modelo Whisper e retorna o texto reconhecido. Também disponível em /api/audio/transcribe.",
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
          "Arquivo de áudio/vídeo enviado em multipart/form-data (campos file, audio ou media) ou corpo bruto audio/* ou video/*. Até 50 MB e 10 minutos."
      }
    ]
  },
  {
    slug: ["audio", "summarize"],
    section: "Audio AI",
    title: "Resumir áudio",
    description:
      "Transcreve um áudio ou vídeo com o Whisper local e resume o conteúdo reconhecido usando a integração GPT.",
    method: "POST",
    path: "/api/audio/summarize",
    cost: "1 request",
    preview: "audio-summarize",
    params: [
      TOKEN_PARAM,
      { name: "file", type: "file", required: true, description: "Áudio ou vídeo em multipart/form-data (campos file, audio ou media) ou corpo bruto audio/* ou video/*. Até 50 MB e 10 minutos; o texto transcrito precisa caber no limite de 10.000 caracteres do resumo." },
      { name: "language", type: "text", required: false, description: "Idioma do áudio: auto, pt ou en. Padrão: auto." },
      { name: "style", type: "text", required: false, description: "Formato: paragraph ou bullets. Padrão: paragraph." },
      { name: "length", type: "text", required: false, description: "Tamanho: short, medium ou detailed. Padrão: medium." }
    ]
  },
  downloadDoc(
    "instagram",
    "instagram",
    "Instagram",
    "Baixa vídeos (com som), imagens e álbuns/carrosséis públicos do Instagram. Retorna a mídia hospedada pela Orbit (campo downloadUrl, /storage/...). Em álbum, o campo images traz todas as imagens na ordem da publicação e total a quantidade.",
    [
      {
        name: "type",
        type: "text",
        required: true,
        description: "Tipo de mídia: video, image ou album. image em carrossel também retorna todas as imagens em images."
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
      "Baixa a mídia de um pin público do Pinterest por URL. Retorna a mídia hospedada pela Orbit (campo downloadUrl, /storage/...). A busca de pins por termo foi descontinuada.",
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
    "Pesquisa uma música pelo nome e retorna a URL de download hospedada pela Orbit (campo downloadUrl, /storage/...) só do áudio em MP3.",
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
    "Pesquisa um vídeo pelo nome e retorna a URL de download hospedada pela Orbit (campo downloadUrl, /storage/...) do vídeo em MP4 com som.",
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
      "Recebe a URL de um vídeo do YouTube e retorna a URL de download hospedada pela Orbit (campo downloadUrl, /storage/...) do áudio (MP3 ou M4A, conforme a origem).",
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
        description: "URL do vídeo do YouTube para extrair o link de download do áudio (MP3 ou M4A, conforme a origem)."
      }
    ]
  },
  {
    slug: ["downloads", "ytdl-video"],
    section: "Downloads",
    title: "YTDL Vídeo",
    description:
      "Recebe a URL de um vídeo do YouTube e retorna a URL de download hospedada pela Orbit (campo downloadUrl, /storage/...) do vídeo (MP4).",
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
        description: "URL do vídeo do YouTube para extrair o link de download do vídeo (MP4)."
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
    "Retorna todas as imagens/slides de um post do TikTok. Também disponível em /api/download/tiktok_slides.",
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
    "Baixa o vídeo (com som) ou a imagem de uma publicação pública do Facebook. Retorna a mídia hospedada pela Orbit (campo downloadUrl, /storage/...).",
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
    "Baixa o áudio de uma faixa pública do SoundCloud como áudio (MP3 ou M4A, conforme a origem) hospedado pela Orbit (campo downloadUrl, /storage/...).",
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
    "Baixa o áudio de uma faixa do Spotify hospedado pela Orbit (campo downloadUrl, /storage/...). Informe o link da faixa em url ou pesquise pelo nome da música em name — um dos dois é obrigatório.",
    [
      {
        name: "name",
        type: "text",
        required: false,
        description: "Nome da música para pesquisar (ex.: Shape of You Ed Sheeran). Use name ou url; um dos dois é obrigatório."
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
    "Baixa a mídia de uma publicação pública do Threads: vídeo tocável ou imagens. Retorna downloadUrl, media (lista com tipo e link de cada mídia) e images (só as imagens).",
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
    "Resolve um arquivo público do Google Drive e retorna nome, tamanho, link de download e prévia do arquivo (previewUrl). O arquivo precisa estar acessível por link. Também disponível em /api/download/gdrive.",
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
    "Baixa o vídeo de um template público do CapCut. Retorna a mídia hospedada pela Orbit (campo downloadUrl, /storage/...).",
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
    "Baixa as mídias de uma publicação pública do Twitter/X: todas as imagens e/ou o vídeo, com texto e autor. Retorna downloadUrl, media (lista com tipo e link de cada mídia) e images (só as imagens). Também disponível em /api/download/x.",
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
    "Gera um sticker estático de texto em PNG. Também disponível em /api/canvas/ttp e /api/ttp.",
    "/api/sticker/ttp",
    "ttp"
  ),
  ttpDoc(
    "Stickers",
    "attp",
    "ATTP",
    "Gera um sticker animado de texto em GIF. Também disponível em /api/canvas/attp e /api/attp.",
    "/api/sticker/attp",
    "attp"
  ),
  ttpDoc(
    "Stickers",
    "brat",
    "Brat",
    "Gera um sticker no estilo brat com texto sobre fundo personalizável.",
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
    description: "Converte uma imagem (WebP, PNG, JPEG e outros formatos comuns) em GIF animado. O arquivo de entrada é enviado em multipart/form-data ou como corpo bruto image/*; limite de 20 MB na entrada e na saída.",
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
        description: "Imagem enviada em multipart/form-data (campos file ou image) ou como corpo bruto image/* ou application/octet-stream."
      }
    ]
  },
  {
    slug: ["image-ai", "stable-diffusion"],
    section: "Image AI",
    title: "Geração de imagem",
    description:
      "Gera uma imagem a partir de um prompt e devolve a imagem pronta na mesma resposta. A marca do serviço é removida da imagem entregue. O nível gratuito permite 1 geração a cada 45 segundos; se o limite for atingido, a resposta é 429 com o tempo de espera. Para gerações sem travar a conexão, use os trabalhos: POST /api/jobs com type 'image' devolve 202 na hora e o andamento real é consultado por GET /api/jobs/:id (a consulta não consome cota).",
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
      { name: "width", type: "number", required: false, description: "Largura em pixels (64 a 2048). O nível gratuito pode limitar a 768." },
      { name: "height", type: "number", required: false, description: "Altura em pixels (64 a 2048). O nível gratuito pode limitar a 768." },
      { name: "seed", type: "number", required: false, description: "Semente para reproduzir a mesma imagem (0 a 2147483647). Sem ela, uma semente é sorteada e devolvida na resposta. Com a mesma seed, a imagem é reutilizada sem gerar de novo." },
      { name: "model", type: "text", required: false, description: "Modelo: flux (padrão, mais qualidade) ou turbo (mais rápido). O nível gratuito serve seu modelo padrão." },
      { name: "params", type: "object", required: false, description: "Objeto {width, height, seed, model} com os mesmos ajustes; os campos no nível superior têm prioridade." }
    ]
  },
  {
    slug: ["ferramentas", "jobs"],
    section: "Ferramentas",
    title: "Trabalhos (Jobs)",
    description:
      "Endpoint único de trabalhos assíncronos. POST /api/jobs cria um trabalho e devolve 202 na hora com o id: type 'image' gera uma imagem a partir do prompt ('image-generation' também é aceito) e type 'download' baixa uma mídia da plataforma indicada. GET /api/jobs lista os seus trabalhos, do mais recente para o mais antigo; GET /api/jobs/:id devolve o andamento real (estado queued, running, succeeded, failed, cancelled ou expired, posição real na fila e instantes reais — sem porcentagem ou tempo estimado inventado); DELETE /api/jobs/:id cancela. Gerações de imagem rodam uma por vez; até 3 downloads rodam em paralelo. Só a criação consome 1 requisição do plano — listar, consultar e cancelar não consomem cota, e parâmetro inválido (422) também não. Os trabalhos pertencem à sua conta: sessão e chave veem os mesmos trabalhos. Plataformas de download: spotify, soundcloud, play_audio, play_video, ytdl_audio e ytdl_video.",
    method: "POST",
    path: "/api/jobs",
    cost: "1 request",
    example: {
      type: "image",
      prompt: "Uma raposa em uma floresta iluminada por vaga-lumes, ilustração digital"
    },
    params: [
      TOKEN_PARAM,
      { name: "type", type: "text", required: true, description: "Tipo do trabalho: image (geração de imagem; image-generation também é aceito) ou download." },
      { name: "prompt", type: "text", required: false, description: "Descrição da imagem que deseja gerar (máx. 2000 caracteres). Obrigatório quando type é image." },
      { name: "width", type: "number", required: false, description: "Largura da imagem em pixels (64 a 2048). Só para type image." },
      { name: "height", type: "number", required: false, description: "Altura da imagem em pixels (64 a 2048). Só para type image." },
      { name: "seed", type: "number", required: false, description: "Semente para reproduzir a mesma imagem (0 a 2147483647). Com a mesma seed, a imagem é reutilizada sem gerar de novo. Só para type image." },
      { name: "model", type: "text", required: false, description: "Modelo de imagem: flux (padrão, mais qualidade) ou turbo (mais rápido). Só para type image." },
      { name: "platform", type: "text", required: false, description: "Plataforma do download: spotify, soundcloud, play_audio, play_video, ytdl_audio ou ytdl_video. Obrigatório quando type é download." },
      { name: "url", type: "text", required: false, description: "URL da mídia. Obrigatória para soundcloud, ytdl_audio e ytdl_video; no spotify, use url (link da faixa) ou name (nome da música). Só para type download." },
      { name: "name", type: "text", required: false, description: "Nome da música ou do vídeo. Obrigatório para play_audio e play_video; no spotify, alternativa ao link da faixa. Só para type download." },
      { name: "limit", type: "number", required: false, description: "Quantidade de trabalhos na lista de GET /api/jobs (1 a 50, padrão 20). Não é enviado na criação." }
    ]
  },
  {
    slug: ["conta", "saldo"],
    section: "Conta",
    title: "Saldo e plano",
    description:
      "Devolve o plano atual, o uso e o saldo real de requisições da conta, sem consumir cota. O saldo pago é acumulativo: renovar ou trocar de plano soma o novo ciclo ao saldo que ainda restava (ex.: 50 restantes + 1.500 do novo ciclo = 1.550), com teto de 15.000 créditos e validade própria do saldo. No plano gratuito, a cota diária é usada primeiro e o saldo pago cobre o excedente; no plano ilimitado, o saldo fica preservado sem ser consumido.",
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
      "Gera uma chave nova e revoga a anterior imediatamente, para o caso de vazamento. Exige sessão autenticada no painel (a chave de API sozinha não rotaciona, para quem obteve a chave vazada não trancar o dono para fora) e confirmação no corpo. A chave nova é devolvida uma única vez nesta resposta; guarde em local seguro e atualize suas integrações. Intervalo mínimo de 60 segundos entre rotações pelo próprio usuário. No painel, a ação fica junto da chave exibida.",
    method: "POST",
    path: "/api/user/key/rotate",
    cost: "0 requests",
    example: { confirm: "true" },
    params: [
      {
        name: "confirm",
        type: "boolean",
        required: true,
        description: "Confirmação obrigatória no corpo JSON: { \"confirm\": true }. Sem ela, a resposta é 422 e a chave atual continua válida."
      }
    ]
  },
  {
    slug: ["image-ai", "ocr"],
    section: "Image AI",
    title: "OCR de imagem",
    description:
      "Extrai texto de imagens localmente usando Tesseract OCR. Aceita PNG, JPEG, GIF, WebP, BMP e TIFF até 15 MB.",
    method: "POST",
    path: "/api/ai/ocr",
    cost: "1 request",
    preview: "ocr",
    params: [
      TOKEN_PARAM,
      { name: "file", type: "file", required: true, description: "Imagem em multipart/form-data (campos file ou image) ou corpo bruto image/*. Aceita os campos file ou image. Máx. 15 MB." },
      { name: "language", type: "text", required: false, description: "Idioma do texto: auto, pt ou en. Padrão: auto (português e inglês)." }
    ]
  },
  {
    slug: ["text-ai", "gpt"],
    section: "Text AI",
    title: "GPT",
    description:
      "Consulta a inteligência artificial GPT e retorna a resposta em JSON. Aceita GET com query na URL ou POST com JSON/form. Também disponível em /api/gpt.",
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
        description: "Pergunta ou instrução enviada para a IA. Aliases: prompt, q, text."
      }
    ]
  },
  {
    slug: ["text-ai", "summarize"],
    section: "Text AI",
    title: "Resumir texto",
    description:
      "Gera um resumo de texto usando a integração GPT já disponível na Orbit API. O texto é enviado ao provedor de IA para processamento.",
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
      { name: "text", type: "text", required: true, description: "Texto para resumir. Limite de 10.000 caracteres; textos longos são divididos internamente em partes menores. Corpo da requisição até 512 KB." },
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
      "Consulta a inteligência artificial Groq e retorna a resposta em JSON. Aceita GET com query na URL ou POST com JSON/form. Também disponível em /api/groq.",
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
        description: "Pergunta ou instrução enviada para a IA. Aliases: prompt, q, text."
      }
    ]
  },
  {
    slug: ["text-ai", "gemini"],
    section: "Text AI",
    title: "Gemini",
    description:
      "Consulta a inteligência artificial Gemini e retorna a resposta em JSON. Aceita GET com query na URL ou POST com JSON/form. Também disponível em /api/gemini.",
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
        description: "Pergunta ou instrução enviada para a IA. Aliases: prompt, q, text."
      }
    ]
  },
  {
    slug: ["pesquisa", "youtube_search"],
    section: "Pesquisa",
    title: "YouTube Search",
    description:
      "Pesquisa vídeos no YouTube e retorna título, canal, thumbnail, duração e link em JSON. Também disponível em /api/ytsearch.",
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
        description: "Termo de pesquisa. Aliases: q, search, term."
      }
    ]
  },
  {
    slug: ["pesquisa", "youtube-v2"],
    section: "Pesquisa",
    title: "YouTube Search v2",
    description:
      "Pesquisa vídeos no YouTube (segunda versão da busca) e retorna título, canal, thumbnail, duração e link em JSON. Também disponível em /api/ytsearch_v2.",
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
        description: "Termo de pesquisa. Aliases: q, search, term."
      }
    ]
  },
  {
    slug: ["ferramentas", "shazam"],
    section: "Ferramentas",
    title: "Shazam",
    description:
      "Identifica uma música a partir de audioUrl ou de um arquivo de áudio enviado em multipart/form-data (campo file, até 50 MB). Um dos dois é obrigatório. Também disponível em /api/shazam.",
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
        description: "URL pública do áudio (mp3, m4a etc.). Use audioUrl ou o parâmetro file; um dos dois é obrigatório."
      },
      {
        name: "file",
        type: "file",
        required: false,
        description: "Arquivo de áudio para reconhecimento, enviado em multipart/form-data (até 50 MB). Use file ou audioUrl; um dos dois é obrigatório."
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

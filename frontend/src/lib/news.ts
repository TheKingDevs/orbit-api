import { APP_VERSION } from "@lib/appVersion";

export interface NewsEntry {
  date: string;
  version: string;
  title: string;
  summary: string;
  items: string[];
  link?: {
    label: string;
    href: string;
  };
}

export const NEWS: NewsEntry[] = [
  {
    date: "11 de dezembro de 2026",
    version: APP_VERSION,
    title: "Trabalhos em fila com status real e geração de imagem sem espera",
    summary: `A versão ${APP_VERSION} cria trabalhos em fila para a geração de imagem e para os downloads lentos: o pedido responde na hora e o andamento real é consultado por id, sem travar a conexão e sem nenhuma informação inventada. A geração de imagem também aceita uma chave registrada gratuita para sair do limite do nível gratuito, e a mesma imagem nunca é gerada duas vezes.`,
    items: [
      "Geração de imagem por trabalhos: o pedido responde em menos de 1 segundo e a imagem é acompanhada com status real — na fila, em execução ou pronta — com a posição real na fila e o tempo decorrido.",
      "Downloads lentos (Spotify, SoundCloud, play áudio/vídeo e YouTube direto) também entram na fila, com até 3 rodando em paralelo e consulta de status real.",
      "O playground de geração de imagem passa a enviar, acompanhar e cancelar o trabalho, mostrando só o que é real: posição na fila e segundos decorridos, sem barra de progresso inventada.",
      "A consulta do andamento não consome cota do plano: só a criação do trabalho conta 1 requisição.",
      "Geração de imagem com chave registrada: com a chave gratuita configurada, a geração sai do limite de 1 imagem a cada 45 segundos do nível gratuito; sem ela, vale o nível gratuito com fila.",
      "Mesma imagem, mesma seed: repetir o mesmo pedido reutiliza a imagem já gerada, sem gerar de novo.",
      "Detalhes em docs/TIMELINE.md."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    version: "2.3.0",
    title: "Áudios muito mais rápidos e geração de imagem instantânea",
    summary: `A versão ${APP_VERSION} deixa os downloads de áudio muito mais rápidos: o Spotify cai de mais de 1 minuto para segundos, o SoundCloud cai pela metade e repetições do mesmo link respondem na hora. A geração de imagem também muda: em vez de travar sem resposta, ela devolve a imagem pronta em segundos, sem marca.`,
    items: [
      "Download de áudio do Spotify muito mais rápido: de ~94s para ~16s na primeira vez, e repetições do mesmo link respondem em milissegundos.",
      "Download de áudio do SoundCloud mais rápido: de ~22s para ~9s na primeira vez, e repetições do mesmo link respondem em milissegundos.",
      "Play áudio mais rápido: de ~16s para ~13s na primeira vez, e repetições do mesmo nome respondem em milissegundos.",
      "Download direto de áudio do YouTube em ~11s, com o arquivo completo verificado.",
      "O áudio pode vir em MP3 ou M4A, conforme a origem, com a mesma qualidade; o player e o botão de baixar já usam o formato real do arquivo.",
      "Geração de imagem agora devolve a imagem pronta na mesma resposta, em segundos e sem marca — antes, travava sem resposta (504 após 60s).",
      "Detalhes em docs/TIMELINE.md."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    version: "2.2.1",
    title: "TikTok, play áudio/vídeo e Google Drive corrigidos",
    summary: `A versão 2.2.1 corrige de vez os downloads do TikTok, o play áudio/vídeo e o download do Google Drive: os arquivos voltam a abrir corretamente, sem depender de chave externa.`,
    items: [
      "Download de vídeo e áudio do TikTok funcionando, com o arquivo completo verificado.",
      "Play vídeo e play áudio funcionando, com vídeo em segundos e áudio em MP3 verificado.",
      "Download de vídeo do YouTube (YTDL) funcionando nas mesmas condições.",
      "Download de áudio do Spotify mais confiável, com segunda forma de localizar a faixa.",
      "Download do Google Drive funcionando para arquivos públicos, mesmo quando o serviço externo falha.",
      "Download do Threads e do Twitter/X validados ao vivo.",
      "Detalhes em docs/TIMELINE.md."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    version: "2.2.0",
    title: "Downloads de Instagram, Facebook, SoundCloud, Pinterest, Spotify e CapCut sem chave externa",
    summary: `A versão 2.2.0 remove a dependência de chave externa dos downloads de Instagram, Facebook, SoundCloud, Pinterest, Spotify e CapCut: todos passam a funcionar direto na plataforma.`,
    items: [
      "Download de vídeo e foto do Instagram funcionando, com resposta em segundos.",
      "Download de vídeo do Facebook funcionando.",
      "Download de áudio do SoundCloud funcionando, com o arquivo hospedado pela Orbit.",
      "Download de imagem, GIF e vídeo do Pinterest por URL do pin funcionando.",
      "Download de áudio do Spotify funcionando, com o arquivo hospedado pela Orbit.",
      "Download de vídeo de template do CapCut funcionando.",
      "Documentação atualizada: exemplos reais em todos os downloads, novos controles nos playgrounds de figurinhas e docs novas para a busca do YouTube v2 e para o status da geração de imagem.",
      "Detalhes em docs/TIMELINE.md."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    version: "2.1.0",
    title: "Downloads mais rápidos e plataforma mais segura",
    summary: `A versão ${APP_VERSION} deixa downloads e gerações de mídia muito mais rápidos e reforça a segurança da plataforma.`,
    items: [
      "Downloads de TikTok (vídeo, áudio e imagens), Threads, Google Drive e Twitter/X destravados e mais rápidos.",
      "Busca de vídeo com cache: pesquisas repetidas respondem em milissegundos.",
      "Cartões e figurinhas com cache: gerações repetidas respondem em milissegundos.",
      "Geração de imagem de volta ao ar, com resposta em menos de 1s.",
      "Mais segurança: sem chaves padrão, limite de requisições em rotas de sessão, proteção contra repetição de notificações de pagamento e cache privado em imagens autenticadas.",
      "Detalhes em docs/TIMELINE.md."
    ]
  },
  {
    date: "10 de novembro de 2026",
    version: "2.0.0",
    title: "Ajustes na API e no painel",
    summary: "A versão 2.0.0 traz novos recursos e melhorias para a Orbit API.",
    items: [
      "Novos endpoints de IA para imagens, OCR e resumos.",
      "Mais opções de download em diferentes plataformas.",
      "Histórico de requisições com paginação e seleção de 10 ou 50 itens.",
      "Melhorias nos dados e na foto de perfil exibidos no painel.",
      "Ajustes nos planos Basic e Gold e contratação pelo Mercado Pago.",
      "Melhorias na administração e na navegação da conta."
    ],
    link: {
      label: "Explorar novos recursos",
      href: "/app/doc/image-ai/stable-diffusion"
    }
  },
  {
    date: "7 de novembro de 2026",
    version: "2.0.0",
    title: "Novos recursos de IA, downloads e métricas de uso",
    summary:
      "Versão 2.0.0 com novas APIs de inteligência artificial, downloads ampliados, pesquisa no YouTube e painel de consumo de requisições.",
    items: [
      "Novos endpoints de inteligência artificial: GPT, Groq, Gemini e identificação de músicas com Shazam.",
      "Downloads ampliados com suporte para TikTok (incluindo carrossel de imagens), Facebook e SoundCloud.",
      "Pesquisa no YouTube integrada à API com retorno rápido de vídeos, canais e metadados.",
      "Play Áudio e Play Vídeo com busca direta pelo nome da música ou vídeo.",
      "YTDL Áudio e YTDL Vídeo para obter o link direto de download a partir do link do YouTube.",
      "Menu lateral organizado por categorias para facilitar a navegação.",
      "Painel com métricas de uso da API: requisições do dia, consumo diário e endpoints mais acessados.",
      "Ambiente interativo na documentação com prévias ao vivo dos resultados."
    ],
    link: {
      label: "Explorar recursos da versão 2.0.0",
      href: "/app/doc/text-ai/gpt"
    }
  },
  {
    date: "5 de novembro de 2026",
    version: "1.4.0",
    title: "Navegação, novidades e nova página inicial",
    summary:
      "Atualização focada na organização do painel e melhoria da experiência de uso da plataforma.",
    items: [
      "Menu lateral aprimorado para deixar as ferramentas mais fáceis de encontrar.",
      "Página de novidades com a linha do tempo de atualizações da plataforma.",
      "Página inicial renovada com apresentação de recursos, benefícios e perguntas frequentes.",
      "Prévias de imagem na documentação com limite diário dedicado, sem consumir requisições do plano.",
      "Cópia rápida da API Key diretamente pelo painel.",
      "Identidade visual oficial da Orbit atualizada."
    ]
  },
  {
    date: "4 de novembro de 2026",
    version: "1.3.0",
    title: "Playground interativo de figurinhas",
    summary:
      "Área interativa para personalizar e testar a geração de figurinhas diretamente na documentação.",
    items: [
      "Personalização em tempo real de texto, cores de fundo e alinhamento.",
      "Prévia visual com atualização instantânea conforme os parâmetros escolhidos.",
      "Exemplos de requisição sincronizados com as opções do playground.",
      "Otimização no desempenho de geração de figurinhas animadas."
    ],
    link: {
      label: "Testar figurinhas",
      href: "/app/doc/stickers/brat"
    }
  },
  {
    date: "3 de novembro de 2026",
    version: "1.2.0",
    title: "Documentação interativa",
    summary:
      "Cada rota agora conta com uma página própria contendo parâmetros, exemplos e pré-visualização ao vivo.",
    items: [
      "Documentação completa para cada recurso com tabela de parâmetros e métodos HTTP.",
      "Playground dos cartões de boas-vindas e despedida com personalização de imagem e texto.",
      "Exemplos práticos de código prontos para copiar e integrar.",
      "Navegação rápida entre as diferentes ferramentas da API."
    ],
    link: {
      label: "Abrir documentação",
      href: "/app/doc/canvas/welcome"
    }
  },
  {
    date: "2 de novembro de 2026",
    version: "1.1.0",
    title: "Painel de controle e navegação",
    summary:
      "Nova interface para gerenciar a API Key, acompanhar o plano e navegar pela plataforma.",
    items: [
      "Painel com chave de API, limite do plano contratado e canal de suporte.",
      "Navegação intuitiva com menu de perfil e suporte otimizado a dispositivos móveis.",
      "Transições fluidas entre páginas e melhorias de usabilidade."
    ],
    link: {
      label: "Abrir painel",
      href: "/app"
    }
  },
  {
    date: "1 de novembro de 2026",
    version: "1.0.0",
    title: "Lançamento da Orbit API",
    summary:
      "A base da plataforma: autenticação segura, gerenciamento de chaves e os primeiros endpoints prontos para uso.",
    items: [
      "Autenticação com Google e gerenciamento de chaves de API.",
      "Downloads de mídias de redes sociais para áudio e vídeo.",
      "Criação de imagens personalizadas para cartões e efeitos.",
      "Geração de figurinhas estáticas e animadas a partir de texto.",
      "Transcrição de áudio com inteligência artificial e conversão de mídias.",
      "Planos Free, Basic e Gold com limites ajustados para diferentes necessidades."
    ]
  }
];

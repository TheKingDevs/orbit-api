export interface NewsEntry {
  date: string;
  dateTime: string;
  version: string;
  title: string;
  summary: string;
  items: string[];
  link?: {
    label: string;
    href: string;
  };
}

// Itens curtos, só com o resultado para quem usa. **Trecho** marca o
// endpoint ou recurso em destaque leve na página de novidades.
export const NEWS: NewsEntry[] = [
  {
    date: "18 de dezembro de 2026",
    dateTime: "2026-12-18",
    version: "2.6.1",
    title: "Play Áudio e Play Vídeo separados e parâmetros como documentado",
    summary:
      "O mesmo recurso com tipos diferentes junto no menu, com seletor de tipo, e cada parâmetro fazendo o que a documentação diz.",
    items: [
      "**Cota**: download ou trabalho que falha por indisponibilidade, recusa da origem ou prazo não consome sua requisição; ela volta para a cota.",
      "**Play Áudio**, **Play Vídeo**, **Spotify** e **YTDL**: entrega mais firme quando a origem recusa este servidor, na prévia e no trabalho, sem espera desnecessária.",
      "**Prévia**: execução, resultado e formulário ficam preservados ao trocar de página.",
      "**Trabalhos**: o acompanhamento fica visível ao trocar de página, até você dispensar.",
      "**Contador**: requests de hoje no formato usado sobre cota, com barra de progresso.",
      "**Play Áudio**, **Play Vídeo**, **Spotify** e **download direto**: outra rota de entrega quando a origem recusa este servidor.",
      "**SoundCloud**: faixa que só existe como prévia curta não é mais entregue como completa; a resposta explica direto.",
      "**Downloads em paralelo**: pedidos ao mesmo tempo esperam a vez dentro do prazo; se o serviço estiver cheio, a resposta diz para aguardar em vez de falhar sem explicação.",
      "**Play Áudio** e **Play Vídeo** de volta a itens separados no menu, cada um com sua página; o endereço unificado continua abrindo.",
      "**Play**: quando a origem recusa este servidor, a alternativa de rede entrega o arquivo em vez de só explicar a recusa.",
      "**Menu**: TikTok e download direto em um item só, com seletor de tipo. Os links antigos continuam abrindo.",
      "**Instagram**: reel pedido como vídeo não é mais confundido com imagem; tipo incompatível continua dizendo qual tipo usar.",
      "**Parâmetros fora da faixa** (efeitos de imagem, nome de busca, fonte do sticker) agora respondem erro simples em vez de ajuste silencioso.",
      "**Sticker parado** não aceita efeito, duração nem fps: o erro aponta o sticker animado, onde eles funcionam.",
      "**Cartões**: avatar ou fundo que não carrega responde erro simples, sem trocar a imagem em silêncio.",
      "**Downloads** aceitam os parâmetros na URL ou no corpo da requisição, do mesmo jeito em todos.",
      "**Busca do YouTube** aceita **limit** de 1 a 50 para escolher quantos vídeos voltar.",
      "**Resumo** declara o idioma real do texto entregue.",
      "**Trabalhos**: documentação completa de criar, listar, consultar e cancelar.",
      "**IA de texto** mais firme nos modos rápido e equilibrado.",
      "**Resumo** sem frases cortadas nem fragmentos: texto completo, do começo ao fim.",
      "**Resumo de áudio**: resume de verdade, cobrindo começo, meio e fim.",
      "**Play**: reaproveita a mesma busca da pesquisa e responde mais rápido.",
      "**IA de texto equilibrada** responde de verdade, sem cair no tempo limite.",
      "**Resumo** respeita o idioma pedido e o tamanho: detalhado é maior que o equilibrado, sem cortar no meio da frase.",
      "**Transcrição** de áudio longo mais rápida, com os trechos processados ao mesmo tempo.",
      "**OCR** lê português, inglês e espanhol com os acentos certos.",
      "**YTDL e Play** aceitam **quality**: altura do vídeo ou bitrate do MP3, também nos trabalhos.",
      "**Pré-visualização** com todos os campos documentados, exemplo de código acompanhando o que você preenche e botão para baixar o resultado dos cartões e stickers.",
      "**Trabalhos** também criam transcrição e resumo de áudio pela página, e a lista mostra o estado real.",
      "**Saldo** do painel atualiza ao voltar para a página e depois de cada execução.",
      "**Contador do dia** só sobe: repetir pedido em cache não consome cota nem faz o número cair, e a cota renova à meia-noite de Brasília.",
      "Mensagens de erro simples em português, citando o recurso certo.",
      "**Instagram, Facebook, X, Drive e SoundCloud**: foto, álbum e vídeo abrem na prévia, com título real; tipo incompatível diz qual tipo usar.",
      "**Play, download direto e Spotify**: quando a origem recusa, a resposta explica e falha rápido, sem espera longa.",
      "**Estabilidade**: pedidos pesados ao mesmo tempo não derrubam mais o serviço."
    ]
  },
  {
    date: "12 de dezembro de 2026",
    dateTime: "2026-12-12",
    version: "2.6.0",
    title: "Trabalhos, chave nova e downloads mais firmes",
    summary:
      "Trabalhos em um lugar só, troca de chave na hora e mídia que abre e toca na prévia.",
    items: [
      "**Trabalhos**: crie, acompanhe e cancele imagem e download em um lugar só.",
      "Só criar consome requisição; acompanhar e cancelar, não. Cancelar responde na hora.",
      "**Nova chave** no painel: a antiga para na hora e a nova aparece uma vez.",
      "Ao renovar ou trocar de plano, o **saldo restante soma** ao novo ciclo.",
      "**Uso da conta** também aceita a chave, igual ao saldo.",
      "**IA de texto** em um endereço só: **/api/ai/texto**, rápido ou equilibrado.",
      "**IA de texto** e **resumo** sem depender de chave; se estiver indisponível, a mensagem é simples e traz a espera real.",
      "**Resumo** de texto e áudio cobre começo, meio e fim, sem repetir só a abertura.",
      "**Play** e **download direto** em 720p; **TikTok** em HD, sem marca d'água e com todas as fotos do post de imagens.",
      "**Pinterest** em vídeo, GIF, imagem e álbum, no mesmo pin.",
      "**Spotify** entrega a faixa ou falha rápido com o motivo.",
      "Se a origem recusar, **play, Spotify e download direto** oferecem trabalho, com o custo avisado antes.",
      "Prévia tocando de verdade: Instagram, TikTok, Facebook, SoundCloud e CapCut reproduzem; Pinterest mostra a imagem.",
      "Botão **Baixar** entrega o arquivo com o título da mídia; álbum em carrossel.",
      "**Threads**: foto do exemplo em tamanho real, com texto e autor.",
      "**Google Drive** sem prévia bloqueada: mídia toca aqui; documento aparece limpo, com botão de baixar.",
      "Foto pública do **Facebook** sai mesmo se a resolução principal falhar; tipo incompatível diz qual tipo usar.",
      "**ATTP** muito mais leve e rápido.",
      "**Busca do YouTube** enxuta, sem campos duplicados.",
      "**Geração de imagem** na dimensão pedida (512×512 sai 512×512), seguindo melhor a descrição em português.",
      "Metadados só com dado real, sem título, autor ou duração inventados.",
      "Repetir pedido já em cache não consome cota de novo.",
      "**TikTok Video** com a descrição real como título; sem descrição, mostra o autor.",
      "Descrições e mensagens de erro mais simples e diretas em toda a plataforma.",
      "Playgrounds com exemplos reais e tela de **trabalhos** para criar, acompanhar e cancelar."
    ]
  },
  {
    date: "12 de dezembro de 2026",
    dateTime: "2026-12-12",
    version: "2.5.0",
    title: "Vídeo com som e prévia com mídia real",
    summary:
      "Instagram e Facebook com som, álbum completo e prévia mostrando a mídia.",
    items: [
      "**Instagram**: vídeo com som e álbum com todas as imagens, na ordem.",
      "**Facebook**: vídeo com som e imagem do post.",
      "**Threads, Drive e X**: a prévia mostra a mídia, não só os dados dela.",
      "**X**: álbum devolve todas as fotos, com autor e texto.",
      "**Play áudio** e **play vídeo** pela busca, com som.",
      "**Spotify** por link ou pelo nome da música.",
      "**Reconhecimento de música** por link ou arquivo, com capa e álbum.",
      "Envio pelo navegador corrigido: imagem, OCR, GIF, transcrição e resumo.",
      "Cartão sem foto usa a inicial do nome como avatar."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    dateTime: "2026-12-11",
    version: "2.4.0",
    title: "Trabalhos em fila, com andamento real",
    summary:
      "Pedido longo responde na hora e você acompanha pelo andamento real, sem travar a conexão.",
    items: [
      "**Trabalhos de imagem** em **/api/ai/image/jobs**: crie, acompanhe e cancele.",
      "**Trabalhos de download** em **/api/download/jobs**: Spotify, SoundCloud, play e download direto.",
      "Andamento real, sem porcentagem nem tempo inventados.",
      "Acompanhar e cancelar não consomem cota; só criar conta uma requisição.",
      "Resultado disponível por 30 minutos; depois, expira.",
      "Fila cheia responde com o tempo de espera real.",
      "Repetir a mesma imagem reaproveita a já gerada.",
      "Playground de imagem acompanha o trabalho na mesma tela."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    dateTime: "2026-12-11",
    version: "2.3.0",
    title: "Áudio mais rápido e imagem em segundos",
    summary:
      "Downloads de áudio bem mais rápidos e imagem pronta na mesma resposta.",
    items: [
      "**Spotify** e **SoundCloud**: áudio bem mais rápido; repetir o link responde na hora.",
      "**Play áudio** e **download direto** mais rápidos, com repetição na hora.",
      "Áudio em MP3 ou M4A, conforme a origem, na mesma qualidade.",
      "**Geração de imagem**: imagem pronta em cerca de cinco segundos, sem marca.",
      "Campos antigos da imagem (**negative_prompt**, **steps**, **r2**, **webhook**) saíram, com erro claro.",
      "Limite gratuito de imagem: uma geração a cada 45 segundos, com a espera avisada."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    dateTime: "2026-12-11",
    version: "2.2.1",
    title: "TikTok, play e Drive corrigidos",
    summary:
      "Arquivos que respondiam sucesso mas não abriam agora entregam de verdade.",
    items: [
      "**TikTok**: vídeo e áudio abrem de verdade, com arquivo completo.",
      "**Play áudio** e **play vídeo** corrigidos, com erro rápido se a origem não responder.",
      "**Download direto** do YouTube na mesma correção.",
      "**Spotify** mais confiável, com segunda forma de achar a faixa.",
      "**Google Drive**: arquivo público baixa; inexistente responde erro.",
      "**Threads** e **Twitter/X** com arquivo completo."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    dateTime: "2026-12-11",
    version: "2.2.0",
    title: "Downloads diretos em seis plataformas",
    summary:
      "Instagram, Facebook, Pinterest, SoundCloud, Spotify e CapCut funcionando direto na Orbit.",
    items: [
      "**Instagram**: vídeo e foto com arquivo hospedado pela Orbit.",
      "**Facebook** e **CapCut**: vídeo direto na plataforma.",
      "**Pinterest**: imagem, GIF e vídeo pela URL do pin.",
      "Busca de pins por termo saiu; use a URL do pin.",
      "**SoundCloud** e **Spotify**: áudio com arquivo hospedado pela Orbit.",
      "Figurinhas com efeito, fonte, duração e quadros no playground.",
      "Documentação corrigida, com exemplos reais nos downloads."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    dateTime: "2026-12-11",
    version: "2.1.0",
    title: "Downloads destravados e cache",
    summary:
      "Downloads que travavam agora respondem em segundos; repetir o pedido responde na hora.",
    items: [
      "**TikTok, Threads, Drive e X**: download em segundos, sem travar.",
      "**Busca de vídeo**: repetir a mesma pesquisa responde na hora.",
      "**Cartões e figurinhas**: repetir os mesmos parâmetros responde na hora.",
      "Resumo de texto longo mais rápido, em partes ao mesmo tempo.",
      "**Geração de imagem** com limites claros de texto e dimensão.",
      "Segurança reforçada no painel, nos planos e nos pagamentos.",
      "Imagens da conta com cache privado e limites de texto nos cartões."
    ]
  },
  {
    date: "10 de novembro de 2026",
    dateTime: "2026-11-10",
    version: "2.0.0",
    title: "IA, downloads e painel completo",
    summary:
      "IA, downloads ampliados, busca no YouTube, planos e consumo no painel.",
    items: [
      "**IA de texto**, **imagem**, **OCR**, **resumo** e **reconhecimento de música** na API.",
      "Downloads de **TikTok, Facebook e SoundCloud**, com carrossel de imagens.",
      "**Busca no YouTube** com vídeos, canais e dados da mídia.",
      "**Play áudio** e **play vídeo** pelo nome da música ou do vídeo.",
      "**Download direto** a partir do link do YouTube.",
      "Planos **Basic** e **Gold** com pagamento pelo Mercado Pago.",
      "Histórico com paginação de 10 ou 50 itens.",
      "Painel com dados, foto de perfil, requisições do dia e endpoints mais usados.",
      "Menu lateral por categorias e documentação com prévia ao vivo do resultado.",
      "Administração e navegação da conta melhoradas."
    ],
    link: {
      label: "Explorar novos recursos",
      href: "/app/doc/image-ai/stable-diffusion"
    }
  },
  {
    date: "5 de novembro de 2026",
    dateTime: "2026-11-05",
    version: "1.4.0",
    title: "Navegação e nova página inicial",
    summary: "Painel mais fácil de navegar e página inicial renovada.",
    items: [
      "Menu lateral mais fácil para encontrar as ferramentas.",
      "**Página de novidades** com a linha do tempo da plataforma.",
      "Página inicial renovada, com recursos, benefícios e perguntas frequentes.",
      "Prévia de imagem na documentação sem consumir requisições do plano.",
      "Cópia rápida da chave direto pelo painel.",
      "Identidade visual oficial da Orbit atualizada."
    ]
  },
  {
    date: "4 de novembro de 2026",
    dateTime: "2026-11-04",
    version: "1.3.0",
    title: "Playground de figurinhas",
    summary: "Personalize e teste figurinhas direto na documentação.",
    items: [
      "Texto, cores de fundo e alinhamento em tempo real.",
      "Prévia atualizada na hora, conforme as opções.",
      "Exemplo de requisição acompanhando o playground.",
      "Figurinha animada gerada com mais desempenho."
    ],
    link: {
      label: "Testar figurinhas",
      href: "/app/doc/stickers/brat"
    }
  },
  {
    date: "3 de novembro de 2026",
    dateTime: "2026-11-03",
    version: "1.2.0",
    title: "Documentação interativa",
    summary:
      "Cada rota com página própria, parâmetros, exemplos e prévia ao vivo.",
    items: [
      "Documentação de cada recurso, com parâmetros e método.",
      "Playground de **cartões** de boas-vindas e despedida.",
      "Exemplos de código prontos para copiar e integrar.",
      "Navegação rápida entre as ferramentas da API."
    ],
    link: {
      label: "Abrir documentação",
      href: "/app/doc/canvas/welcome"
    }
  },
  {
    date: "2 de novembro de 2026",
    dateTime: "2026-11-02",
    version: "1.1.0",
    title: "Painel de controle e navegação",
    summary: "Gerencie a chave, acompanhe o plano e navegue pela plataforma.",
    items: [
      "Painel com chave, limite do plano e canal de suporte.",
      "Menu de perfil e navegação pensada para celular.",
      "Transições suaves entre as páginas."
    ],
    link: {
      label: "Abrir painel",
      href: "/app"
    }
  },
  {
    date: "1 de novembro de 2026",
    dateTime: "2026-11-01",
    version: "1.0.0",
    title: "Lançamento da Orbit API",
    summary:
      "A base da plataforma: conta, chaves e os primeiros endpoints prontos para uso.",
    items: [
      "Entrada com Google e gerenciamento de chaves.",
      "**Downloads** de áudio e vídeo de redes sociais.",
      "**Cartões** e efeitos com imagens personalizadas.",
      "**Figurinhas** estáticas e animadas a partir de texto.",
      "**Transcrição de áudio** e conversão de mídias.",
      "Planos **Free, Basic e Gold** para cada necessidade."
    ]
  }
];

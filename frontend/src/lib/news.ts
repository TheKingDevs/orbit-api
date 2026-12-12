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
    date: "12 de dezembro de 2026",
    version: "2.6.0",
    title: "Jobs em um endpoint só, rotação de chave e saldo que acumula",
    summary:
      "A versão 2.6.0 junta os trabalhos assíncronos em um único endereço, permite revogar uma chave vazada na hora e faz o saldo de requisições acumular na renovação em vez de ser perdido.",
    items: [
      "Endpoint único de trabalhos: POST /api/jobs cria com type 'image' ou 'download' e responde 202 na hora; GET /api/jobs lista os seus trabalhos e GET/DELETE /api/jobs/:id consulta ou cancela qualquer um deles, com estado, posição na fila e tempos reais — sem porcentagem inventada. Os endereços antigos por recurso foram removidos e respondem 410 apontando para o novo.",
      "Só a criação consome 1 requisição: listar, consultar e cancelar não consomem cota, e parâmetro inválido (422) ou fila cheia (429) também não. Os trabalhos pertencem à conta, então sessão e chave veem os mesmos trabalhos.",
      "Rotação de chave de API: no painel, junto da chave exibida, ou por POST /api/user/key/rotate com sessão autenticada e confirmação. A chave anterior para de funcionar imediatamente (a antiga passa a receber 401) e a nova é mostrada uma única vez na resposta. A chave sozinha não consegue rotacionar.",
      "Saldo acumulativo: renovar ou trocar de plano soma o novo ciclo ao saldo que restava — 50 restantes + 1.500 do novo ciclo = 1.550 requisições, validadas ao vivo. Teto de 15.000 créditos, validade própria do saldo e, no plano ilimitado, o saldo fica preservado sem ser consumido.",
      "GET /api/user/balance passa a devolver também requestCredits e creditExpiresAt, com remainingRequests já somando cota diária gratuita e saldo pago quando aplicável. O painel e a página da conta mostram o saldo real, ex.: '1.550 restantes'.",
      "Avatar padrão do cartão de boas-vindas corrigido também em ambiente sem fontes do sistema: a inicial do nome agora usa a fonte que acompanha a plataforma."
    ]
  },
  {
    date: "12 de dezembro de 2026",
    version: "2.5.0",
    title: "Vídeo com som, álbum e preview com mídia real",
    summary:
      "A versão 2.5.0 corrige o que a versão hospedada mostrou na prática: vídeo de Instagram e Facebook saía sem áudio, o preview de Threads, Drive e X mostrava metadados em vez da mídia, e os recursos de envio recusavam o navegador com \"Origem não permitida\".",
    items: [
      "Vídeo do Instagram com som: 200 em ~5,1s, H.264 720×1280 + AAC, arquivo completo verificado. Antes, o arquivo vinha só com vídeo, sem faixa de áudio.",
      "Álbum do Instagram: type=album (e type=image em carrossel) retorna images[] com todas as imagens na ordem e total; carrossel de 9 slides validado com 9 imagens 1080×1350. O preview mostra a grade completa.",
      "Facebook com som e com imagem: vídeo 200 em ~2,8s com faixa AAC verificada; novo type=image devolve a imagem do post (JPEG 1280×1280 validado).",
      "Threads, Google Drive e X com preview de mídia real: vídeo tocável, grade de imagens e prévia do arquivo, em vez do JSON de metadados. Threads ganha type=auto|video|image; X ganha type=auto|video|image e o álbum de 9 fotos que antes voltava vazio agora retorna as 9 imagens com autor e texto reais.",
      "Play pela busca: play_audio devolve só o MP3 do vídeo encontrado (200 em ~16,9s, faixa de 213s) e play_video devolve o MP4 com som em 480p (200 em ~13,5s, 854×480). Antes, o play falhava ou entregava vídeo mudo.",
      "Spotify por link ou pelo nome da música: por link 200 em ~8,7s; por nome (name, query, search ou q) 200 em ~16,1s, com a faixa certa escolhida por duração, título e artista. Antes, demorava e terminava em \"Falha na requisição.\"",
      "Reconhecimento de música por link e por arquivo: 200 em ~2,7s pelo link e ~1,1s pelo arquivo enviado, com título, artista, álbum e capa. Antes, devolvia erro temporário.",
      "\"Origem não permitida\" corrigido em geração de imagem, OCR, conversão para GIF, transcrição e resumo: eram os recursos de envio recusados pelo navegador; geração de imagem 200 em ~4,1s, GIF 200 em ~0,34s, transcrição 200 em ~2,3s e chat de texto 200 em menos de 1s, validados ao vivo.",
      "Cartão de boas-vindas sem foto: avatar padrão com a inicial do nome, sem precisar informar avatarUrl. A rota raiz passa a anunciar também os trabalhos de imagem e de download (POST/GET/DELETE .../jobs)."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    version: "2.4.0",
    title: "Trabalhos em fila com status real",
    summary:
      "A versão 2.4.0 cria trabalhos em fila para a geração de imagem e para os downloads lentos: o pedido responde na hora com um id e o andamento real é consultado por esse id, sem travar a conexão e sem nenhuma informação inventada.",
    items: [
      "POST /api/ai/image/jobs responde 202 em menos de 200ms, mesmo com o gerador ocupado; GET /api/ai/image/jobs/:id mostra o estado real (na fila, em execução, pronto, falhou, cancelado ou expirado), a posição real na fila e os tempos reais de criação, início e término. DELETE cancela o trabalho.",
      "POST /api/download/jobs cria trabalhos para Spotify, SoundCloud, play áudio, play vídeo e download direto do YouTube, com até 3 downloads em paralelo e o mesmo andamento real por id em GET /api/download/jobs/:id.",
      "Sem progresso inventado: nenhuma resposta traz porcentagem ou tempo estimado, só o que realmente aconteceu. Com 10 envios simultâneos de imagem, as posições na fila são de 1 a 10, distintas.",
      "Consultar o andamento e cancelar não consomem cota do plano nem aparecem no histórico de uso: só a criação do trabalho conta 1 requisição, então acompanhar a cada 2 segundos não cobra a cada consulta.",
      "Limites reais da fila: no máximo 2 trabalhos ativos por chave em cada tipo; fila de imagem cheia (10) ou de downloads cheia (20) devolve 429 com o tempo de espera real. O resultado fica disponível por 30 minutos e depois expira; consultar o trabalho de outra chave devolve 404.",
      "Geração de imagem com chave registrada gratuita: com a chave configurada, a geração sai do limite de 1 imagem a cada 45 segundos do nível gratuito; sem ela, vale o nível gratuito com fila.",
      "Mesma imagem, mesma seed: repetir o mesmo pedido (mesmo prompt, modelo, dimensões e seed) reutiliza a imagem já gerada, sem gerar de novo.",
      "O playground de geração de imagem passa a enviar, acompanhar e cancelar o trabalho, mostrando só posição real na fila e segundos decorridos. As rotas síncronas POST /api/ai/image e os downloads diretos continuam funcionando como antes."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    version: "2.3.0",
    title: "Áudios muito mais rápidos e geração de imagem em segundos",
    summary:
      "A versão 2.3.0 deixa os downloads de áudio muito mais rápidos na primeira vez e instantâneos nas repetições do mesmo link. A geração de imagem volta a responder na mesma requisição, em segundos e sem marca.",
    items: [
      "Download de áudio do Spotify: de ~94s para ~16s na primeira vez (faixa de 3m34s, arquivo completo verificado); repetir o mesmo link responde em milissegundos.",
      "Download de áudio do SoundCloud: de ~22s para ~9s na primeira vez (faixa de 3m34s, arquivo completo verificado); repetições respondem em milissegundos.",
      "Play áudio: de ~16s para ~13s na primeira vez; download direto de áudio do YouTube (YTDL) em ~11s. Repetições do mesmo nome ou link respondem em milissegundos.",
      "O áudio pode vir em MP3 ou M4A, conforme a origem, com a mesma qualidade; o player e o botão de baixar já usam o formato real do arquivo.",
      "POST /api/ai/image volta a devolver a imagem pronta na mesma resposta: ~5s na primeira geração (768×704), sem marca no canto da imagem. Antes, a geração travava sem resposta e devolvia 504 após 60s.",
      "Contrato da geração de imagem: prompt, width, height, seed e model (flux ou turbo); os campos antigos negative_prompt, steps, r2 e webhook não existem mais e devolvem erro claro.",
      "Limite do nível gratuito de imagem: 1 geração a cada 45 segundos; ao atingir o limite, a plataforma aguarda a vez ou devolve 429 com o tempo de espera real — uma segunda geração seguida levou ~57s e entregou a imagem ao final."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    version: "2.2.1",
    title: "TikTok, play áudio/vídeo e Google Drive corrigidos",
    summary:
      "A versão 2.2.1 corrige a entrega dos arquivos de TikTok, play áudio/vídeo e YouTube, que respondiam sucesso mas falhavam ao abrir, e valida Threads, Twitter/X e Google Drive ao vivo.",
    items: [
      "Download de vídeo do TikTok em ~3,1s e de áudio em ~2,8s, com os arquivos completos verificados — antes, a resposta era de sucesso, mas o arquivo falhava ao abrir (502).",
      "Play vídeo em ~3,9s e play áudio em ~18s, com arquivos completos verificados, sem depender de chave externa; quando a fonte principal não devolve formatos reproduzíveis, outra fonte gratuita é tentada e, se ela também não responder no prazo, o erro volta rápido (502) em vez de ficar pendurado por minutos.",
      "Download direto do YouTube (YTDL) na mesma correção: vídeo em ~2,3s e áudio em ~17,7s, com os arquivos completos verificados.",
      "Download de áudio do Spotify mais confiável, com uma segunda forma de localizar a faixa quando a primeira não responde: ~62s para uma faixa de 3m34s, arquivo completo verificado. Continua sendo o download mais lento da plataforma.",
      "Download do Google Drive para arquivos públicos em ~2,2s, mesmo quando o serviço externo falha; arquivo inexistente agora devolve erro (502) em vez de sucesso com a falha só na mensagem.",
      "Download do Threads em ~5,1s (vídeo de 37s) e do Twitter/X em ~1,6s (vídeo de 33s), validados ao vivo com os arquivos completos verificados."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    version: "2.2.0",
    title: "Downloads sem chave externa em seis plataformas",
    summary:
      "A versão 2.2.0 remove a dependência de chave externa dos downloads de Instagram, Facebook, SoundCloud, Pinterest, Spotify e CapCut: todos passam a funcionar direto na plataforma, com o arquivo hospedado pela Orbit.",
    items: [
      "Download de vídeo do Instagram em ~3,2s e de foto em ~1,2s, com o arquivo hospedado pela Orbit.",
      "Download de vídeo do Facebook em ~2,8s e de vídeo de template do CapCut em ~0,9s.",
      "Download de imagem, GIF e vídeo do Pinterest por URL do pin, com imagem em ~1,5s. A busca de pins por termo foi descontinuada: a rota devolve 410 orientando a usar a URL do pin.",
      "Download de áudio do SoundCloud em ~18,6s (faixa de 3m34s, arquivo completo verificado) e do Spotify em ~73,6s (faixa de 3m34s, tempo limite de 5 minutos), ambos com o arquivo hospedado pela Orbit.",
      "Playgrounds de figurinhas completos: TTP, ATTP, Brat e Abrat ganham controles de efeito (6 opções), tamanho da fonte, duração e quadros por segundo, e a prévia e o exemplo de código incluem esses parâmetros.",
      "Documentação corrigida: Instagram lista só vídeo e imagem; Brat e Abrat mostram os padrões reais (texto preto sobre fundo branco, alinhado à esquerda); exemplos reais em todos os downloads e páginas novas para a busca do YouTube v2 e para a consulta de status da geração de imagem."
    ]
  },
  {
    date: "11 de dezembro de 2026",
    version: "2.1.0",
    title: "Downloads destravados, cache e plataforma mais segura",
    summary:
      "A versão 2.1.0 destrava os downloads que falhavam por tempo limite, coloca cache em busca, cartões e figurinhas e reforça a segurança da plataforma.",
    items: [
      "Downloads que antes falhavam após 10s agora respondem em segundos: TikTok vídeo ~4,3s, TikTok áudio ~3,4s, TikTok imagens ~1,8s, Threads ~2,2s, Google Drive ~1,0s e Twitter/X ~0,9s.",
      "Busca de vídeo com cache: repetir a mesma pesquisa responde em ~0,002s (antes ~0,7–1,3s); a primeira busca de um termo novo continua em ~0,8–1,5s.",
      "Cartões e figurinhas com cache: repetir os mesmos parâmetros responde em ~0,001–0,003s. Na primeira geração, texto em imagem (TTP) caiu de 0,21s para 0,023s e o cartão de boas-vindas de 0,12s para 0,025s; fundo e avatar do cartão passam a ser buscados em paralelo.",
      "Resumo de texto longo em paralelo, com até 3 partes resumidas ao mesmo tempo, e limites de execuções simultâneas em efeitos, cartões, texto animado e OCR para uma rajada não derrubar as demais rotas.",
      "Validação da geração de imagem com limites claros: prompt até 2000 caracteres, dimensões entre 64 e 2048 e passos entre 1 e 50; valores fora do limite devolvem 422.",
      "Mais segurança: sem chaves padrão embutidas no código, limite de requisições nas rotas de sessão, chave do usuário-alvo fora da URL na alteração de plano, proteção contra autoexclusão da conta responsável e notificações de pagamento fora de ±5 minutos rejeitadas.",
      "Imagens autenticadas (cartões e figurinhas) com cache privado, cabeçalhos de segurança em todas as respostas, limites de texto nos cartões (nome até 100 e títulos até 200 caracteres) e tempo limite de 180s nos downloads de vídeo."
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

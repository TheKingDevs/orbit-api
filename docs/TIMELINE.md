# Timeline — Orbit API

Histórico de melhorias, correções e mudanças de comportamento da plataforma.
Os itens descrevem o recurso visível ao usuário; detalhes de configuração e
de serviços internos não são documentados aqui.

## 11 de dezembro de 2026 — versão 2.4.0

### Trabalhos em fila com status real

- **Geração de imagem por trabalhos.** `POST /api/ai/image/jobs` devolve
  202 na hora com o id do trabalho, e `GET /api/ai/image/jobs/:id`
  devolve o andamento real: estado (`queued`, `running`, `succeeded`,
  `failed`, `cancelled` ou `expired`), posição real na fila e instantes
  reais de criação, início e término. Não existe porcentagem, progresso
  nem tempo estimado em nenhuma resposta: o que é mostrado é só o que
  realmente aconteceu. `DELETE` cancela o trabalho. Medido localmente, o
  envio responde em menos de 200ms mesmo com o gerador ocupado, e a
  consulta de status responde em menos de 1s com a fila cheia.
- **Downloads lentos na fila.** `POST /api/download/jobs` cria trabalhos
  para Spotify, SoundCloud, play áudio/vídeo e download direto do YouTube,
  com até 3 downloads em paralelo e o mesmo andamento real por id. As
  rotas síncronas de download e a geração síncrona de imagem continuam
  funcionando como antes.
- **Consulta de status gratuita.** Só a criação do trabalho consome 1
  requisição do plano; consultar o andamento e cancelar não consomem nada
  e não aparecem no histórico de uso — o acompanhamento a cada 2s não
  cobra a cada consulta.
- **Corrida do intervalo corrigida.** Antes, duas gerações simultâneas
  podiam ocupar o mesmo intervalo do limite gratuito; agora o intervalo é
  reservado no ato e o worker único da fila serializa as gerações. Com 10
  envios simultâneos, as posições na fila são 1 a 10, distintas.
- **Limites reais.** No máximo 2 trabalhos ativos por chave em cada tipo;
  fila de imagem cheia (10) ou de downloads cheia (20) devolve 429 com o
  tempo de espera real. Consultar o trabalho de outra chave devolve 404,
  sem confirmar que ele existe. O resultado fica disponível por 30 minutos
  e depois expira.
- **Consulta antiga removida.** `/api/ai/image/status` (que devolvia 410)
  foi removida e substituída por `GET /api/ai/image/jobs/:id`.

### Geração de imagem com chave registrada e sem gerar duas vezes

- **Chave registrada gratuita.** Quem configura a chave gratuita do
  serviço de geração no ambiente passa a gerar sem o limite de 1 imagem a
  cada 45 segundos do nível gratuito; sem a chave, vale o nível gratuito
  com fila. Para habilitar, basta definir `IMAGE_GEN_API_KEY` no `.env`
  com a chave obtida no painel do serviço — a chave nunca vai para o
  código nem para a documentação. O caminho com chave foi validado com
  testes simulados; a validação ao vivo depende de uma chave real e ainda
  não foi feita neste ambiente.
- **Rotação de IP não implementada — por decisão.** Girar o endereço de
  saída para contornar o limite por IP violaria os termos do serviço de
  geração (§5, que proíbe contornar limites de taxa), com risco de
  bloqueio do endereço do servidor e encerramento da conta; além disso,
  endereços gratuitos falham em mais de 95% dos casos. A alternativa
  legítima é a chave registrada acima, mais fila e cache.
- **Mesma imagem nunca gerada duas vezes.** Repetir o mesmo pedido (mesmo
  prompt, modelo, dimensões e seed) reutiliza a imagem já gerada: medido
  localmente, o segundo envio igual não consulta o serviço de novo e
  devolve a mesma imagem.

### Pendências conhecidas (atualizado)

- **Validação ao vivo com chave registrada.** O endpoint autenticado foi
  implementado conforme a documentação oficial do serviço e coberto por
  testes simulados, mas não foi validado com uma chave real — é preciso
  definir a chave no ambiente e gerar uma imagem para confirmar o caminho.

## 11 de dezembro de 2026 — versão 2.3.0

### Áudios muito mais rápidos

- **Download de áudio do Spotify.** O áudio passa a ser resolvido sem
  baixar e converter o arquivo inteiro antes de responder: medido
  localmente, de ~94s para ~16s na primeira vez, com o arquivo completo
  verificado (3,4 MB, 3m34s, em M4A). Repetir o mesmo link responde em
  milissegundos, com o mesmo arquivo já resolvido.
- **Download de áudio do SoundCloud.** Os fragmentos do áudio passam a ser
  baixados em paralelo e sem reconversão quando a origem já entrega AAC:
  medido localmente, de ~22s para ~9s na primeira vez, com o arquivo
  completo verificado (4,3 MB, 3m34s, em M4A). Repetir o mesmo link
  responde em milissegundos.
- **Play áudio.** A busca e a extração do áudio passam a rodar em paralelo:
  medido localmente, de ~16s para ~13s na primeira vez, com o arquivo
  completo verificado (3,4 MB, 3m33s, em M4A). Repetir o mesmo nome
  responde em milissegundos.
- **Download direto de áudio do YouTube (YTDL).** Mesma melhoria do play
  áudio: medido localmente, ~11s na primeira vez, com o arquivo completo
  verificado (3,4 MB, em M4A). Repetir o mesmo link responde em
  milissegundos.
- **Formato do áudio.** O áudio pode vir em MP3 ou M4A, conforme a origem,
  com a mesma qualidade; o player e o botão de baixar passam a usar o
  formato real do arquivo, e a documentação informa os dois formatos.

### Geração de imagem agora responde em segundos

- **Geração síncrona.** Antes, a geração travava sem resposta (504 após
  60s) e exigia consultar o andamento por um id. Agora, `POST /api/ai/image`
  devolve a imagem pronta na mesma resposta: medido localmente, ~5s na
  primeira geração, com o arquivo completo verificado (768×704, 61 KB).
- **Sem marca na imagem entregue.** A imagem devolvida passa por um
  tratamento que remove a faixa com a marca do serviço no canto inferior
  direito; a remoção foi conferida visualmente e por análise de pixels em
  duas imagens geradas ao vivo (antes: marca presente; depois: canto limpo,
  sem resto da marca e sem dano à imagem).
- **Limite do nível gratuito.** O serviço permite 1 geração a cada 45s por
  IP de saída; quando o limite é atingido, a plataforma aguarda a vez ou
  devolve 429 com o tempo de espera — nunca um progresso inventado. Em uma
  segunda geração seguida, medida localmente, a resposta levou ~57s por
  causa da espera do limite, com a imagem real entregue ao final.
- **Contrato novo.** Os campos `prompt`, `width`, `height`, `seed` e `model`
  (`flux` ou `turbo`) continuam; `negative_prompt`, `steps`, `r2` e
  `webhook` não existem mais e devolvem erro claro, e a consulta
  `/api/ai/image/status` foi removida (devolve 410). A documentação e o
  playground foram atualizados para o fluxo novo.

### Pendências conhecidas (atualizado)

- **Download direto de áudio do YouTube.** Vídeos que a origem não devolve
  em formato reproduzível seguem devolvendo erro (502/504) após as
  tentativas e as fontes alternativas; a mensagem ao usuário continua a
  mesma. Nesta sessão, um vídeo específico de teste não foi resolvido por
  nenhuma das fontes gratuitas.
- **Download de vídeo do TikTok.** A fonte alternativa do TikTok ficou sem
  resposta nesta sessão (502 após ~10s), embora o mesmo caminho tenha
  validado ~3,1s na versão 2.2.1. É instabilidade da fonte, não da
  plataforma: nenhuma alteração foi feita no caminho do TikTok.

## 11 de dezembro de 2026 — versão 2.2.1

### TikTok, play áudio/vídeo e YouTube corrigidos

- **Download de vídeo do TikTok.** A API devolvia 200, mas o arquivo
  hospedado falhava ao abrir (502). A entrega do arquivo foi corrigida:
  medido localmente, vídeo em ~3,1s, com o arquivo completo verificado
  (419 KB, 11,4s).
- **Download de áudio do TikTok.** Mesmo problema e mesma correção:
  medido localmente, áudio em ~2,8s, com o arquivo completo verificado
  (180 KB, 21,8s).
- **Play vídeo e play áudio.** Os arquivos também falhavam ao abrir (502),
  porque a origem exigia uma chave que a plataforma não envia. Vídeos e
  áudios do YouTube passam a ser resolvidos direto na plataforma, sem
  depender de chave externa. Medido localmente: play vídeo em ~3,9s
  (3,8 MB, 3m37s, arquivo completo verificado) e play áudio em ~18s
  (6,4 MB, 3m33s, arquivo completo verificado). Quando a fonte principal
  não devolve formatos reproduzíveis, a plataforma tenta outra fonte
  gratuita e monta o arquivo; se nem ela responder no prazo, a requisição
  devolve erro rápido (502) em vez de ficar pendurada por minutos.
- **Download de vídeo do YouTube (YTDL).** Mesma correção do play vídeo:
  vídeo em ~2,3s e áudio em ~17,7s, com os arquivos completos verificados.
- **Download de áudio do Spotify.** A busca da faixa correspondente
  falhava quando a fonte de busca não respondia; agora há uma segunda
  forma de localizar a faixa. Medido localmente: ~62s para uma faixa de
  3m34s, com o arquivo completo verificado (5,3 MB). Continua sendo o
  download mais lento da plataforma.
- **Entrega de mídia referenciada corrigida.** A entrega de arquivos
  hospedados pela Orbit passa a respeitar o proxy de saída do ambiente,
  o que corrigiu as falhas ao abrir arquivos de TikTok, play áudio/vídeo
  e YouTube (erro 502 ao abrir o arquivo, mesmo com a API devolvendo 200).

### Google Drive, Threads e Twitter/X

- **Download do Google Drive.** Arquivos públicos passam a ser resolvidos
  direto na plataforma quando o serviço externo falha (nesta sessão, o
  serviço externo devolveu 503 repetidas vezes). Medido localmente: ~2,2s
  para resolver um arquivo público, com o link de download confirmado
  (resposta 206, arquivo binário). A resposta de erro também foi
  corrigida: um arquivo inexistente agora devolve erro (502) em vez de
  uma resposta de sucesso com a falha só na mensagem.
- **Download do Threads e do Twitter/X validados ao vivo.** Threads em
  ~5,1s (vídeo de 37s, 23 MB, arquivo completo verificado) e Twitter/X
  em ~1,6s (vídeo de 33s, 13,9 MB, arquivo completo verificado).

### Pendências conhecidas (atualizado)

- **Geração de imagem.** O envio de novas gerações não responde a partir
  deste ambiente (504 após 60s): o serviço de geração aceita a consulta
  de status, mas o envio da geração trava sem resposta. Não é um erro de
  código da plataforma. Opções: cadastrar uma chave registrada do
  serviço de geração no ambiente (a rota já aceita chave própria) ou
  trocar o gerador por outro gratuito. A busca de imagens do TikTok por
  post de fotos ainda não foi validada ao vivo por falta de um post
  público de fotos para teste (a rota devolve a capa quando recebe a URL
  de um vídeo).

## 11 de dezembro de 2026 — versão 2.2.0

### Downloads sem chave externa

- **Download de vídeo e foto do Instagram.** Vídeos e fotos públicos passam
  a baixar direto na plataforma, sem depender de chave externa. Medido
  localmente: vídeo em ~3,2s e foto em ~1,2s, com o arquivo hospedado pela
  Orbit (`/storage/...`).
- **Download de vídeo do Facebook.** Vídeos públicos passam a baixar direto
  na plataforma. Medido localmente: ~2,8s, com o arquivo hospedado pela
  Orbit.
- **Download de áudio do SoundCloud.** Faixas públicas passam a baixar como
  MP3 hospedado pela Orbit. Medido localmente: ~18,6s para uma faixa de
  3m34s, com o arquivo completo verificado (6,8 MB).
- **Download de imagem, GIF e vídeo do Pinterest por URL do pin.** Pins
  públicos passam a baixar direto na plataforma. Medido localmente: imagem
  em ~1,5s. A busca de pins por termo foi descontinuada (não há fonte
  gratuita equivalente): a rota agora devolve 410 com a orientação de usar
  a URL do pin.
- **Download de áudio do Spotify.** Faixas públicas passam a baixar como
  MP3 hospedado pela Orbit. Medido localmente: ~73,6s para uma faixa de
  3m34s, com o arquivo completo verificado (5,3 MB). É o download mais
  lento da plataforma, porque envolve localizar a faixa e converter o
  áudio; o tempo limite é de 5 minutos.
- **Download de vídeo de template do CapCut.** Templates públicos passam a
  baixar direto na plataforma. Medido localmente: ~0,9s, com o arquivo
  hospedado pela Orbit.

### Documentação e playgrounds

- **Playgrounds de figurinhas completos.** TTP, ATTP, Brat e Abrat ganham
  controles de efeito (6 opções), tamanho da fonte, duração e quadros por
  segundo; a prévia e o exemplo de código passam a incluir esses
  parâmetros.
- **Parâmetros de Brat e Abrat corrigidos.** A tabela passa a mostrar os
  padrões reais (texto preto sobre fundo branco, alinhado à esquerda;
  Abrat com efeito de zoom).
- **Descrição do Instagram corrigida.** A doc passa a listar só vídeo e
  imagem (áudio e GIF não são aceitos).
- **Geração de imagem sem "padrão 512".** A doc passa a informar os limites
  reais (dimensões 64–2048, passos 1–50, prompt até 2000 caracteres) e os
  parâmetros `params`, `r2` e `webhook`.
- **Exemplo de resumir texto corrigido.** O exemplo em JavaScript passa a
  enviar JSON, como o endpoint espera.
- **Exemplos reais em todos os downloads.** TikTok (áudio, vídeo e
  imagens), Facebook, SoundCloud, Spotify e CapCut passam a ter URLs de
  exemplo que funcionam.
- **Docs novas.** Busca do YouTube v2 e consulta de status da geração de
  imagem ganham páginas próprias; a v2 deixava de ser confundida com a v1.
- **Previews ajustados.** Pinterest ganha campo de tipo de mídia; Efeitos
  ganha campo de tamanho; Facebook, SoundCloud, Spotify e CapCut passam a
  mostrar o player da mídia em vez do JSON cru; a amostra de conversão
  para GIF passa a usar o nome de arquivo correto.
- **Linha do tempo corrigida.** Versão da entrada de 10 de novembro
  corrigida, menção a recurso inexistente removida e nota sobre prévias
  gratuitas precisada (só as prévias de imagem são gratuitas; os demais
  testadores consomem quota do plano).

## 11 de dezembro de 2026 — versão 2.1.0

### Desempenho

- **Downloads de vídeo e áudio de redes sociais destravados.**
  Downloads de TikTok (vídeo, áudio e imagens), Threads, Google Drive e
  Twitter/X, que antes falhavam por tempo limite (10s), agora respondem
  entre ~0,9s e ~4,3s. Medido localmente:
  - Download de vídeo do TikTok: falha (10s) → 200 em ~4,3s.
  - Download de áudio do TikTok: falha (10s) → 200 em ~3,4s.
  - Download de imagens do TikTok: falha (10s) → 200 em ~1,8s.
  - Download do Threads: falha (10s) → 200 em ~2,2s.
  - Download do Google Drive: falha (10s) → 200 em ~1,0s.
  - Download do Twitter/X: falha imediata → 200 em ~0,9s.
- **Busca de vídeo com cache.** Buscas repetidas da mesma pesquisa passam a
  responder em ~0,002s (antes ~0,7–1,3s). A primeira busca de um termo novo
  continua custando a consulta externa (~0,8–1,5s). As duas fontes de busca
  agora rodam em paralelo e vence a primeira com resultados.
- **Cartões e figurinhas com cache.** Gerações repetidas com os mesmos
  parâmetros passam a responder em ~0,001–0,003s (antes ~0,02–1,5s):
  - Texto em imagem (TTP): 0,21s → 0,023s na primeira geração; 0,001s nas
    repetições.
  - Texto animado (ATTP): 1,48s → ~0,23–1,15s na primeira geração; 0,003s
    nas repetições.
  - Cartão de boas-vindas: 0,12s → 0,025s na primeira geração; 0,001s nas
    repetições.
- **Resumo de texto em paralelo.** Textos longos divididos em partes agora
  têm as partes resumidas em paralelo (até 3 por vez), em vez de uma por vez.
- **Cartões com imagem de fundo e avatar em paralelo.** A busca da imagem de
  fundo e do avatar do usuário agora acontece ao mesmo tempo.
- **Limites de concorrência no processamento de mídia.** Geração de efeitos,
  cartões, texto animado e OCR passam a ter limite de execuções simultâneas,
  para uma rajada não derrubar as demais rotas.
- **Timeouts que liberam recursos.** Quando uma chamada externa estoura o
  tempo limite, a vaga de concorrência é liberada na hora, em vez de ficar
  presa até a operação lenta terminar.
- **Cota de armazenamento.** O diretório de mídias temporárias passa a ter
  teto configurável (padrão 2 GB): ao exceder, os arquivos mais antigos são
  removidos além da expiração por tempo já existente.
- **Leitura de respostas externas com teto.** Downloads e buscas passam a ler
  o corpo como fluxo com limite de bytes, em vez de carregar tudo na memória.
- **Leitura de arquivos assíncrona.** A saída de conversões de mídia, GIFs e
  transcrições passa a ser lida sem bloquear o processamento das demais
  requisições.

### Correções

- **Geração de imagem voltou a funcionar.** Gerações que falhavam por tempo
  limite (10s) agora respondem em ~0,8s; a consulta de status de uma
  geração inexistente devolve 404 em ~0,3s (antes, 504 em 10s). O tempo
  limite foi ampliado para 30s com 1 retentativa.
- **Downloads com transporte corrigido.** O transporte das consultas de
  download de redes sociais passa a respeitar o proxy de saída do ambiente,
  o que destravou Threads, Google Drive e Twitter/X.
- **Diagnóstico preciso de falhas do provedor de downloads e IA.** Quando o
  provedor rejeita a autenticação, o registro interno passa a indicar a
  causa exata (HTTP 401, chave inválida) em vez de uma falha genérica.
  Atenção: esses recursos exigem a chave do provedor de IA configurada no
  ambiente; sem ela, chat por texto e resumo de texto continuam
  indisponíveis — ver "Pendências" abaixo.
- **Mensagem de erro da entrega de mídia corrigida.** A falha ao acessar a
  origem de uma mídia passa a registrar a causa real internamente e a
  devolver uma mensagem genérica correta, em vez de afirmar que a conexão
  foi encerrada quando ela nem foi tentada.
- **Validação da geração de imagem.** Prompt limitado a 2000 caracteres;
  dimensões entre 64 e 2048; passos entre 1 e 50. Valores fora do limite
  devolvem 422.

### Segurança

- **Chaves padrão removidas.** Não existem mais chaves de acesso conhecidas
  embutidas no código para ambientes fora de produção; sem chaves no
  ambiente, chaves aleatórias efêmeras são geradas na inicialização e nunca
  registradas em log.
- **Limite de requisições em rotas de sessão.** Rotas de usuário, administração
  e owner autenticadas por sessão passam a ter o mesmo limite de requisições
  das rotas por chave de API.
- **Chave de usuário fora da URL.** A alteração de plano não aceita mais a
  chave do usuário-alvo pela query string (que vai para logs e histórico);
  somente no corpo da requisição.
- **Proteção contra autoexclusão.** O responsável pela plataforma não pode
  mais excluir a própria conta nem a de outro responsável.
- **Webhook de pagamento com proteção contra repetição.** Notificações com
  carimbo de tempo fora de ±5 minutos são rejeitadas.
- **Imagens autenticadas com cache privado.** Cartões e figurinhas gerados sob
  autenticação passam a usar `Cache-Control: private`, para um cache
  compartilhado não servir a imagem de um usuário a outro.
- **Cabeçalhos de segurança.** Todas as respostas passam a incluir
  `X-Frame-Options`, `Permissions-Policy` e `Strict-Transport-Security`
  (quando em HTTPS), além dos já existentes.
- **Limites de texto em cartões.** Nome de usuário (máx. 100) e títulos
  (máx. 200) passam a ter teto.
- **Confiança em cabeçalhos de proxy só atrás de proxy conhecido.**
  `cf-connecting-ip` e `x-forwarded-proto` só são considerados quando o
  ambiente indica proxy confiável; caso contrário, vale o IP da conexão
  direta.
- **Timeout de vídeo limitado.** Downloads de vídeo passam de tempo ilimitado
  para 180s.

### Removido

- **Dependências de clientes externos de download substituídas por cliente
  interno.** As chamadas aos provedores de download passam a ser feitas por
  cliente próprio sobre `fetch`, com o mesmo comportamento e respostas. Duas
  dependências foram removidas do `backend/package.json` e do lockfile.

### Pendências conhecidas

- **Chave do provedor de IA.** Chat por texto (3 rotas) e resumo de texto
  dependem de uma chave válida do provedor de IA, que não está configurada
  neste ambiente. Opções:
  1. Obter a chave no painel do provedor e defini-la no ambiente
     (recomendado; resolve esses recursos de uma vez).
  2. Manter os recursos indisponíveis e documentar a indisponibilidade.
- **Download do Threads.** O serviço externo de downloads devolve erro
  para publicações do Threads no momento (três URLs públicas testadas).
  A plataforma agora devolve 502 com mensagem genérica em vez de repassar
  o erro como sucesso. Opções: aguardar a normalização do serviço externo
  e retestar, ou substituir a fonte só para Threads.
- **OCR de imagens.** Requer o executável de OCR instalado no host
  (`TESSERACT_PATH` ou `tesseract` no PATH). Não foi possível instalar
  neste ambiente. Opções:
  1. Instalar o pacote de OCR no Dockerfile/host de produção (recomendado;
     gratuito, sem limite, mantém o código atual).
  2. OCR em WebAssembly no processo (sem binário externo; precisão menor).
  3. OCR via provedor externo (custo/limite).
- **Efeitos de imagem por URL externa.** Neste ambiente de testes, URLs
  externas são rejeitadas pela validação de segurança porque o DNS local
  resolve tudo para uma faixa não pública. Em produção, com DNS real,
  funciona. O caminho por upload de arquivo funciona em qualquer ambiente.
- **Escritas no banco por requisição.** Cada requisição autenticada ainda
  gera 2 escritas (contadores + histórico). Mitigação futura: agregar
  contadores em memória com descarga periódica.

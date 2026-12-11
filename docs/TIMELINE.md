# Timeline — Orbit API

Histórico de melhorias, correções e mudanças de comportamento da plataforma.
Os itens descrevem o recurso visível ao usuário; detalhes de configuração e
de serviços internos não são documentados aqui.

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
  Atenção: esses recursos exigem a chave do provedor configurada (ver
  `PROVIDER_API_KEY` no `backend/.env.example`); sem ela, downloads de
  Instagram, Facebook, SoundCloud e Pinterest via provedor, chat por texto e
  resumo de texto continuam indisponíveis — ver "Pendências" abaixo.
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

- **Chave do provedor de downloads e IA.** Downloads de Instagram, Facebook,
  SoundCloud e Pinterest via provedor, chat por texto (3 rotas) e resumo de
  texto dependem de uma chave válida do provedor, que não está configurada
  neste ambiente. Opções:
  1. Obter a chave no painel do provedor e definir `PROVIDER_API_KEY` no
     ambiente (recomendado; resolve todos esses recursos de uma vez).
  2. Substituir o provedor por outra fonte gratuita e sem limite (exige
     integração e revalidação; muda qualidade e latência).
  3. Manter os recursos indisponíveis e documentar a indisponibilidade.
- **Download do Spotify.** O provedor secundário devolve erro de proteção
  anti-robô até por outros caminhos; não é corrigível por ajuste de
  transporte. Opções: fonte alternativa só para Spotify, ou aceitar a
  indisponibilidade e documentar.
- **OCR de imagens.** Requer o executável de OCR instalado no host
  (`TESSERACT_PATH` ou `tesseract` no PATH). Não foi possível instalar
  neste ambiente. Opções:
  1. Instalar o pacote de OCR no Dockerfile/host de produção (recomendado;
     gratuito, sem limite, mantém o código atual).
  2. OCR em WebAssembly no processo (sem binário externo; precisão menor).
  3. OCR via provedor externo (custo/limite).
- **Entrega de mídia referenciada.** Arquivos de áudio/vídeo são entregues
  buscando a origem a cada acesso; neste ambiente de testes a origem não é
  alcançável por DNS. Em produção, com DNS real, a entrega funciona. Opção
  futura: persistir o arquivo no momento do download para entrega local.
- **Efeitos de imagem por URL externa.** Neste ambiente de testes, URLs
  externas são rejeitadas pela validação de segurança porque o DNS local
  resolve tudo para uma faixa não pública. Em produção, com DNS real,
  funciona. O caminho por upload de arquivo funciona em qualquer ambiente.
- **Escritas no banco por requisição.** Cada requisição autenticada ainda
  gera 2 escritas (contadores + histórico). Mitigação futura: agregar
  contadores em memória com descarga periódica.

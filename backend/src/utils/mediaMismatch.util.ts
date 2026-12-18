import { WarningError } from '@errors/index';

export type ActualMediaKind = 'image' | 'video' | 'gif' | 'audio' | 'album';

const KIND_LABEL: Record<ActualMediaKind, string> = {
  image: 'uma imagem',
  video: 'um vídeo',
  gif: 'um gif',
  audio: 'um áudio',
  album: 'um álbum'
};

/**
 * Erro de tipo incompatível: a publicação existe, mas a mídia dela não é
 * do tipo pedido. Resposta simples e direta (422), dizendo o que a
 * publicação é e qual parâmetro usar, em vez de erro genérico de serviço.
 * `hint` substitui a orientação padrão quando o recurso não usa `type`
 * (ex.: endpoint dedicado de imagens).
 */
export function mediaTypeMismatch(actual: ActualMediaKind, hint?: string): WarningError {
  const guidance = hint ?? `Use type=${actual}.`;
  return new WarningError(`Esta publicação é ${KIND_LABEL[actual]}. ${guidance}`, 422);
}

/** Link de reel/vídeo do Instagram: a publicação é vídeo, mesmo que só a capa responda. */
export function isInstagramVideoUrl(url: string): boolean {
  // O link copiado do aplicativo pode trazer o usuário antes do tipo
  // (instagram.com/usuario/reel/codigo).
  return /instagram\.com\/(?:[A-Za-z0-9._]+\/)?(?:reel|reels|tv)\//i.test(url);
}

/** Verdadeiro quando o erro já é o de tipo incompatível (não tentar fallback). */
export function isMediaTypeMismatch(error: unknown): boolean {
  return error instanceof WarningError && error.statusCode === 422;
}

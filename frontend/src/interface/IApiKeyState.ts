export interface ApiKeyState {
  apiKey: string | null;
  loading: boolean;
  error: boolean;
  /** Rotaciona a chave no servidor e atualiza estado e cache. Retorna a nova chave. */
  rotateApiKey: () => Promise<string>;
}

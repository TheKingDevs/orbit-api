import { CSRF_COOKIE } from "@constants";
import { clearQueryCache, invalidateQueryPrefix } from "./queryCache";
import { clearSessionSnapshot } from "./sessionSnapshot";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

 type UnauthorizedHandler = () => void;
type SuspensionHandler = (error: ApiError) => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;
let suspensionHandler: SuspensionHandler | null = null;

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** Execução que pode ter consumido cota: o saldo real é relido do servidor. */
export const QUOTA_CHANGED_EVENT = "orbit:quota-may-have-changed";

function mayConsumeQuota(path: string, method: string): boolean {
  if (!path.startsWith("/api/")) return false;
  // Sessão, saldo e histórico não consomem; consultar/listar/cancelar
  // trabalho também não. Prévia gratuita idem.
  if (path.startsWith("/api/auth/") || path.startsWith("/api/user/")) return false;
  if (path.includes("preview=docs")) return false;
  if (path.startsWith("/api/jobs") && method !== "POST") return false;
  return true;
}

function notifyQuotaMayHaveChanged(path: string, method: string): void {
  if (typeof window === "undefined" || !mayConsumeQuota(path, method)) return;
  // O uso em cache (5s) não pode mostrar o contador de antes da
  // execução quando a pessoa abre a conta logo em seguida.
  invalidateQueryPrefix("usage:");
  window.dispatchEvent(new Event(QUOTA_CHANGED_EVENT));
}

/**
 * Trabalho que terminou pode ter estornado a cota (resposta em
 * cache): consultar o estado final também relê o saldo, para o
 * painel não mostrar o número de antes da conclusão.
 */
function notifyJobSettled(path: string, method: string, payload: unknown): void {
  if (typeof window === "undefined" || method !== "GET") return;
  if (!/^\/api\/jobs\/[^/]+$/.test(path.split("?")[0])) return;
  const status = (payload as { job?: { status?: unknown } } | null)?.job?.status;
  if (
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "expired"
  ) {
    invalidateQueryPrefix("usage:");
    window.dispatchEvent(new Event(QUOTA_CHANGED_EVENT));
  }
}

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

export function setSuspensionHandler(handler: SuspensionHandler | null): void {
  suspensionHandler = handler;
}

function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;

  for (const part of document.cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;

    const key = part.slice(0, separator).trim();
    if (key !== name) continue;

    return decodeURIComponent(part.slice(separator + 1).trim());
  }

  return null;
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);

  if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  if (UNSAFE_METHODS.has(method)) {
    const csrfToken = readCookie(CSRF_COOKIE);
    if (csrfToken) headers.set("X-CSRF-Token", csrfToken);
  }

  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store"
    });
  } catch (fetchError) {
    // Mesmo sem resposta, o servidor pode ter consumido: relê o saldo.
    notifyQuotaMayHaveChanged(path, method);
    throw fetchError;
  }
  notifyQuotaMayHaveChanged(path, method);

  if (response.status === 401) {
    clearSessionSnapshot();
    clearQueryCache();
    unauthorizedHandler?.();
    throw new ApiError("Sessão expirada. Faça login novamente.", 401);
  }

  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.includes("application/json")) {
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new ApiError(errorText || "Não foi possível concluir. Tente novamente.", response.status);
    }

    const blob = await response.blob();
    const blobUrl = URL.createObjectURL(blob);
    return { blobUrl, contentType, size: blob.size } as T;
  }

  const payload = await response.json().catch(() => null);
  if (response.ok) notifyJobSettled(path, method, payload);

  if (!response.ok) {
    const error = new ApiError(
      payload?.message ?? "Não foi possível concluir. Tente novamente.",
      response.status,
      payload?.code
    );
    if (path !== "/api/auth/session" && (error.code === "AccountSuspended" || error.code === "PermanentSuspension")) suspensionHandler?.(error);
    throw error;
  }

  return payload as T;
}

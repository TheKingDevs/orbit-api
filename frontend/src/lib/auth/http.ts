import { CSRF_COOKIE } from "@constants";
import { clearQueryCache } from "./queryCache";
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

  const response = await fetch(path, {
    ...init,
    method,
    headers,
    credentials: "same-origin",
    cache: "no-store"
  });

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

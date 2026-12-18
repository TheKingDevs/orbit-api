"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from "react";
import { useRouter } from "next/navigation";
import { ApiError, QUOTA_CHANGED_EVENT, setSuspensionHandler, setUnauthorizedHandler } from "./http";
import { clearQueryCache } from "./queryCache";
import { fetchSession, performLogout, startGoogleLogin } from "./session";
import {
  clearSessionSnapshot,
  readSessionSnapshot,
  subscribeSessionSnapshot,
  writeSessionSnapshot
} from "./sessionSnapshot";
import type { AuthUser } from "@interface";

type AuthStatus = "loading" | "authenticated" | "unauthenticated" | "suspended";

interface AuthState {
  status: AuthStatus;
  user: AuthUser | null;
  suspensionReason: string | null;
}

interface AuthContextValue extends AuthState {
  login: () => void;
  logout: () => Promise<void>;
  clearSuspensionNotice: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: "loading", user: null, suspensionReason: null });
  const router = useRouter();
  const snapshotUser = useSyncExternalStore(
    subscribeSessionSnapshot,
    readSessionSnapshot,
    () => null
  );

  // Saldo real relido do servidor ao voltar para a página/foco e
  // depois de execução que consome cota. Sem isso o dashboard ficava
  // congelado no número da abertura (ex.: 100/100 após a liberação
  // diária). Nenhum número é estimado aqui: só o que o servidor diz.
  const statusRef = useRef<AuthStatus>("loading");
  const refreshingRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const refreshTimerRef = useRef<number | null>(null);
  // Só a leitura de sessão mais recente pode aplicar o resultado:
  // resposta antiga chegando depois da nova faria o contador cair
  // para o número de antes da execução.
  const sessionSeqRef = useRef(0);
  const applySessionUser = useCallback((user: AuthUser, seq: number) => {
    if (seq !== sessionSeqRef.current) return;
    writeSessionSnapshot(user);
    setState({ status: "authenticated", user, suspensionReason: null });
  }, []);
  const refreshSessionRef = useRef<(() => void) | null>(null);
  const refreshSession = useCallback(() => {
    if (statusRef.current !== "authenticated") return;
    if (refreshingRef.current) {
      // Execução durante uma releitura não é descartada: relê de
      // novo ao terminar, para o contador não ficar para trás.
      refreshQueuedRef.current = true;
      return;
    }
    refreshingRef.current = true;
    const seq = ++sessionSeqRef.current;
    fetchSession()
      .then(({ user }) => applySessionUser(user, seq))
      .catch(() => {
        // Falha passageira mantém o último saldo real conhecido.
      })
      .finally(() => {
        refreshingRef.current = false;
        if (refreshQueuedRef.current) {
          refreshQueuedRef.current = false;
          refreshSessionRef.current?.();
        }
      });
  }, [applySessionUser]);
  useEffect(() => {
    refreshSessionRef.current = refreshSession;
  }, [refreshSession]);
  useEffect(() => {
    statusRef.current = state.status;
  }, [state.status]);
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshSession();
    };
    const onQuota = () => {
      // Agrupa execuções seguidas numa releitura só.
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = window.setTimeout(refreshSession, 600);
    };
    window.addEventListener("focus", refreshSession);
    window.addEventListener("pageshow", refreshSession);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(QUOTA_CHANGED_EVENT, onQuota);
    return () => {
      window.removeEventListener("focus", refreshSession);
      window.removeEventListener("pageshow", refreshSession);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(QUOTA_CHANGED_EVENT, onQuota);
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, [refreshSession]);

  useEffect(() => {
    let active = true;
    const snapshot = readSessionSnapshot();

    setUnauthorizedHandler(() => {
      clearSessionSnapshot();
      clearQueryCache();
      if (active) setState({ status: "unauthenticated", user: null, suspensionReason: null });
    });
    setSuspensionHandler((error) => {
      clearSessionSnapshot();
      clearQueryCache();
      if (!active) return;
      const seq = ++sessionSeqRef.current;
      void fetchSession()
        .then(({ user }) => {
          if (active) applySessionUser(user, seq);
        })
        .catch((sessionError: unknown) => {
          if (sessionError instanceof ApiError && sessionError.code === "PermanentSuspension") {
            sessionStorage.setItem("orbit-permanent-suspension", sessionError.message);
            setState({ status: "suspended", user: null, suspensionReason: sessionError.message });
            router.replace("/");
          } else if (error.code === "PermanentSuspension") {
            sessionStorage.setItem("orbit-permanent-suspension", error.message);
            setState({ status: "suspended", user: null, suspensionReason: error.message });
            router.replace("/");
          }
        });
    });

    const initialSeq = ++sessionSeqRef.current;
    fetchSession()
      .then(({ user }) => {
        if (active && initialSeq === sessionSeqRef.current) {
          sessionStorage.removeItem("orbit-permanent-suspension");
          applySessionUser(user, initialSeq);
        }
      })
      .catch((error: unknown) => {
        if (!active || initialSeq !== sessionSeqRef.current) return;
        if (error instanceof ApiError && error.code === "PermanentSuspension") {
          clearSessionSnapshot();
          clearQueryCache();
          sessionStorage.setItem("orbit-permanent-suspension", error.message);
          setState({ status: "suspended", user: null, suspensionReason: error.message });
          router.replace("/");
          return;
        }
        if (error instanceof ApiError && error.status === 401) {
          clearSessionSnapshot();
          clearQueryCache();
          setState({ status: "unauthenticated", user: null, suspensionReason: null });
          return;
        }
        // Falha de rede/servidor não encerra a sessão: mantém o snapshot
        // disponível e deixa a próxima navegação revalidar novamente.
        if (snapshot) return;
        const persistedReason = sessionStorage.getItem("orbit-permanent-suspension");
        if (persistedReason) {
          setState({ status: "suspended", user: null, suspensionReason: persistedReason });
          router.replace("/");
          return;
        }
        setState({ status: "unauthenticated", user: null, suspensionReason: null });
      });

    return () => {
      active = false;
      setUnauthorizedHandler(null);
      setSuspensionHandler(null);
    };
  }, [router, applySessionUser]);

  const login = useCallback(() => {
    sessionSeqRef.current += 1;
    sessionStorage.removeItem("orbit-permanent-suspension");
    clearSessionSnapshot();
    clearQueryCache();
    startGoogleLogin();
  }, []);

  const clearSuspensionNotice = useCallback(() => {
    sessionStorage.removeItem("orbit-permanent-suspension");
    clearSessionSnapshot();
    clearQueryCache();
    setState({ status: "unauthenticated", user: null, suspensionReason: null });
  }, []);

  const logout = useCallback(async () => {
    sessionSeqRef.current += 1;
    try {
      await performLogout();
    } catch {
      // A sessão local é descartada mesmo que o backend esteja indisponível.
    }

    sessionStorage.removeItem("orbit-permanent-suspension");
    clearSessionSnapshot();
    clearQueryCache();
    setState({ status: "unauthenticated", user: null, suspensionReason: null });
    router.replace("/login");
  }, [router]);

  const value = useMemo<AuthContextValue>(() => {
    // O snapshot desta aba permite renderizar o painel antes da revalidação,
    // sem divergir da hidratação SSR (no servidor ele é sempre nulo).
    const effectiveState: AuthState =
      state.status === "loading" && snapshotUser
        ? { status: "authenticated", user: snapshotUser, suspensionReason: null }
        : state;

    return { ...effectiveState, login, logout, clearSuspensionNotice };
  }, [state, snapshotUser, login, logout, clearSuspensionNotice]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);

  if (!context) {
    throw new Error("useAuth deve ser usado dentro de AuthProvider.");
  }

  return context;
}

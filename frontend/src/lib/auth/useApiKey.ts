"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "./http";
import { fetchQuery, peekQuery, setQuery } from "./queryCache";
import { KeyResponse, RotateKeyResponse, ApiKeyState } from "@interface";

const API_KEY_CACHE_TTL_MS = 60_000;
const API_KEY_CACHE_KEY = "user:api-key";

export function useApiKey(): ApiKeyState {
  const [apiKey, setApiKey] = useState<string | null>(
    () => peekQuery<KeyResponse>(API_KEY_CACHE_KEY, API_KEY_CACHE_TTL_MS)?.data.apiKey ?? null
  );
  const [loading, setLoading] = useState(
    () => !peekQuery<KeyResponse>(API_KEY_CACHE_KEY, API_KEY_CACHE_TTL_MS)
  );
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;

    fetchQuery<KeyResponse>(
      API_KEY_CACHE_KEY,
      () => apiFetch<KeyResponse>("/api/user/key"),
      API_KEY_CACHE_TTL_MS
    )
      .then((data) => {
        if (!active) return;

        setApiKey(data.apiKey);
        setError(false);
      })
      .catch(() => {
        if (active) setError(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const rotateApiKey = useCallback(async (): Promise<string> => {
    // Somente sessão (cookies + CSRF via apiFetch); a chave nunca vai na URL.
    const data = await apiFetch<RotateKeyResponse>("/api/user/key/rotate", {
      method: "POST",
      body: JSON.stringify({ confirm: true })
    });

    setQuery<KeyResponse>(API_KEY_CACHE_KEY, {
      success: true,
      apiKey: data.apiKey
    });
    setApiKey(data.apiKey);
    setError(false);
    setLoading(false);
    return data.apiKey;
  }, []);

  return { apiKey, loading, error, rotateApiKey };
}

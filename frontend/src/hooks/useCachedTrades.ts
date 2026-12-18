"use client";

/**
 * Stale-while-revalidate hook for the trades list.
 *
 * Behaviour
 * ─────────
 * 1. On mount (or refetch): read cache immediately → return to UI.
 * 2. If online: fetch fresh data in background → write to cache → re-render.
 * 3. If offline: serve cached data with `isStale` flag; UI shows staleness badge.
 * 4. `cachedAt` is exposed so the UI can display "Last updated N minutes ago".
 *
 * The returned `refetch` is intentionally not async in the component sense —
 * callers do not need to await it; state updates trigger re-renders.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useOffline } from "./useOffline";
import { useAuth } from "./useAuth";
import { api, ApiError } from "@/lib/api";
import {
  cacheRead,
  cacheWrite,
  cacheInvalidate,
} from "@/lib/offlineCache";
import type { TradeListResponse } from "@/lib/api/types";

const DOMAIN = "trades_list" as const;

export interface TradesListParams {
  status?: string;
  page?: number;
  limit?: number;
}

export interface UseCachedTradesResult {
  data: TradeListResponse | null;
  isLoading: boolean;
  isStale: boolean;
  /** ISO timestamp of the last successful cache write, or null. */
  cachedAt: number | null;
  error: string | null;
  refetch: () => void;
  /** Invalidates cache and triggers a fresh fetch. */
  invalidateAndRefetch: () => void;
}

function paramsKey(params?: TradesListParams): string {
  return JSON.stringify({
    status: params?.status ?? "",
    page: params?.page ?? 1,
    limit: params?.limit ?? 20,
  });
}

export function useCachedTrades(
  params?: TradesListParams,
): UseCachedTradesResult {
  const { isOffline } = useOffline();
  const { token, isAuthenticated } = useAuth();

  const cacheKey = paramsKey(params);

  // Keep the latest params in a ref so effects/callbacks don't depend on the
  // caller's object identity (which changes every render).
  const paramsRef = useRef(params);
  paramsRef.current = params;

  // Deterministic SSR-safe defaults — cache is hydrated inside an effect so
  // server HTML and client hydration always match.
  const [data, setData] = useState<TradeListResponse | null>(null);
  const [isStale, setIsStale] = useState(false);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Abort in-flight requests when params change or the hook unmounts.
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  const fetchFresh = useCallback(async () => {
    if (!isAuthenticated || !token || isOffline) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setError(null);

    try {
      const fresh = await api.trades.list(token, paramsRef.current, {
        signal: controller.signal,
      });
      if (seq !== requestSeqRef.current) return;
      cacheWrite(DOMAIN, cacheKey, fresh);
      setData(fresh);
      setIsStale(false);
      setCachedAt(Date.now());
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      if (err instanceof Error && err.name === "AbortError") return;
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Failed to load trades";
      setError(msg);
    } finally {
      if (seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [isAuthenticated, token, isOffline, cacheKey]);

  // Hydrate from cache on mount and whenever params change.
  useEffect(() => {
    const read = cacheRead<TradeListResponse>(DOMAIN, cacheKey);
    if (read.entry) {
      setData(read.entry.data);
      setIsStale(read.isStale);
      setCachedAt(read.entry.cachedAt);
      setIsLoading(false);
    } else {
      setData(null);
      setIsStale(false);
      setCachedAt(null);
      setIsLoading(true);
    }
  }, [cacheKey]);

  // Trigger background revalidation when online.
  useEffect(() => {
    if (!isOffline && isAuthenticated && token) {
      void fetchFresh();
    }
  }, [isOffline, isAuthenticated, token, fetchFresh]);

  // Abort any in-flight request on unmount.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const refetch = useCallback(() => {
    void fetchFresh();
  }, [fetchFresh]);

  const invalidateAndRefetch = useCallback(() => {
    cacheInvalidate(DOMAIN, cacheKey);
    setData(null);
    setIsLoading(true);
    setIsStale(false);
    setCachedAt(null);
    void fetchFresh();
  }, [fetchFresh, cacheKey]);

  return { data, isLoading, isStale, cachedAt, error, refetch, invalidateAndRefetch };
}

"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  CANONICAL_GENRES,
  DEFAULT_CATEGORIES,
  setCategoryRegistry,
  setGenreRegistry,
  type CategoryDef,
} from "@/lib/categories";

export type GenreDef = { id: string; name: string };
type Taxonomy = { categories: CategoryDef[]; genres: GenreDef[] };

type Ctx = Taxonomy & { loaded: boolean; refresh: () => Promise<void> };

const DEFAULTS: Taxonomy = {
  categories: DEFAULT_CATEGORIES,
  genres: CANONICAL_GENRES.map((name, i) => ({ id: `g${i + 1}`, name })),
};

const TaxonomyContext = createContext<Ctx>({ ...DEFAULTS, loaded: false, refresh: async () => {} });

/** Кеш в памяти модуля: не дёргаем /api/taxonomy при каждом монтировании и focus. */
const TTL_MS = 10 * 60_000; // 10 минут
let cache: Taxonomy | null = null;
let cacheAt = 0;
let inflight: Promise<Taxonomy | null> | null = null;

async function fetchTaxonomy(force = false): Promise<Taxonomy | null> {
  if (!force && cache && Date.now() - cacheAt < TTL_MS) return cache;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await fetch("/api/taxonomy", { cache: "no-store" });
      if (!res.ok) return cache;
      const json = (await res.json()) as Taxonomy;
      if (!Array.isArray(json.categories) || !Array.isArray(json.genres)) return cache;
      cache = { categories: json.categories, genres: json.genres };
      cacheAt = Date.now();
      setCategoryRegistry(json.categories);
      setGenreRegistry(json.genres.map((g) => g.name));
      return cache;
    } catch {
      return cache;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/**
 * Категории и жанры, которыми управляет администратор. Загружаются с сервера и обновляют общий реестр
 * (lib/categories.ts), поэтому подписи категорий и названия жанров на сайте всегда актуальны.
 * Пока данные не пришли, действуют значения по умолчанию.
 * Повторные запросы сведены: кеш 10 мин, один inflight, visibility только при протухшем кеше.
 */
export function TaxonomyProvider({ children }: { children: ReactNode }) {
  const [tax, setTax] = useState<Taxonomy>(cache ?? DEFAULTS);
  const [loaded, setLoaded] = useState(!!cache);

  const apply = useCallback((next: Taxonomy | null) => {
    if (!next) {
      setLoaded(true);
      return;
    }
    setTax(next);
    setLoaded(true);
  }, []);

  const refresh = useCallback(async () => {
    apply(await fetchTaxonomy(true));
  }, [apply]);

  useEffect(() => {
    void fetchTaxonomy(false).then(apply);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      // только если кеш протух — иначе лишний запрос не делаем
      if (!cache || Date.now() - cacheAt >= TTL_MS) void fetchTaxonomy(false).then(apply);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [apply]);

  const value = useMemo(() => ({ ...tax, loaded, refresh }), [tax, loaded, refresh]);
  return <TaxonomyContext.Provider value={value}>{children}</TaxonomyContext.Provider>;
}

export const useTaxonomy = () => useContext(TaxonomyContext);

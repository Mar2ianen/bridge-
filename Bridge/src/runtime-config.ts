export interface RuntimeConfig {
  parser: {
    stripMaxPromo: boolean;
    maxPromoLinePatterns: string[];
    maxPromoUrlPatterns: string[];
  };
  render: {
    fluxerAppendMaxPromo: boolean;
    fluxerMaxPromoText: string;
  };
  router: {
    ignoreAnyHashtag: boolean;
    ignoredHashtags: string[];
  };
}

const state: RuntimeConfig = {
  parser: {
    stripMaxPromo: true,
    maxPromoLinePatterns: [
      "(?:^|\\n)\\s*(?:\\S+\\s+)?не\\s*теряем\\s*связь[^\\n]*(?:\\n|$)",
      "(?:^|\\n)\\s*мой\\s*канал\\s*в\\s*max[^\\n]*(?:\\n|$)"
    ],
    maxPromoUrlPatterns: ["https?://(?:www\\.)?max\\.ru/ned0news/?"]
  },
  render: {
    fluxerAppendMaxPromo: true,
    fluxerMaxPromoText: "Не теряем связь — мой канал в MAX: https://max.ru/ned0news"
  },
  router: {
    ignoreAnyHashtag: false,
    ignoredHashtags: []
  }
};

const normalizeBool = (raw: string): boolean | null => {
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on", "y", "да"].includes(v)) return true;
  if (["0", "false", "no", "off", "n", "нет"].includes(v)) return false;
  return null;
};

const normalizeHashtag = (tag: string): string => tag.trim().replace(/^#+/, "").toLowerCase();

export const getRuntimeConfig = (): RuntimeConfig => state;

export const setRuntimeConfigValue = (key: string, value: string): { ok: boolean; error?: string } => {
  if (key === "parser.strip_max_promo") {
    const parsed = normalizeBool(value);
    if (parsed === null) return { ok: false, error: "ожидаю boolean" };
    state.parser.stripMaxPromo = parsed;
    return { ok: true };
  }
  if (key === "render.fluxer_append_max_promo") {
    const parsed = normalizeBool(value);
    if (parsed === null) return { ok: false, error: "ожидаю boolean" };
    state.render.fluxerAppendMaxPromo = parsed;
    return { ok: true };
  }
  if (key === "render.fluxer_max_promo_text") {
    const next = value.trim();
    if (!next) return { ok: false, error: "текст не может быть пустым" };
    state.render.fluxerMaxPromoText = next;
    return { ok: true };
  }
  if (key === "router.ignore_any_hashtag") {
    const parsed = normalizeBool(value);
    if (parsed === null) return { ok: false, error: "ожидаю boolean" };
    state.router.ignoreAnyHashtag = parsed;
    return { ok: true };
  }
  if (key === "router.ignored_hashtags") {
    const next = value
      .split(",")
      .map(normalizeHashtag)
      .filter(Boolean);
    state.router.ignoredHashtags = Array.from(new Set(next));
    return { ok: true };
  }
  return { ok: false, error: "неизвестный ключ" };
};

export const addIgnoredHashtag = (tag: string): string[] => {
  const normalized = normalizeHashtag(tag);
  if (!normalized) return state.router.ignoredHashtags;
  if (!state.router.ignoredHashtags.includes(normalized)) {
    state.router.ignoredHashtags.push(normalized);
  }
  return state.router.ignoredHashtags;
};

export const removeIgnoredHashtag = (tag: string): string[] => {
  const normalized = normalizeHashtag(tag);
  state.router.ignoredHashtags = state.router.ignoredHashtags.filter((v) => v !== normalized);
  return state.router.ignoredHashtags;
};

export const getRuntimeConfigSnapshot = (): Record<string, string> => ({
  "parser.strip_max_promo": String(state.parser.stripMaxPromo),
  "render.fluxer_append_max_promo": String(state.render.fluxerAppendMaxPromo),
  "render.fluxer_max_promo_text": state.render.fluxerMaxPromoText,
  "router.ignore_any_hashtag": String(state.router.ignoreAnyHashtag),
  "router.ignored_hashtags": state.router.ignoredHashtags.join(",")
});

export const applyStoredRuntimeSettings = (entries: Record<string, string>): void => {
  for (const [key, value] of Object.entries(entries)) {
    setRuntimeConfigValue(key, value);
  }
};

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PrimitivePost } from "../types.js";
import { getRuntimeConfig } from "../runtime-config.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const emojiJsonPathDist = path.resolve(__dirname, "../config/telegram-custom-emojis.json");
const emojiJsonPathSrc = path.resolve(process.cwd(), "src/config/telegram-custom-emojis.json");
const emojiJsonPath = fs.existsSync(emojiJsonPathDist) ? emojiJsonPathDist : emojiJsonPathSrc;
const emojiMap = JSON.parse(fs.readFileSync(emojiJsonPath, "utf-8")) as Record<string, string>;

const idToEmojiLabel = new Map<string, string>(
  Object.entries(emojiMap).map(([label, id]) => [id, label])
);

export const normalizeUrl = (url: string): string => {
  const trimmed = url.trim();
  let fixed = trimmed;

  fixed = fixed.replace(
    /^https?:\/\/max\.ru\/https?:\/\/max\.ru\/?/i,
    "https://max.ru/"
  );
  fixed = fixed.replace(/^https?:\/\/max\.ru\/max\.ru\/?/i, "https://max.ru/");

  return fixed;
};

export const resolveEmojiLabelFromToken = (token: string): string => {
  if (token.startsWith("tg:")) {
    const id = token.slice(3);
    const label = idToEmojiLabel.get(id);
    return label ?? "";
  }
  return "";
};

const slugify = (value: string, fallback: string, index: number): string => {
  let slug = value
    .toLowerCase()
    .replace(/[()]/g, " ")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!slug) slug = `${fallback}_${index + 1}`;
  if (slug.length < 2) slug = `${slug}_x`;
  if (slug.length > 32) slug = slug.slice(0, 32);
  return slug;
};

export const buildFluxerEmojiNameByTelegramId = (): Map<string, string> => {
  const result = new Map<string, string>();
  const usedNames = new Set<string>();
  const entries = Object.entries(emojiMap);

  for (let i = 0; i < entries.length; i += 1) {
    const [label, tgId] = entries[i];
    let name = slugify(label, "emoji", i);
    let bump = 2;
    while (usedNames.has(name)) {
      const next = `${name}_${bump}`;
      name = next.length > 32 ? next.slice(0, 32) : next;
      bump += 1;
    }
    usedNames.add(name);
    result.set(tgId, name);
  }
  return result;
};

export const renderPrimitiveText = (post: PrimitivePost): string => {
  let text = post.plainText || post.rawText || "";
  const hasLinkMarkers = text.includes("~L[");

  text = text.replace(/~E\[([^\]]+)\]/g, (_, token: string) => {
    const label = resolveEmojiLabelFromToken(token);
    return label ? `${label} ` : "";
  });
  text = text.replace(
    /~L\[(\d+)\|([^|]+)\|([^\]]+)\]/g,
    (_, _idx: string, visibleText: string, url: string) =>
      `${visibleText} (${normalizeUrl(url)})`
  );

  text = text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!hasLinkMarkers && post.links.length > 0) {
    const unique = new Set<string>();
    const linkBlock = post.links
      .map((l) => {
        const line = `- ${l.text}: ${normalizeUrl(l.url)}`;
        if (unique.has(line)) return null;
        unique.add(line);
        return line;
      })
      .filter((line): line is string => line !== null)
      .join("\n");
    if (linkBlock) {
      text += `${text ? "\n\n" : ""}${linkBlock}`;
    }
  }

  return text;
};

export const renderPrimitiveTextForFluxer = (
  post: PrimitivePost,
  emojiRenderer?: (token: string) => string
): string => {
  let text = post.plainText || post.rawText || "";
  const hasLinkMarkers = text.includes("~L[");

  text = text.replace(/~E\[([^\]]+)\]/g, (_, token: string) => {
    if (emojiRenderer) return emojiRenderer(token);
    const label = resolveEmojiLabelFromToken(token);
    return label ? `${label} ` : "";
  });

  text = text.replace(
    /~L\[(\d+)\|([^|]+)\|([^\]]+)\]/g,
    (_, _idx: string, visibleText: string, url: string) =>
      `[${visibleText}](${normalizeUrl(url)})`
  );

  text = text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!hasLinkMarkers && post.links.length > 0) {
    const unique = new Set<string>();
    const block = post.links
      .map((l) => {
        const line = `- [${l.text}](${normalizeUrl(l.url)})`;
        if (unique.has(line)) return null;
        unique.add(line);
        return line;
      })
      .filter((line): line is string => line !== null)
      .join("\n");
    if (block) text += `${text ? "\n\n" : ""}${block}`;
  }

  const cfg = getRuntimeConfig();
  if (cfg.render.fluxerAppendMaxPromo && cfg.render.fluxerMaxPromoText.trim()) {
    const promo = cfg.render.fluxerMaxPromoText.trim();
    if (!text.includes(promo)) {
      text += `${text ? "\n\n" : ""}${promo}`;
    }
  }

  return text;
};

import type { MessageEntity } from "telegraf/types";
import type { PrimitiveEmoji, PrimitiveLink } from "../types.js";
import { makeEmojiMarker, makeLinkMarker } from "./markers.js";
import { getRuntimeConfig } from "../runtime-config.js";

interface ParseResult {
  plainText: string;
  links: PrimitiveLink[];
  emojis: PrimitiveEmoji[];
}

const sliceByUtf16 = (text: string, offset: number, length: number): string => text.slice(offset, offset + length);

const compileRegex = (value: string, flags: string): RegExp | null => {
  try {
    return new RegExp(value, flags);
  } catch {
    return null;
  }
};

export const stripMaxPromoFromText = (text: string): string => {
  const cfg = getRuntimeConfig();
  if (!cfg.parser.stripMaxPromo) return text;
  let out = text;
  for (const pattern of cfg.parser.maxPromoLinePatterns) {
    const re = compileRegex(pattern, "giu");
    if (!re) continue;
    out = out.replace(re, "\n");
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
};

export function parseTelegramText(text: string, entities: MessageEntity[] | undefined): ParseResult {
  if (!entities?.length) {
    return { plainText: stripMaxPromoFromText(text), links: [], emojis: [] };
  }

  const sorted = [...entities].sort((a, b) => a.offset - b.offset);
  const links: PrimitiveLink[] = [];
  const emojis: PrimitiveEmoji[] = [];

  let result = "";
  let pos = 0;
  let linkIdx = 1;

  for (const entity of sorted) {
    if (entity.offset > pos) {
      result += text.slice(pos, entity.offset);
    }

    const value = sliceByUtf16(text, entity.offset, entity.length);

    if (entity.type === "text_link" && "url" in entity) {
      const marker = makeLinkMarker(linkIdx, value, entity.url);
      links.push({ text: value, url: entity.url, marker });
      result += marker;
      linkIdx += 1;
    } else if (entity.type === "url") {
      const marker = makeLinkMarker(linkIdx, value, value);
      links.push({ text: value, url: value, marker });
      result += marker;
      linkIdx += 1;
    } else if (entity.type === "custom_emoji" && "custom_emoji_id" in entity) {
      const label = `tg:${entity.custom_emoji_id}`;
      const marker = makeEmojiMarker(label);
      emojis.push({ label, sourceId: entity.custom_emoji_id, marker });
      result += marker;
    } else {
      result += value;
    }

    pos = entity.offset + entity.length;
  }

  if (pos < text.length) {
    result += text.slice(pos);
  }

  const plainText = stripMaxPromoFromText(result);
  const cfg = getRuntimeConfig();
  const linkPatterns = cfg.parser.maxPromoUrlPatterns
    .map((p) => compileRegex(p, "iu"))
    .filter((v): v is RegExp => v !== null);
  const filteredLinks = links.filter((l) => !linkPatterns.some((re) => re.test(l.url)));

  return { plainText, links: filteredLinks, emojis };
}

import type { PrimitivePost } from "../types.js";
import { normalizeUrl } from "./render.js";

type TgEntity = {
  type: "text_link" | "custom_emoji";
  offset: number;
  length: number;
  url?: string;
  custom_emoji_id?: string;
};

export interface TelegramRenderedMessage {
  text: string;
  entities: TgEntity[];
}

interface RenderOptions {
  fallbackEmojiByCustomId?: Map<string, string>;
  fallbackLabelByCustomId?: Map<string, string>;
  customEmojiMode?: "entities" | "label" | "glyph";
}

const placeholderFor = (customEmojiId: string, options?: RenderOptions): string => {
  return options?.fallbackEmojiByCustomId?.get(customEmojiId) ?? "🙂";
};

const labelFor = (customEmojiId: string, options?: RenderOptions): string => {
  return options?.fallbackLabelByCustomId?.get(customEmojiId) ?? "emoji";
};

export const renderTelegramFromPrimitive = (
  post: PrimitivePost,
  options?: RenderOptions
): TelegramRenderedMessage => {
  const source = post.plainText || post.rawText || "";
  const entities: TgEntity[] = [];
  let text = "";
  let cursor = 0;

  const markerRegex = /~E\[([^\]]+)\]|~L\[(\d+)\|([^|]+)\|([^\]]+)\]/g;
  let match: RegExpExecArray | null;

  while ((match = markerRegex.exec(source)) !== null) {
    text += source.slice(cursor, match.index);

    if (match[1]) {
      const token = match[1];
      if (token.startsWith("tg:")) {
        const customEmojiId = token.slice(3);
        const mode = options?.customEmojiMode ?? "entities";
        if (mode === "label") {
          text += `${labelFor(customEmojiId, options)} `;
        } else {
          const glyph = placeholderFor(customEmojiId, options);
          const offset = text.length;
          text += glyph;
          if (mode === "entities") {
            entities.push({
              type: "custom_emoji",
              offset,
              length: glyph.length,
              custom_emoji_id: customEmojiId
            });
          }
        }
      }
    } else {
      const visibleText = match[3] ?? "";
      const rawUrl = match[4] ?? "";
      const offset = text.length;
      text += visibleText;
      entities.push({
        type: "text_link",
        offset,
        length: visibleText.length,
        url: normalizeUrl(rawUrl)
      });
    }

    cursor = markerRegex.lastIndex;
  }

  text += source.slice(cursor);

  return { text, entities };
};

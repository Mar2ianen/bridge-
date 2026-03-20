import type { PrimitivePost } from "../types.js";

const VK_MAX_TEXT = 16384;

export interface VkRenderedMessage {
  text: string;
}

const dedupeAdjacentWords = (text: string): string => {
  let out = text;
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(/(^|[\s(\["'«„])([A-Za-zА-Яа-я0-9_+#.-]{2,})\s+\2(?=$|[\s),.!?:;\]"'»”])/gmu, "$1$2");
    if (next === out) break;
    out = next;
  }
  return out;
};

export const renderVkFromPrimitive = (post: PrimitivePost): VkRenderedMessage => {
  let text = post.plainText || post.rawText || "";

  text = text.replace(/~E\[[^\]]+\]/g, "");

  text = text.replace(/~L\[(\d+)\|([^|]+)\|([^\]]+)\]/g, (_m, _idx: string, visibleText: string, _url: string) => {
    const value = visibleText.trim();
    if (!value) return "";
    if (/^https?:\/\//i.test(value)) return "";
    return value;
  });

  text = text.replace(/https?:\/\/\S+/g, "");

  text = dedupeAdjacentWords(text)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (text.length > VK_MAX_TEXT) {
    text = `${text.slice(0, VK_MAX_TEXT - 1)}…`;
  }

  return { text };
};

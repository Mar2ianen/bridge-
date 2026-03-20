import type { PrimitivePost } from "../types.js";
import { renderPrimitiveText } from "./render.js";

const MAX_MAX_TEXT = 4000;

export interface MaxRenderedMessage {
  text: string;
}

export const renderMaxFromPrimitive = (post: PrimitivePost): MaxRenderedMessage => {
  let text = renderPrimitiveText(post)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (text.length > MAX_MAX_TEXT) {
    text = `${text.slice(0, MAX_MAX_TEXT - 1)}…`;
  }

  return { text };
};

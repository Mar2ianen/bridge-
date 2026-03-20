export const makeLinkMarker = (index: number, text: string, url: string): string =>
  `~L[${index}|${text}|${url}]`;

export const makeEmojiMarker = (label: string): string => `~E[${label}]`;

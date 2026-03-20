export type Platform = "telegram" | "fluxer" | "vk" | "max";

export type BridgeEventType = "message.new" | "message.edit" | "message.delete";

export interface PrimitiveLink {
  url: string;
  text: string;
  marker: string;
}

export interface PrimitiveEmoji {
  label: string;
  sourceId?: string;
  marker: string;
}

export interface PrimitiveMedia {
  kind: "photo" | "video" | "audio" | "file";
  sourceFileId?: string;
  sourceUrl?: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface PrimitivePost {
  platform: Platform;
  channelId: string;
  messageId: string;
  authorId?: string;
  authorName?: string;
  rawText: string;
  plainText: string;
  links: PrimitiveLink[];
  emojis: PrimitiveEmoji[];
  media: PrimitiveMedia[];
  createdAt?: string;
  updatedAt?: string;
}

export interface BridgeEvent {
  key: string;
  type: BridgeEventType;
  platform: Platform;
  channelId: string;
  messageId: string;
  actorId?: string;
  post?: PrimitivePost;
}

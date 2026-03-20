import { config } from "../config.js";
import { renderMaxFromPrimitive } from "../normalizer/render-max.js";
import type { BridgeEvent, PrimitiveLink, PrimitiveMedia, PrimitivePost } from "../types.js";
import { isPositiveSnowflake, isSafeMaxId } from "../utils/validation.js";

type EventHandler = (event: BridgeEvent) => Promise<void>;

export class MaxAdapter {
  private pollTimer: NodeJS.Timeout | null = null;
  private pollPrimed = false;
  private seenMessages = new Map<string, string>();
  private emitEvent: EventHandler | null = null;
  private requestChain: Promise<void> = Promise.resolve();
  private nextRequestAt = 0;

  async start(onEvent: EventHandler): Promise<void> {
    this.emitEvent = onEvent;
    if (!config.maxEnabled) return;
    if (!config.maxBotToken) {
      console.warn("[max] MAX_ENABLED=true but MAX_BOT_TOKEN is missing, adapter is idle.");
      return;
    }
    this.startPolling();
  }

  async stop(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
  }

  async publishFromPrimitive(post: PrimitivePost, channelId: string): Promise<{ channelId: string; messageId: string }> {
    this.assertEnabled();
    if (!this.isValidChannelId(channelId)) {
      throw new Error(`[max] invalid channel id: ${channelId}`);
    }
    const payload = renderMaxFromPrimitive(post);
    const message = await this.apiRequest<any>("POST", `/channels/${channelId}/messages`, {
      text: payload.text,
      disable_link_preview: true
    });
    return { channelId: String(message.channel_id ?? channelId), messageId: String(message.id) };
  }

  async editMessage(channelId: string, messageId: string, post: PrimitivePost): Promise<void> {
    this.assertEnabled();
    if (!this.isValidChannelId(channelId) || !this.isValidMessageId(messageId)) {
      throw new Error(`[max] invalid ids for edit: channel=${channelId} message=${messageId}`);
    }
    const payload = renderMaxFromPrimitive(post);
    await this.apiRequest("PATCH", `/channels/${channelId}/messages/${messageId}`, {
      text: payload.text,
      disable_link_preview: true
    });
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    this.assertEnabled();
    if (!this.isValidChannelId(channelId) || !this.isValidMessageId(messageId)) {
      throw new Error(`[max] invalid ids for delete: channel=${channelId} message=${messageId}`);
    }
    await this.apiRequest("DELETE", `/channels/${channelId}/messages/${messageId}`);
  }

  private startPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);

    const tick = async () => {
      if (!this.emitEvent) return;
      const channels = new Set<string>(config.maxAllowedChannelIds);
      if (channels.size === 0) return;

      for (const channelId of channels) {
        if (!this.isValidChannelId(channelId)) {
          console.warn(`[max] skip invalid channel id in MAX_ALLOWED_CHANNEL_IDS: ${channelId}`);
          continue;
        }
        try {
          const messages = await this.apiRequest<any[]>(
            "GET",
            `/channels/${channelId}/messages?limit=20`
          );
          const ordered = [...messages].reverse();
          for (const msg of ordered) {
            const id = String(msg?.id ?? "");
            if (!id) continue;
            const signature = this.messageSignature(msg);
            const known = this.seenMessages.get(id);

            if (!known) {
              this.rememberSignature(id, signature);
              if (!this.pollPrimed) continue;
              const evt = this.toBridgeEvent("message.new", msg);
              if (evt) await this.emitEvent(evt);
              continue;
            }

            if (known !== signature) {
              this.rememberSignature(id, signature);
              const evt = this.toBridgeEvent("message.edit", msg);
              if (evt) await this.emitEvent(evt);
            }
          }
        } catch (error) {
          console.error("[max] polling failed:", error);
        }
      }
    };

    const init = async () => {
      await tick();
      this.pollPrimed = true;
      this.pollTimer = setInterval(() => {
        void tick();
      }, 6000);
    };
    void init();
  }

  private toBridgeEvent(type: BridgeEvent["type"], msg: any): BridgeEvent | null {
    const channelId = String(msg?.channel_id ?? "");
    const messageId = String(msg?.id ?? "");
    if (!channelId || !messageId) return null;

    const parsed = this.parseMaxText(String(msg?.text ?? msg?.content ?? ""));
    const post: PrimitivePost = {
      platform: "max",
      channelId,
      messageId,
      authorId: msg?.author?.id ? String(msg.author.id) : undefined,
      rawText: String(msg?.text ?? msg?.content ?? ""),
      plainText: parsed.plainText,
      links: parsed.links,
      emojis: [],
      media: this.parseMaxMedia(msg?.attachments),
      createdAt: msg?.created_at ? new Date(msg.created_at).toISOString() : undefined,
      updatedAt: msg?.edited_at ? new Date(msg.edited_at).toISOString() : undefined
    };

    return {
      key: `max:${type}:${channelId}:${messageId}:${msg?.edited_at ?? msg?.created_at ?? 0}`,
      type,
      platform: "max",
      channelId,
      messageId,
      actorId: msg?.author?.id ? String(msg.author.id) : undefined,
      post
    };
  }

  private parseMaxText(text: string): { plainText: string; links: PrimitiveLink[] } {
    let plainText = text || "";
    const links: PrimitiveLink[] = [];
    let idx = 1;

    plainText = plainText.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (_m, label: string, url: string) => {
        const marker = `~L[${idx}|${label}|${url}]`;
        links.push({ text: label, url, marker });
        idx += 1;
        return marker;
      }
    );

    plainText = plainText.replace(/https?:\/\/[^\s)]+/g, (url) => {
      const marker = `~L[${idx}|${url}|${url}]`;
      links.push({ text: url, url, marker });
      idx += 1;
      return marker;
    });

    return { plainText, links };
  }

  private parseMaxMedia(attachments: any): PrimitiveMedia[] {
    if (!Array.isArray(attachments)) return [];
    const out: PrimitiveMedia[] = [];

    for (const a of attachments) {
      const url = typeof a?.url === "string" ? a.url : undefined;
      if (!url) continue;
      const mime = typeof a?.content_type === "string" ? a.content_type : undefined;
      let kind: PrimitiveMedia["kind"] = "file";
      if (mime?.startsWith("image/")) kind = "photo";
      else if (mime?.startsWith("video/")) kind = "video";
      else if (mime?.startsWith("audio/")) kind = "audio";

      out.push({
        kind,
        sourceUrl: url,
        sourceFileId: url,
        filename: typeof a?.filename === "string" ? a.filename : undefined,
        mimeType: mime,
        sizeBytes: typeof a?.size === "number" ? a.size : undefined
      });
    }

    return out;
  }

  private messageSignature(msg: any): string {
    const text = String(msg?.text ?? msg?.content ?? "");
    const edited = String(msg?.edited_at ?? "");
    const media = JSON.stringify(this.parseMaxMedia(msg?.attachments));
    return `${text}\n#edited:${edited}\n#media:${media}`;
  }

  private rememberSignature(messageId: string, signature: string): void {
    this.seenMessages.set(messageId, signature);
    const max = 20000;
    if (this.seenMessages.size <= max) return;
    const extra = this.seenMessages.size - max;
    const keys = this.seenMessages.keys();
    for (let i = 0; i < extra; i += 1) {
      const next = keys.next();
      if (next.done) break;
      this.seenMessages.delete(next.value);
    }
  }

  private assertEnabled(): void {
    if (!config.maxEnabled || !config.maxBotToken) {
      throw new Error("[max] adapter is not configured yet");
    }
  }

  private async apiRequest<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    return this.enqueueRequest(async () => {
      const res = await fetch(`${config.maxApiBase}${path}`, {
        method,
        headers: {
          Authorization: `Bot ${config.maxBotToken}`,
          "Content-Type": "application/json"
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`[max] API ${method} ${path} failed: ${res.status} ${text}`);
      }
      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    });
  }

  private async enqueueRequest<T>(fn: () => Promise<T>): Promise<T> {
    let resolveLock: (() => void) | undefined;
    const lock = new Promise<void>((resolve) => {
      resolveLock = resolve;
    });
    const prev = this.requestChain;
    this.requestChain = prev.then(() => lock).catch(() => lock);
    await prev;
    try {
      const now = Date.now();
      const minIntervalMs = 120;
      const waitMs = Math.max(0, this.nextRequestAt - now);
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const out = await fn();
      this.nextRequestAt = Date.now() + minIntervalMs;
      return out;
    } finally {
      resolveLock?.();
    }
  }

  private isValidChannelId(value: string): boolean {
    return isPositiveSnowflake(value) || isSafeMaxId(value);
  }

  private isValidMessageId(value: string): boolean {
    return isPositiveSnowflake(value) || isSafeMaxId(value);
  }
}

import WebSocket from "ws";
import { config } from "../config.js";
import {
  buildFluxerEmojiNameByTelegramId,
  renderPrimitiveTextForFluxer
} from "../normalizer/render.js";
import type { BridgeEvent, PrimitiveEmoji, PrimitiveLink, PrimitiveMedia, PrimitivePost } from "../types.js";
import { isPositiveSnowflake } from "../utils/validation.js";

type EventHandler = (event: BridgeEvent) => Promise<void>;

interface FluxerGatewayPacket {
  op: number;
  t?: string;
  s?: number;
  d?: any;
}

export interface FluxerUploadFile {
  filename: string;
  contentType: string;
  data: Buffer;
}

export class FluxerAdapter {
  private ws: WebSocket | null = null;
  private seq: number | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private apiBase = config.fluxerApiBase;
  private gatewayUrl = config.fluxerGatewayUrl;
  private selfBotId = config.fluxerBotToken.split(".")[0];
  private fluxerMentionByTelegramEmojiId = new Map<string, string>();
  private tgEmojiIdByFluxerName = new Map<string, string>();
  private seenFluxerMessages = new Map<string, string>();
  private emitEvent: EventHandler | null = null;
  private pollPrimed = false;
  private wsReconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 1000;
  private requestChain: Promise<void> = Promise.resolve();
  private nextRequestAt = 0;

  async start(onEvent: EventHandler): Promise<void> {
    this.emitEvent = onEvent;
    await this.bootstrapDiscovery();
    await this.loadEmojiMappings();
    this.openGateway();
    // Gateway on Fluxer can be restrictive by intents/version; polling is a reliable fallback.
    this.startPolling();
  }

  private openGateway(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore stale socket close errors.
      }
    }
    const gateway = this.gatewayUrl.includes("?")
      ? this.gatewayUrl
      : `${this.gatewayUrl}?v=1&encoding=json`;
    this.ws = new WebSocket(gateway);

    this.ws.on("message", async (raw) => {
      const packet = JSON.parse(raw.toString()) as FluxerGatewayPacket;
      if (typeof packet.s === "number") this.seq = packet.s;

      if (packet.op === 10) {
        this.reconnectDelayMs = 1000;
        this.startHeartbeat(packet.d?.heartbeat_interval ?? 30000);
        this.identify();
        return;
      }

      if (packet.op === 0 && packet.t) {
        const evt = this.toBridgeEvent(packet.t, packet.d, packet.s ?? 0);
        if (!evt) return;
        try {
          if (this.emitEvent) await this.emitEvent(evt);
        } catch (error) {
          console.error("[fluxer] gateway event handler failed:", error);
        }
      }
    });
    this.ws.on("close", () => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.scheduleReconnect();
    });
    this.ws.on("error", (error) => {
      console.error("[fluxer] websocket error:", error);
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.scheduleReconnect();
    });
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
    this.ws?.close();
  }

  async publishFromPrimitive(
    post: PrimitivePost,
    channelId: string,
    files: FluxerUploadFile[] = []
  ): Promise<{ channelId: string; messageId: string }> {
    if (!isPositiveSnowflake(channelId)) {
      throw new Error(`[fluxer] invalid channel id: ${channelId}`);
    }
    if (files.length > 0) {
      const message = await this.createMessageWithMultipartFiles(channelId, this.renderPrimitive(post), files);
      return { channelId: String(message.channel_id ?? channelId), messageId: String(message.id) };
    }

    const payload = {
      content: this.renderPrimitive(post),
      flags: 4
    };
    const message = await this.apiRequest<any>("POST", `/channels/${channelId}/messages`, payload);
    return { channelId: String(message.channel_id ?? channelId), messageId: String(message.id) };
  }

  async editMessage(channelId: string, messageId: string, post: PrimitivePost): Promise<void> {
    if (!isPositiveSnowflake(channelId) || !isPositiveSnowflake(messageId)) {
      throw new Error(`[fluxer] invalid ids for edit: channel=${channelId} message=${messageId}`);
    }
    const payload = {
      content: this.renderPrimitive(post),
      flags: 4
    };
    await this.apiRequest("PATCH", `/channels/${channelId}/messages/${messageId}`, payload);
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    if (!isPositiveSnowflake(channelId) || !isPositiveSnowflake(messageId)) {
      throw new Error(`[fluxer] invalid ids for delete: channel=${channelId} message=${messageId}`);
    }
    await this.apiRequest("DELETE", `/channels/${channelId}/messages/${messageId}`);
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this.safeWsSend({ op: 1, d: this.seq });
    }, intervalMs);
  }

  private identify(): void {
    this.safeWsSend({
      op: 2,
      d: {
        token: config.fluxerBotToken,
        intents: 4608,
        properties: {
          os: process.platform,
          browser: "nedobridge",
          device: "nedobridge"
        }
      }
    });
  }

  private safeWsSend(payload: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private async bootstrapDiscovery(): Promise<void> {
    try {
      const res = await fetch(`${this.apiBase}/.well-known/fluxer`);
      if (!res.ok) return;
      const doc = (await res.json()) as { endpoints?: { gateway?: string } };
      const discoveredGateway = doc?.endpoints?.gateway;
      if (typeof discoveredGateway === "string" && discoveredGateway.startsWith("ws")) {
        // Keep env override behavior stable: only use discovered URL when env kept default.
        if (this.gatewayUrl === "wss://gateway.fluxer.app") {
          this.gatewayUrl = discoveredGateway;
        }
      }
    } catch {
      // Discovery is optional at runtime; bridge can still work with static env values.
    }
  }

  private toBridgeEvent(type: string, data: any, seq: number): BridgeEvent | null {
    if (!["MESSAGE_CREATE", "MESSAGE_UPDATE", "MESSAGE_DELETE"].includes(type)) {
      return null;
    }

    const channelId = String(data.channel_id);
    const isApprovalChannel = config.fluxerApprovalChannelId === channelId;
    if (
      config.fluxerAllowedChannelIds.size > 0 &&
      !config.fluxerAllowedChannelIds.has(channelId) &&
      !isApprovalChannel
    ) {
      return null;
    }

    if (data?.author?.id && String(data.author.id) === this.selfBotId) {
      return null;
    }

    if (type === "MESSAGE_DELETE") {
      return {
        key: `fx:${type}:${channelId}:${data.id}:${seq}`,
        type: "message.delete",
        platform: "fluxer",
        channelId,
        messageId: String(data.id),
        actorId: data.author?.id ? String(data.author.id) : undefined
      };
    }

    const parsed = this.parseFluxerContent(data.content ?? "");
    const media = this.parseFluxerMedia(data.attachments);
    const post: PrimitivePost = {
      platform: "fluxer",
      channelId,
      messageId: String(data.id),
      authorId: data.author?.id ? String(data.author.id) : undefined,
      authorName: data.author?.username,
      rawText: data.content ?? "",
      plainText: parsed.plainText,
      links: parsed.links,
      emojis: parsed.emojis,
      media
    };

    return {
      key: `fx:${type}:${channelId}:${data.id}:${seq}`,
      type: type === "MESSAGE_CREATE" ? "message.new" : "message.edit",
      platform: "fluxer",
      channelId,
      messageId: String(data.id),
      actorId: data.author?.id ? String(data.author.id) : undefined,
      post
    };
  }

  private renderPrimitive(post: PrimitivePost): string {
    return renderPrimitiveTextForFluxer(post, (token: string) => {
      if (!token.startsWith("tg:")) return "";
      const tgId = token.slice(3);
      return this.fluxerMentionByTelegramEmojiId.get(tgId) ?? "";
    });
  }

  private async loadEmojiMappings(): Promise<void> {
    if (!config.fluxerEmojiGuildId) return;

    try {
      const emojis = await this.apiRequest<any[]>(
        "GET",
        `/guilds/${config.fluxerEmojiGuildId}/emojis`
      );
      const idByName = new Map<string, string>();
      for (const e of emojis) {
        if (!e?.name || !e?.id) continue;
        idByName.set(String(e.name), String(e.id));
      }

      const nameByTgId = buildFluxerEmojiNameByTelegramId();
      for (const [tgId, name] of nameByTgId.entries()) {
        this.tgEmojiIdByFluxerName.set(name, tgId);
        const fxId = idByName.get(name);
        if (!fxId) continue;
        this.fluxerMentionByTelegramEmojiId.set(tgId, `<:${name}:${fxId}>`);
      }
    } catch (error) {
      console.error("[fluxer] failed to preload emoji mapping:", error);
    }
  }

  async sendPublishApprovalPrompt(
    channelId: string,
    requestId: number,
    previewText: string
  ): Promise<void> {
    if (!isPositiveSnowflake(channelId)) {
      throw new Error(`[fluxer] invalid approval channel id: ${channelId}`);
    }
    const preview = previewText.length > 900 ? `${previewText.slice(0, 900)}...` : previewText;
    const content =
      `Bridge publish request #${requestId}\n` +
      `${preview}\n\n` +
      `Approve: /approve_publish ${requestId}  (или +${requestId})\n` +
      `Reject: /reject_publish ${requestId}   (или -${requestId})`;
    await this.apiRequest("POST", `/channels/${channelId}/messages`, { content, flags: 4 });
  }

  private startPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    const tick = async () => {
      if (!this.emitEvent) return;
      const channels = new Set<string>(config.fluxerAllowedChannelIds);
      if (config.fluxerApprovalChannelId) channels.add(config.fluxerApprovalChannelId);
      if (channels.size === 0) return;

      for (const channelId of channels) {
        try {
          const messages = await this.apiRequest<any[]>(
            "GET",
            `/channels/${channelId}/messages?limit=20`
          );
          const ordered = [...messages].reverse();
          for (const msg of ordered) {
            if (!msg?.id || !msg?.channel_id) continue;
            if (msg.author?.id && String(msg.author.id) === this.selfBotId) continue;

            const messageId = String(msg.id);
            const known = this.seenFluxerMessages.get(messageId);
            const signature = this.messageSignature(msg);

            if (!known) {
              this.rememberMessageSignature(messageId, signature);
              if (!this.pollPrimed) continue;
              const evt = this.toBridgeEvent("MESSAGE_CREATE", msg, this.seq ?? 0);
              if (evt) await this.emitEvent(evt);
              continue;
            }

            if (known !== signature) {
              this.rememberMessageSignature(messageId, signature);
              const evt = this.toBridgeEvent("MESSAGE_UPDATE", msg, this.seq ?? 0);
              if (evt) await this.emitEvent(evt);
            }
          }
        } catch (error) {
          console.error("[fluxer] polling failed:", error);
        }
      }
    };

    const init = async () => {
      await tick();
      this.pollPrimed = true;
      this.pollTimer = setInterval(() => {
        void tick();
      }, 5000);
    };
    void init();
  }

  private parseFluxerContent(content: string): {
    plainText: string;
    links: PrimitiveLink[];
    emojis: PrimitiveEmoji[];
  } {
    let plainText = content ?? "";
    const links: PrimitiveLink[] = [];
    const emojis: PrimitiveEmoji[] = [];
    let linkIdx = 1;

    plainText = plainText.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (_m, text: string, url: string) => {
        const marker = `~L[${linkIdx}|${text}|${url}]`;
        links.push({ text, url, marker });
        linkIdx += 1;
        return marker;
      }
    );

    plainText = plainText.replace(
      /<a?:([a-zA-Z0-9_]+):(\d+)>/g,
      (_m, name: string, _id: string) => {
        const tgId = this.tgEmojiIdByFluxerName.get(name);
        if (!tgId) return `:${name}:`;
        const marker = `~E[tg:${tgId}]`;
        emojis.push({ label: `tg:${tgId}`, sourceId: tgId, marker });
        return marker;
      }
    );

    return { plainText, links, emojis };
  }

  private parseFluxerMedia(attachments: any): PrimitiveMedia[] {
    if (!Array.isArray(attachments)) return [];
    const out: PrimitiveMedia[] = [];
    for (const a of attachments) {
      const url = typeof a?.url === "string" ? a.url : undefined;
      if (!url) continue;
      const mime = typeof a?.content_type === "string" ? a.content_type : undefined;
      const filename = typeof a?.filename === "string" ? a.filename : undefined;
      const size = typeof a?.size === "number" ? a.size : undefined;

      let kind: PrimitiveMedia["kind"] = "file";
      if (mime?.startsWith("image/")) kind = "photo";
      else if (mime?.startsWith("video/")) kind = "video";
      else if (mime?.startsWith("audio/")) kind = "audio";

      out.push({
        kind,
        sourceUrl: url,
        sourceFileId: url,
        filename,
        mimeType: mime,
        sizeBytes: size
      });
    }
    return out;
  }

  private async apiRequest<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    return this.enqueueRequest(async () => {
      const url = `${this.apiBase}${path}`;
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bot ${config.fluxerBotToken}`,
          "Content-Type": "application/json"
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Fluxer API ${method} ${path} failed: ${res.status} ${text}`);
      }

      if (res.status === 204) {
        return undefined as T;
      }
      return (await res.json()) as T;
    });
  }

  private async createMessageWithMultipartFiles(
    channelId: string,
    content: string,
    files: FluxerUploadFile[]
  ): Promise<any> {
    const form = new FormData();
    const attachments = files.map((f, index) => ({
      id: String(index),
      filename: f.filename,
      content_type: f.contentType,
      file_size: f.data.length
    }));
    form.set(
      "payload_json",
      JSON.stringify({
        content,
        flags: 4,
        attachments
      })
    );

    files.forEach((f, index) => {
      const blob = new Blob([new Uint8Array(f.data)], { type: f.contentType });
      form.set(`files[${index}]`, blob, f.filename);
    });

    return this.enqueueRequest(async () => {
      const res = await fetch(`${this.apiBase}/channels/${channelId}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bot ${config.fluxerBotToken}`
        },
        body: form
      });

      const text = await res.text();
      if (!res.ok) {
        throw new Error(
          `Fluxer multipart POST /channels/${channelId}/messages failed: ${res.status} ${text}`
        );
      }
      return text ? JSON.parse(text) : {};
    });
  }

  private messageSignature(msg: any): string {
    const content = String(msg?.content ?? "");
    const edited = String(msg?.edited_timestamp ?? "");
    const attachments = Array.isArray(msg?.attachments)
      ? msg.attachments
          .map((a: any) => `${a?.id ?? ""}:${a?.filename ?? ""}:${a?.size ?? ""}:${a?.content_hash ?? ""}`)
          .join("|")
      : "";
    return `${content}\n#edited:${edited}\n#attachments:${attachments}`;
  }

  private rememberMessageSignature(messageId: string, signature: string): void {
    this.seenFluxerMessages.set(messageId, signature);
    // Bound memory for long-lived process.
    const max = 20000;
    if (this.seenFluxerMessages.size <= max) return;
    const removeCount = this.seenFluxerMessages.size - max;
    const keys = this.seenFluxerMessages.keys();
    for (let i = 0; i < removeCount; i += 1) {
      const next = keys.next();
      if (next.done) break;
      this.seenFluxerMessages.delete(next.value);
    }
  }

  private scheduleReconnect(): void {
    if (this.wsReconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      try {
        this.openGateway();
      } catch (error) {
        console.error("[fluxer] reconnect failed:", error);
      }
    }, delay);
    this.reconnectDelayMs = Math.min(30000, this.reconnectDelayMs * 2);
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
      const result = await fn();
      this.nextRequestAt = Date.now() + minIntervalMs;
      return result;
    } finally {
      resolveLock?.();
    }
  }
}

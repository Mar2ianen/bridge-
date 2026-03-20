import { config } from "../config.js";
import { renderVkFromPrimitive } from "../normalizer/render-vk.js";
import type { BridgeEvent, PrimitiveLink, PrimitiveMedia, PrimitivePost } from "../types.js";
import { isNumericId } from "../utils/validation.js";

type EventHandler = (event: BridgeEvent) => Promise<void>;

interface VkWallItem {
  id: number;
  owner_id: number;
  from_id?: number;
  text?: string;
  date?: number;
  edited?: number;
  attachments?: any[];
}

interface VkWallUploadServer {
  upload_url: string;
}

interface VkSavedPhoto {
  id: number;
  owner_id: number;
}

interface ParsedPoll {
  question: string;
  answers: string[];
  isAnonymous: boolean;
  multiple: boolean;
  quiz: boolean;
}

export class VkAdapter {
  private pollTimer: NodeJS.Timeout | null = null;
  private pollPrimed = false;
  private seenPosts = new Map<string, string>();
  private emitEvent: EventHandler | null = null;
  private requestChain: Promise<void> = Promise.resolve();
  private nextRequestAt = 0;

  async start(onEvent: EventHandler): Promise<void> {
    this.emitEvent = onEvent;
    if (!config.vkEnabled) return;
    if (!config.vkAccessToken) {
      console.warn("[vk] VK_ENABLED=true but VK_ACCESS_TOKEN is missing, adapter is idle.");
      return;
    }
    this.startPolling();
  }

  async stop(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
  }

  async publishFromPrimitive(post: PrimitivePost, channelId: string): Promise<{ channelId: string; messageId: string }> {
    this.assertEnabled();
    if (!isNumericId(channelId)) {
      throw new Error(`[vk] invalid channel id: ${channelId}`);
    }
    const ownerId = Number(channelId);
    if (!Number.isFinite(ownerId)) {
      throw new Error(`[vk] invalid channel id: ${channelId}`);
    }

    const payload = renderVkFromPrimitive(post);
    const attachments: string[] = [];

    const parsedPoll = this.parsePollFromText(post.plainText || post.rawText || "");
    if (parsedPoll) {
      try {
        const pollAttachment = await this.createPollAttachment(ownerId, parsedPoll);
        if (pollAttachment) attachments.push(pollAttachment);
      } catch (error) {
        console.warn("[vk] failed to create native poll, fallback to text poll:", error);
      }
    }

    for (const item of post.media) {
      try {
        const attachment = await this.uploadMediaAttachment(item, ownerId);
        if (attachment) attachments.push(attachment);
      } catch (error) {
        console.warn(`[vk] failed to upload media kind=${item.kind}, fallback without this attachment:`, error);
      }
    }

    const messageText = parsedPoll && attachments.some((a) => a.startsWith("poll"))
      ? this.stripPollBlock(payload.text)
      : payload.text;

    const data = await this.apiRequest<{ post_id: number }>("wall.post", {
      owner_id: ownerId,
      from_group: ownerId < 0 ? 1 : undefined,
      message: messageText || undefined,
      attachments: attachments.length > 0 ? attachments.join(",") : undefined
    });

    return { channelId, messageId: String(data.post_id) };
  }

  async editMessage(channelId: string, messageId: string, post: PrimitivePost): Promise<void> {
    this.assertEnabled();
    if (!isNumericId(channelId) || !isNumericId(messageId)) {
      throw new Error(`[vk] invalid ids for edit: channel=${channelId} message=${messageId}`);
    }
    const payload = renderVkFromPrimitive(post);
    const ownerId = Number(channelId);
    const postId = Number(messageId);
    if (!Number.isFinite(ownerId) || !Number.isFinite(postId)) return;

    await this.apiRequest("wall.edit", {
      owner_id: ownerId,
      post_id: postId,
      message: payload.text
    });
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    this.assertEnabled();
    if (!isNumericId(channelId) || !isNumericId(messageId)) {
      throw new Error(`[vk] invalid ids for delete: channel=${channelId} message=${messageId}`);
    }
    const ownerId = Number(channelId);
    const postId = Number(messageId);
    if (!Number.isFinite(ownerId) || !Number.isFinite(postId)) return;

    await this.apiRequest("wall.delete", {
      owner_id: ownerId,
      post_id: postId
    });
  }

  private parsePollFromText(text: string): ParsedPoll | null {
    const raw = (text || "").trim();
    if (!raw.startsWith("[ОПРОС]")) return null;

    const lines = raw.split(/\r?\n/).map((v) => v.trim()).filter(Boolean);
    const qLine = lines.find((l) => l.startsWith("Вопрос:"));
    const question = (qLine ? qLine.replace(/^Вопрос:\s*/u, "") : "").trim();
    if (!question) return null;

    const answers = lines
      .filter((l) => /^\d+\.\s+/u.test(l))
      .map((l) => l.replace(/^\d+\.\s+/u, "").trim())
      .filter(Boolean)
      .slice(0, 10);
    if (answers.length < 2 || answers.length > 10) {
      console.warn(`[vk] poll rejected: invalid answer count=${answers.length} (required: 2-10)`);
      return null;
    }

    const isAnonymous = !lines.some((l) => l.toLowerCase().includes("не аноним"));
    const multiple = lines.some((l) => l.toLowerCase().includes("множественный"));
    const quiz = lines.some((l) => l.toLowerCase().includes("викторин"));

    return { question: question.slice(0, 255), answers, isAnonymous, multiple, quiz };
  }

  private stripPollBlock(text: string): string {
    if (!text.includes("[ОПРОС]")) return text;
    const lines = text.split(/\r?\n/);
    const kept = lines.filter((l) => {
      const t = l.trim();
      if (!t) return false;
      if (t === "[ОПРОС]") return false;
      if (t.startsWith("Вопрос:")) return false;
      if (/^\d+\.\s+/u.test(t)) return false;
      if (t.toLowerCase().includes("опрос не аноним")) return false;
      if (t.toLowerCase().includes("множественный")) return false;
      if (t.toLowerCase().includes("тип: виктор")) return false;
      return true;
    });
    return kept.join("\n").trim();
  }

  private async createPollAttachment(ownerId: number, poll: ParsedPoll): Promise<string | null> {
    const resp = await this.apiRequest<any>("polls.create", {
      owner_id: ownerId,
      question: poll.question,
      add_answers: JSON.stringify(poll.answers),
      is_anonymous: poll.isAnonymous ? 1 : 0,
      multiple: poll.multiple ? 1 : 0,
      is_board: 0
    });
    const pollId = Number(resp?.id);
    const pollOwner = Number(resp?.owner_id ?? ownerId);
    if (!Number.isFinite(pollId) || !Number.isFinite(pollOwner)) return null;
    return `poll${pollOwner}_${pollId}`;
  }

  private async uploadMediaAttachment(media: PrimitiveMedia, ownerId: number): Promise<string | null> {
    if (media.kind === "photo") return this.uploadPhotoForWall(media, ownerId);
    if (media.kind === "video") return this.uploadVideoForWall(media, ownerId);
    return this.uploadDocForWall(media, ownerId);
  }

  private async uploadPhotoForWall(media: PrimitiveMedia, ownerId: number): Promise<string | null> {
    const buffer = await this.resolveMediaBuffer(media);
    if (!buffer || buffer.length === 0) return null;

    const upload = await this.apiRequest<VkWallUploadServer>("photos.getWallUploadServer", {
      owner_id: ownerId
    });

    const form = new FormData();
    const fileName = media.filename || "image.jpg";
    form.set("photo", new Blob([new Uint8Array(buffer)]), fileName);

    const uploadRes = await fetch(upload.upload_url, {
      method: "POST",
      body: form
    });
    const uploadJson = (await uploadRes.json()) as Record<string, unknown>;
    if (!uploadRes.ok || uploadJson.error) {
      throw new Error(`[vk] photo upload failed: ${uploadRes.status} ${JSON.stringify(uploadJson.error || uploadJson)}`);
    }

    const photoParam = uploadJson.photo ?? uploadJson.photos_list;
    const saved = await this.apiRequest<VkSavedPhoto[]>("photos.saveWallPhoto", {
      owner_id: ownerId,
      server: uploadJson.server as number,
      photo: photoParam,
      hash: uploadJson.hash as string
    });
    const first = Array.isArray(saved) ? saved[0] : undefined;
    if (!first || !Number.isFinite(first.owner_id) || !Number.isFinite(first.id)) return null;
    return `photo${first.owner_id}_${first.id}`;
  }

  private async uploadDocForWall(media: PrimitiveMedia, ownerId: number): Promise<string | null> {
    const buffer = await this.resolveMediaBuffer(media);
    if (!buffer || buffer.length === 0) return null;

    const groupId = ownerId < 0 ? Math.abs(ownerId) : undefined;
    const up = await this.apiRequest<any>("docs.getWallUploadServer", {
      group_id: groupId
    });

    const form = new FormData();
    const fileName = media.filename || (media.kind === "audio" ? "audio.ogg" : "file.bin");
    form.set("file", new Blob([new Uint8Array(buffer)]), fileName);

    const uploadRes = await fetch(String(up.upload_url), { method: "POST", body: form });
    const uploadJson = (await uploadRes.json()) as Record<string, unknown>;
    if (!uploadRes.ok || uploadJson.error) {
      throw new Error(`[vk] doc upload failed: ${uploadRes.status} ${JSON.stringify(uploadJson.error || uploadJson)}`);
    }

    const saved = await this.apiRequest<any>("docs.save", {
      file: String(uploadJson.file ?? ""),
      title: fileName
    });

    const doc = saved?.doc || (Array.isArray(saved) ? saved[0] : undefined);
    const docId = Number(doc?.id);
    const docOwner = Number(doc?.owner_id);
    if (!Number.isFinite(docId) || !Number.isFinite(docOwner)) return null;
    return `doc${docOwner}_${docId}`;
  }

  private async uploadVideoForWall(media: PrimitiveMedia, ownerId: number): Promise<string | null> {
    const buffer = await this.resolveMediaBuffer(media);
    if (!buffer || buffer.length === 0) return null;

    const groupId = ownerId < 0 ? Math.abs(ownerId) : undefined;
    const saved = await this.apiRequest<any>("video.save", {
      group_id: groupId,
      wallpost: 0,
      name: media.filename || "video",
      description: "Uploaded by nedobridge"
    });

    const uploadUrl = String(saved?.upload_url || "");
    const videoId = Number(saved?.video_id);
    const videoOwner = Number(saved?.owner_id);
    if (!uploadUrl || !Number.isFinite(videoId) || !Number.isFinite(videoOwner)) return null;

    const form = new FormData();
    const fileName = media.filename || "video.mp4";
    form.set("video_file", new Blob([new Uint8Array(buffer)]), fileName);

    const uploadRes = await fetch(uploadUrl, { method: "POST", body: form });
    const uploadJson = (await uploadRes.json()) as Record<string, unknown>;
    if (!uploadRes.ok || uploadJson?.error) {
      throw new Error(`[vk] video upload failed: ${uploadRes.status} ${JSON.stringify(uploadJson?.error || uploadJson)}`);
    }

    return `video${videoOwner}_${videoId}`;
  }

  private async resolveMediaBuffer(media: PrimitiveMedia): Promise<Buffer | null> {
    if (media.sourceUrl) {
      const res = await fetch(media.sourceUrl);
      if (!res.ok) {
        throw new Error(`[vk] media fetch failed: ${res.status} ${media.sourceUrl}`);
      }
      const arr = await res.arrayBuffer();
      return Buffer.from(arr);
    }

    if (media.sourceFileId) {
      const tgUrl = `https://api.telegram.org/bot${config.telegramBotToken}/getFile?file_id=${encodeURIComponent(media.sourceFileId)}`;
      const fileMetaRes = await fetch(tgUrl);
      const fileMeta = (await fileMetaRes.json()) as {
        ok?: boolean;
        result?: { file_path?: string };
      };
      if (!fileMetaRes.ok || !fileMeta?.ok || !fileMeta?.result?.file_path) {
        throw new Error(`[vk] telegram getFile failed: ${fileMetaRes.status} ${JSON.stringify(fileMeta)}`);
      }
      const fileUrl = `https://api.telegram.org/file/bot${config.telegramBotToken}/${fileMeta.result.file_path}`;
      const fileRes = await fetch(fileUrl);
      if (!fileRes.ok) {
        throw new Error(`[vk] telegram file download failed: ${fileRes.status} ${fileUrl}`);
      }
      const arr = await fileRes.arrayBuffer();
      return Buffer.from(arr);
    }

    return null;
  }

  private startPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);

    const tick = async () => {
      if (!this.emitEvent) return;
      const owners = new Set<string>(config.vkAllowedChannelIds);
      if (owners.size === 0) return;

      for (const ownerIdRaw of owners) {
        if (!isNumericId(ownerIdRaw)) {
          console.warn(`[vk] skip invalid owner id in VK_ALLOWED_CHANNEL_IDS: ${ownerIdRaw}`);
          continue;
        }
        const ownerId = Number(ownerIdRaw);
        if (!Number.isFinite(ownerId)) continue;

        try {
          const wall = await this.apiRequest<{ items: VkWallItem[] }>("wall.get", {
            owner_id: ownerId,
            count: 20,
            filter: "owner"
          });

          const items = [...(wall.items || [])].reverse();
          for (const item of items) {
            const postKey = `${item.owner_id}:${item.id}`;
            const signature = this.postSignature(item);
            const known = this.seenPosts.get(postKey);

            if (!known) {
              this.rememberSignature(postKey, signature);
              if (!this.pollPrimed) continue;
              const evt = this.toBridgeEvent("message.new", item);
              if (evt) await this.emitEvent(evt);
              continue;
            }

            if (known !== signature) {
              this.rememberSignature(postKey, signature);
              const evt = this.toBridgeEvent("message.edit", item);
              if (evt) await this.emitEvent(evt);
            }
          }
        } catch (error) {
          console.error("[vk] polling failed:", error);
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

  private toBridgeEvent(type: BridgeEvent["type"], item: VkWallItem): BridgeEvent | null {
    const channelId = String(item.owner_id);
    const parsed = this.parseVkText(item.text || "");
    const post: PrimitivePost = {
      platform: "vk",
      channelId,
      messageId: String(item.id),
      authorId: item.from_id !== undefined ? String(item.from_id) : undefined,
      rawText: item.text || "",
      plainText: parsed.plainText,
      links: parsed.links,
      emojis: [],
      media: this.parseVkMedia(item.attachments),
      createdAt: item.date ? new Date(item.date * 1000).toISOString() : undefined,
      updatedAt: item.edited ? new Date(item.edited * 1000).toISOString() : undefined
    };

    return {
      key: `vk:${type}:${channelId}:${item.id}:${item.edited ?? item.date ?? 0}`,
      type,
      platform: "vk",
      channelId,
      messageId: String(item.id),
      actorId: item.from_id !== undefined ? String(item.from_id) : undefined,
      post
    };
  }

  private parseVkText(text: string): { plainText: string; links: PrimitiveLink[] } {
    let plainText = text || "";
    const links: PrimitiveLink[] = [];
    let idx = 1;

    plainText = plainText.replace(/https?:\/\/[^\s)]+/g, (url) => {
      const marker = `~L[${idx}|${url}|${url}]`;
      links.push({ text: url, url, marker });
      idx += 1;
      return marker;
    });

    return { plainText, links };
  }

  private parseVkMedia(attachments: any[] | undefined): PrimitiveMedia[] {
    if (!Array.isArray(attachments)) return [];
    const out: PrimitiveMedia[] = [];

    for (const a of attachments) {
      if (a?.type === "photo" && a.photo) {
        const sizes = Array.isArray(a.photo.sizes) ? a.photo.sizes : [];
        const best = sizes.sort((x: any, y: any) => (y.width || 0) * (y.height || 0) - (x.width || 0) * (x.height || 0))[0];
        const url = best?.url || a.photo?.orig_photo?.url;
        if (url) out.push({ kind: "photo", sourceUrl: String(url), sourceFileId: String(url) });
      } else if (a?.type === "doc" && a.doc?.url) {
        out.push({
          kind: "file",
          sourceUrl: String(a.doc.url),
          sourceFileId: String(a.doc.url),
          filename: a.doc.title ? String(a.doc.title) : undefined,
          sizeBytes: typeof a.doc.size === "number" ? a.doc.size : undefined
        });
      } else if (a?.type === "video") {
        continue;
      }
    }

    return out;
  }

  private postSignature(item: VkWallItem): string {
    const text = String(item.text || "");
    const edited = String(item.edited || 0);
    const media = JSON.stringify(this.parseVkMedia(item.attachments));
    return `${text}\n#edited:${edited}\n#media:${media}`;
  }

  private rememberSignature(postKey: string, signature: string): void {
    this.seenPosts.set(postKey, signature);
    const max = 20000;
    if (this.seenPosts.size <= max) return;
    const extra = this.seenPosts.size - max;
    const keys = this.seenPosts.keys();
    for (let i = 0; i < extra; i += 1) {
      const next = keys.next();
      if (next.done) break;
      this.seenPosts.delete(next.value);
    }
  }

  private assertEnabled(): void {
    if (!config.vkEnabled || !config.vkAccessToken) {
      throw new Error("[vk] adapter is not configured yet");
    }
  }

  private async apiRequest<T = any>(method: string, params: Record<string, unknown>): Promise<T> {
    return this.enqueueRequest(async () => {
      const url = new URL(`${config.vkApiBase}/${method}`);
      const body = new URLSearchParams();
      body.set("access_token", config.vkAccessToken || "");
      body.set("v", config.vkApiVersion);
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        body.set(key, String(value));
      }

      const res = await fetch(url.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body
      });
      const json = (await res.json()) as { error?: unknown; response?: T };
      if (!res.ok || json.error) {
        throw new Error(`[vk] ${method} failed: ${res.status} ${JSON.stringify(json.error || json)}`);
      }
      return json.response as T;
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
      const minIntervalMs = 160;
      const waitMs = Math.max(0, this.nextRequestAt - now);
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const out = await fn();
      this.nextRequestAt = Date.now() + minIntervalMs;
      return out;
    } finally {
      resolveLock?.();
    }
  }
}

import { Telegraf } from "telegraf";
import type { MessageEntity, Update } from "telegraf/types";
import { config } from "../config.js";
import { parseTelegramText, stripMaxPromoFromText } from "../normalizer/telegram.js";
import { renderPrimitiveText } from "../normalizer/render.js";
import { renderTelegramFromPrimitive } from "../normalizer/render-telegram.js";
import type { FluxerUploadFile } from "./fluxer.js";
import type { BridgeEvent, Platform, PrimitiveMedia, PrimitivePost } from "../types.js";
import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import { isNumericId, isReasonableUserId } from "../utils/validation.js";
import type { BridgeFilterMode } from "../db.js";
import { BridgeDb } from "../db.js";
import {
  addIgnoredHashtag,
  getRuntimeConfigSnapshot,
  removeIgnoredHashtag,
  setRuntimeConfigValue
} from "../runtime-config.js";

type EventHandler = (event: BridgeEvent) => Promise<void>;
type TelegramEntity = {
  type: "text_link" | "custom_emoji";
  offset: number;
  length: number;
  url?: string;
  custom_emoji_id?: string;
};

interface SetupPendingState {
  bridgeCode: string;
  platform: Platform;
  expiresAt: number;
}

const normalizeMedia = (msg: any): PrimitiveMedia[] => {
  if (msg.animation) {
    return [
      {
        kind: "video",
        sourceFileId: msg.animation.file_id,
        filename: msg.animation.file_name || "animation.mp4",
        mimeType: msg.animation.mime_type,
        sizeBytes: msg.animation.file_size
      }
    ];
  }
  if (msg.sticker) {
    return [
      {
        kind: "photo",
        sourceFileId: msg.sticker.thumb?.file_id || msg.sticker.file_id,
        sizeBytes: msg.sticker.file_size
      }
    ];
  }
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const p = msg.photo[msg.photo.length - 1];
    return [{ kind: "photo", sourceFileId: p.file_id, sizeBytes: p.file_size }];
  }
  if (msg.video_note) {
    return [{ kind: "video", sourceFileId: msg.video_note.file_id, filename: "__video_note__.mp4", mimeType: "video/mp4", sizeBytes: msg.video_note.file_size }];
  }
  if (msg.video) {
    return [{ kind: "video", sourceFileId: msg.video.file_id, filename: msg.video.file_name, mimeType: msg.video.mime_type, sizeBytes: msg.video.file_size }];
  }
  if (msg.voice) {
    return [{ kind: "audio", sourceFileId: msg.voice.file_id, filename: "__voice__.ogg", mimeType: msg.voice.mime_type || "audio/ogg", sizeBytes: msg.voice.file_size }];
  }
  if (msg.audio) {
    return [{ kind: "audio", sourceFileId: msg.audio.file_id, filename: msg.audio.file_name, mimeType: msg.audio.mime_type, sizeBytes: msg.audio.file_size }];
  }
  if (msg.document) {
    return [{ kind: "file", sourceFileId: msg.document.file_id, filename: msg.document.file_name, mimeType: msg.document.mime_type, sizeBytes: msg.document.file_size }];
  }
  return [];
};

const clipTelegramText = (
  text: string,
  entities: TelegramEntity[],
  maxLen: number
): { text: string; entities: TelegramEntity[] } => {
  if (text.length <= maxLen) return { text, entities };
  const clipped = `${text.slice(0, Math.max(0, maxLen - 1))}…`;
  const safeEntities = entities.filter(
    (e) => e.offset >= 0 && e.length > 0 && e.offset + e.length <= clipped.length
  );
  return { text: clipped, entities: safeEntities };
};

const toMessageEntities = (entities: TelegramEntity[] | undefined): MessageEntity[] | undefined =>
  entities as unknown as MessageEntity[] | undefined;

const formatPollAsText = (poll: any): string => {
  if (!poll?.question) return "[ОПРОС]";
  const options = Array.isArray(poll.options)
    ? poll.options.map((o: any, i: number) => `${i + 1}. ${String(o?.text ?? "")}`)
    : [];
  const lines = ["[ОПРОС]", `Вопрос: ${String(poll.question)}`];
  if (options.length > 0) lines.push(...options);
  if (poll.is_anonymous === false) lines.push("Опрос не анонимный");
  if (poll.allows_multiple_answers) lines.push("Разрешён множественный выбор");
  if (poll.type === "quiz") lines.push("Тип: викторина");
  return lines.join("\n");
};

const extractTelegramText = (msg: any): string => {
  const base = "text" in msg ? msg.text ?? "" : "caption" in msg ? msg.caption ?? "" : "";
  if (base && base.trim().length > 0) return base;
  if (msg.poll) return formatPollAsText(msg.poll);
  return "";
};

export class TelegramAdapter {
  private bot = new Telegraf(config.telegramBotToken);
  private fallbackEmojiByCustomId = new Map<string, string>();
  private fallbackLabelByCustomId = new Map<string, string>();
  private chatTypeCache = new Map<string, string>();
  private setupPendingByUser = new Map<string, SetupPendingState>();
  private setupCleanupTimer: NodeJS.Timeout | null = null;
  private readonly SETUP_TTL_MS = 15 * 60 * 1000;
  private commandCooldowns = new Map<string, Map<string, number>>();

  constructor(private readonly db?: BridgeDb) {}

  async start(onEvent: EventHandler): Promise<void> {
    await this.loadCustomEmojiFallbacks();
    this.setupCleanupTimer = setInterval(() => this.cleanupExpiredSetupStates(), 60_000);

    this.bot.on("channel_post", async (ctx) => {
      const event = this.fromMessage("message.new", ctx.update, ctx.update.channel_post);
      if (!event) return;
      try {
        await onEvent(event);
      } catch (error) {
        console.error("[telegram] channel_post handler failed:", error);
      }
    });

    this.bot.on("edited_channel_post", async (ctx) => {
      const event = this.fromMessage("message.edit", ctx.update, ctx.update.edited_channel_post);
      if (!event) return;
      try {
        await onEvent(event);
      } catch (error) {
        console.error("[telegram] edited_channel_post handler failed:", error);
      }
    });

    this.bot.on("message", async (ctx) => {
      if (!("text" in ctx.message) || ctx.message.chat.type !== "private") return;
      const rawText = ctx.message.text.trim();
      const text = rawText.toLowerCase();
      const actorId = String(ctx.message.from.id);

      if (!this.isTelegramAdmin(actorId)) return;

      if (this.isBotCommand(rawText, "new")) {
        if (!this.checkRateLimit(actorId, "new")) {
          await this.bot.telegram.sendMessage(
            ctx.message.chat.id,
            "Подождите 5 секунд перед следующей командой."
          );
          return;
        }
        try {
          await this.handleNewBridgeCommand(actorId);
        } catch (error) {
          console.error("[telegram] /new failed:", error);
          await this.bot.telegram.sendMessage(ctx.message.chat.id, "Не удалось создать мост.");
        }
        return;
      }

      if (this.isBotCommand(rawText, "cfg_show")) {
        await this.handleCfgShowCommand(actorId);
        return;
      }

      if (this.isBotCommand(rawText, "cfg_set")) {
        await this.handleCfgSetCommand(actorId, rawText);
        return;
      }

      if (this.isBotCommand(rawText, "kw_add")) {
        await this.handleKeywordAddCommand(actorId, rawText);
        return;
      }

      if (this.isBotCommand(rawText, "kw_del")) {
        await this.handleKeywordDelCommand(actorId, rawText);
        return;
      }

      if (this.isBotCommand(rawText, "kw_list")) {
        await this.handleKeywordListCommand(actorId);
        return;
      }

      const pending = this.setupPendingByUser.get(actorId);
      if (pending && !rawText.startsWith("/")) {
        if (Date.now() > pending.expiresAt) {
          this.setupPendingByUser.delete(actorId);
          await this.bot.telegram.sendMessage(
            ctx.message.chat.id,
            "Сессия настройки истекла (15 минут). Запусти /new снова."
          );
          return;
        }
        try {
          await this.handleSetupBindingInput(actorId, rawText, pending.bridgeCode, pending.platform);
          this.setupPendingByUser.delete(actorId);
        } catch (error) {
          console.error("[telegram] setup binding input failed:", error);
          await this.bot.telegram.sendMessage(
            ctx.message.chat.id,
            "Не удалось сохранить ресурс. Формат: <channel_id> [all|text|media|links]"
          );
        }
        return;
      }

      if (this.isBotCommand(rawText, "on") || this.isBotCommand(rawText, "off")) {
        try {
          await onEvent({
            key: `tg:resource-switch:${ctx.message.message_id}:${ctx.message.from.id}`,
            type: "message.edit",
            platform: "telegram",
            channelId: String(ctx.message.chat.id),
            messageId: String(ctx.message.message_id),
            actorId: String(ctx.message.from.id),
            post: {
              platform: "telegram",
              channelId: String(ctx.message.chat.id),
              messageId: String(ctx.message.message_id),
              rawText: rawText,
              plainText: rawText,
              links: [],
              emojis: [],
              media: []
            }
          });
        } catch (error) {
          console.error("[telegram] /on|/off command handler failed:", error);
        }
        return;
      }

      if (this.isBotCommand(rawText, "status")) {
        try {
          await this.handleStatusCommand(ctx);
        } catch (error) {
          console.error("[telegram] /status failed:", error);
          await this.bot.telegram.sendMessage(ctx.message.chat.id, "Не удалось собрать статус.");
        }
        return;
      }

      if (this.isBotCommand(rawText, "emodji")) {
        try {
          await this.handleEmodjiCommand(ctx);
        } catch (error) {
          console.error("[telegram] /emodji failed:", error);
          await this.bot.telegram.sendMessage(ctx.message.chat.id, "Не удалось вывести список эмоджи.");
        }
        return;
      }

      if (
        !(
          text.startsWith("/approve_delete") ||
          text.startsWith("/reject_delete") ||
          text.startsWith("/approve_publish") ||
          text.startsWith("/reject_publish")
        )
      ) {
        return;
      }
      const [cmd, rawId] = text.split(/\s+/, 2);
      const deleteRequestId = Number(rawId);
      if (!Number.isFinite(deleteRequestId)) return;

      try {
        await onEvent({
          key: `tg:delete-confirm:${cmd}:${deleteRequestId}`,
          type: "message.edit",
          platform: "telegram",
          channelId: String(ctx.message.chat.id),
          messageId: String(ctx.message.message_id),
          actorId: String(ctx.message.from.id),
          post: {
            platform: "telegram",
            channelId: String(ctx.message.chat.id),
            messageId: String(ctx.message.message_id),
            rawText: ctx.message.text,
            plainText: `${cmd} ${deleteRequestId}`,
            links: [],
            emojis: [],
            media: []
          }
        });
      } catch (error) {
        console.error("[telegram] private command handler failed:", error);
      }
    });

    this.bot.on("callback_query", async (ctx) => {
      if (!("data" in ctx.callbackQuery)) return;
      if (!this.isTelegramAdmin(String(ctx.callbackQuery.from.id))) return;
      const data = String(ctx.callbackQuery.data || "");

      const setupMatch = data.match(/^setup_bind:(B\d+):(telegram|fluxer|vk|max)$/);
      if (setupMatch) {
        const bridgeCode = setupMatch[1];
        const platform = setupMatch[2] as Platform;
        try {
          if (!this.db || !this.db.isBridgeOwner(bridgeCode, String(ctx.callbackQuery.from.id))) {
            await ctx.answerCbQuery("Мост не найден или нет доступа");
            return;
          }
          this.setupPendingByUser.set(String(ctx.callbackQuery.from.id), {
            bridgeCode,
            platform,
            expiresAt: Date.now() + this.SETUP_TTL_MS
          });
          await ctx.answerCbQuery("Ожидаю данные ресурса");
          await this.sendPlatformGuide(String(ctx.callbackQuery.from.id), bridgeCode, platform);
        } catch (error) {
          console.error("[telegram] setup callback failed:", error);
          await ctx.answerCbQuery("Ошибка");
        }
        return;
      }

      const setupCheck = data.match(/^setup_check:(B\d+):(telegram|fluxer|vk|max)$/);
      if (setupCheck) {
        const bridgeCode = setupCheck[1];
        const platform = setupCheck[2] as Platform;
        try {
          if (!this.db || !this.db.isBridgeOwner(bridgeCode, String(ctx.callbackQuery.from.id))) {
            await ctx.answerCbQuery("Мост не найден или нет доступа");
            return;
          }
          await ctx.answerCbQuery("Проверяю...");
          await this.checkPlatformSetup(String(ctx.callbackQuery.from.id), bridgeCode, platform);
        } catch (error) {
          console.error("[telegram] setup check callback failed:", error);
          await ctx.answerCbQuery("Ошибка");
        }
        return;
      }

      const setupDone = data.match(/^setup_done:(B\d+)$/);
      if (setupDone) {
        const bridgeCode = setupDone[1];
        try {
          await ctx.answerCbQuery("Готово");
          await this.sendBridgeSummary(String(ctx.callbackQuery.from.id), bridgeCode);
        } catch (error) {
          console.error("[telegram] setup done callback failed:", error);
        }
        return;
      }

      const toggleMatch = data.match(/^toggle_publish:(\d+):([tfvm]):([tfvm]*):([tfvm]+)$/);
      if (toggleMatch) {
        const id = Number(toggleMatch[1]);
        const toggledCode = toggleMatch[2];
        const selected = this.decodePlatformCodes(toggleMatch[3]);
        const all = this.decodePlatformCodes(toggleMatch[4]);
        if (!Number.isFinite(id) || all.length === 0) return;

        const selectedCodes = new Set(selected.map((p) => this.platformToCode(p)));
        const toggled = toggledCode as "t" | "f" | "v" | "m";
        if (selectedCodes.has(toggled)) selectedCodes.delete(toggled);
        else selectedCodes.add(toggled);

        const nextSelected = this.decodePlatformCodes(Array.from(selectedCodes).join(""));
        const keyboard = this.buildPublishKeyboard(id, nextSelected, all);
        try {
          await ctx.editMessageReplyMarkup({ inline_keyboard: keyboard });
          await ctx.answerCbQuery("Обновлено");
        } catch {
          // ignore race/duplicate edits
        }
        return;
      }

      const match = data.match(/^(approve|reject)_(publish|delete):(\d+)(?::([tfvm]*))?$/);
      if (!match) return;

      const action = match[1];
      const scope = match[2];
      const id = Number(match[3]);
      if (!Number.isFinite(id)) return;

      const selectedCodes = (match[4] || "").trim();
      const cmd =
        scope === "publish" && selectedCodes
          ? `/${action}_${scope} ${id} ${selectedCodes}`
          : `/${action}_${scope} ${id}`;

      try {
        await onEvent({
          key: `tg:cb:${action}:${scope}:${id}:${ctx.callbackQuery.id}`,
          type: "message.edit",
          platform: "telegram",
          channelId: String(ctx.callbackQuery.from.id),
          messageId: String(ctx.callbackQuery.message?.message_id ?? 0),
          actorId: String(ctx.callbackQuery.from.id),
          post: {
            platform: "telegram",
            channelId: String(ctx.callbackQuery.from.id),
            messageId: String(ctx.callbackQuery.message?.message_id ?? 0),
            rawText: cmd,
            plainText: cmd,
            links: [],
            emojis: [],
            media: []
          }
        });
        await this.updateDecisionMessage(ctx, action === "approve" ? "Опубликовано/подтверждено" : "Отклонено");
        await ctx.answerCbQuery(action === "approve" ? "Подтверждено" : "Отклонено");
      } catch (error) {
        console.error("[telegram] callback handler failed:", error);
      }
    });

    await this.bot.launch();
  }

  async stop(): Promise<void> {
    if (this.setupCleanupTimer) {
      clearInterval(this.setupCleanupTimer);
      this.setupCleanupTimer = null;
    }
    await this.bot.stop();
  }

  async sendDeleteApprovalPrompt(userId: string, deleteRequestId: number): Promise<void> {
    if (!isReasonableUserId(userId)) {
      throw new Error(`[telegram] invalid approver user id: ${userId}`);
    }
    await this.bot.telegram.sendMessage(
      Number(userId),
      `Удаление обнаружено. Удалить этот пост во всех синхронизированных каналах?\n` +
        `ID: ${deleteRequestId}`,
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "Удалить везде", callback_data: `approve_delete:${deleteRequestId}` },
              { text: "Оставить", callback_data: `reject_delete:${deleteRequestId}` }
            ]
          ]
        }
      }
    );
  }

  async sendPublishApprovalPrompt(
    userId: string,
    publishRequestId: number,
    post: PrimitivePost,
    availableTargets: Platform[],
    preselectedTargets?: Platform[]
  ): Promise<void> {
    if (!isReasonableUserId(userId)) {
      throw new Error(`[telegram] invalid approver user id: ${userId}`);
    }
    const payload = renderTelegramFromPrimitive(post, {
      fallbackEmojiByCustomId: this.fallbackEmojiByCustomId,
      fallbackLabelByCustomId: this.fallbackLabelByCustomId,
      customEmojiMode: "entities"
    });
    const preview = payload.text;
    const useEntities = preview.trim().length > 0;
    const allTargets: Platform[] =
      availableTargets.length > 0 ? availableTargets : ["telegram", "fluxer", "vk", "max"];
    const selectedTargets =
      preselectedTargets && preselectedTargets.length > 0
        ? allTargets.filter((p) => preselectedTargets.includes(p))
        : allTargets;
    const keyboard = this.buildPublishKeyboard(publishRequestId, selectedTargets, allTargets);

    const previewWithId = `${preview}\n\nID: ${publishRequestId}`;
    const clippedPreview = clipTelegramText(previewWithId, payload.entities as TelegramEntity[], 4096);
    if (post.media.length > 0 && post.media[0]?.kind === "photo") {
      const photo = post.media[0].sourceFileId || post.media[0].sourceUrl;
      if (!photo) return;
      const clippedCaption = clipTelegramText(previewWithId, payload.entities as TelegramEntity[], 1024);
      await this.bot.telegram.sendPhoto(Number(userId), photo, {
        caption: clippedCaption.text,
        caption_entities: useEntities ? toMessageEntities(clippedCaption.entities) : undefined,
        reply_markup: { inline_keyboard: keyboard }
      });
      return;
    }

    await this.bot.telegram.sendMessage(Number(userId), clippedPreview.text, {
      entities: useEntities ? toMessageEntities(clippedPreview.entities) : undefined,
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: keyboard }
    });
  }

  async sendPrivateMessage(userId: string, text: string): Promise<void> {
    if (!isReasonableUserId(userId)) {
      throw new Error(`[telegram] invalid user id for direct message: ${userId}`);
    }
    await this.sendChunkedMessage(Number(userId), text);
  }

  async publishFromPrimitive(post: PrimitivePost, channelId: string): Promise<{ channelId: string; messageId: string }> {
    if (!isNumericId(channelId)) {
      throw new Error(`[telegram] invalid channel id: ${channelId}`);
    }
    const supportsCustom = await this.supportsCustomEmojiInChat(channelId);
    const payload = renderTelegramFromPrimitive(post, {
      fallbackEmojiByCustomId: this.fallbackEmojiByCustomId,
      fallbackLabelByCustomId: this.fallbackLabelByCustomId,
      customEmojiMode: supportsCustom ? "entities" : "label"
    });
    const hasText = payload.text.trim().length > 0;
    if (post.media.length > 0) {
      const media = post.media[0];
      const source = media.sourceUrl || media.sourceFileId;
      if (source) {
        if (media.kind === "photo") {
          const clipped = clipTelegramText(payload.text, payload.entities as TelegramEntity[], 1024);
          const sent = await this.bot.telegram.sendPhoto(channelId, source, {
            caption: hasText ? clipped.text : undefined,
            caption_entities:
              hasText && supportsCustom ? toMessageEntities(clipped.entities) : undefined
          });
          if (post.media.length > 1) await this.publishRemainingMedia(channelId, post.media, 1);
          return { channelId: String(sent.chat.id), messageId: String(sent.message_id) };
        }
        if (media.kind === "video") {
          const clipped = clipTelegramText(payload.text, payload.entities as TelegramEntity[], 1024);
          if (media.filename === "__video_note__.mp4") {
            const sent = await this.bot.telegram.sendVideoNote(channelId, source);
            if (post.media.length > 1) await this.publishRemainingMedia(channelId, post.media, 1);
            return { channelId: String(sent.chat.id), messageId: String(sent.message_id) };
          }
          const sent = await this.bot.telegram.sendVideo(channelId, source, {
            caption: hasText ? clipped.text : undefined,
            caption_entities:
              hasText && supportsCustom ? toMessageEntities(clipped.entities) : undefined
          });
          if (post.media.length > 1) await this.publishRemainingMedia(channelId, post.media, 1);
          return { channelId: String(sent.chat.id), messageId: String(sent.message_id) };
        }
        if (media.kind === "audio") {
          const clipped = clipTelegramText(payload.text, payload.entities as TelegramEntity[], 1024);
          if (media.filename === "__voice__.ogg") {
            const sent = await this.bot.telegram.sendVoice(channelId, source, {
              caption: hasText ? clipped.text : undefined
            });
            if (post.media.length > 1) await this.publishRemainingMedia(channelId, post.media, 1);
            return { channelId: String(sent.chat.id), messageId: String(sent.message_id) };
          }
          const sent = await this.bot.telegram.sendAudio(channelId, source, {
            caption: hasText ? clipped.text : undefined,
            caption_entities:
              hasText && supportsCustom ? toMessageEntities(clipped.entities) : undefined
          });
          if (post.media.length > 1) await this.publishRemainingMedia(channelId, post.media, 1);
          return { channelId: String(sent.chat.id), messageId: String(sent.message_id) };
        }
        const clipped = clipTelegramText(payload.text, payload.entities as TelegramEntity[], 1024);
        const sent = await this.bot.telegram.sendDocument(channelId, source, {
          caption: hasText ? clipped.text : undefined,
          caption_entities:
            hasText && supportsCustom ? toMessageEntities(clipped.entities) : undefined
        });
        if (post.media.length > 1) await this.publishRemainingMedia(channelId, post.media, 1);
        return { channelId: String(sent.chat.id), messageId: String(sent.message_id) };
      }
    }

    const finalText = hasText ? payload.text : (post.rawText.trim() || "[empty]");
    const clipped = clipTelegramText(finalText, hasText ? (payload.entities as TelegramEntity[]) : [], 4096);
    const sent = await this.bot.telegram.sendMessage(channelId, clipped.text, {
      entities: hasText && supportsCustom ? toMessageEntities(clipped.entities) : undefined,
      link_preview_options: { is_disabled: true }
    });
    return { channelId: String(sent.chat.id), messageId: String(sent.message_id) };
  }

  async editMessage(channelId: string, messageId: string, post: PrimitivePost): Promise<void> {
    if (!isNumericId(channelId) || !isNumericId(messageId)) {
      throw new Error(`[telegram] invalid ids for edit: channel=${channelId} message=${messageId}`);
    }
    const supportsCustom = await this.supportsCustomEmojiInChat(channelId);
    const payload = renderTelegramFromPrimitive(post, {
      fallbackEmojiByCustomId: this.fallbackEmojiByCustomId,
      fallbackLabelByCustomId: this.fallbackLabelByCustomId,
      customEmojiMode: supportsCustom ? "entities" : "label"
    });
    if (post.media.length > 0) {
      const clipped = clipTelegramText(payload.text, payload.entities as TelegramEntity[], 1024);
      await this.bot.telegram.editMessageCaption(channelId, Number(messageId), undefined, clipped.text, {
        caption_entities: supportsCustom ? toMessageEntities(clipped.entities) : undefined
      });
      return;
    }
    const clipped = clipTelegramText(payload.text, payload.entities as TelegramEntity[], 4096);
    await this.bot.telegram.editMessageText(channelId, Number(messageId), undefined, clipped.text, {
      entities: supportsCustom ? toMessageEntities(clipped.entities) : undefined,
      link_preview_options: { is_disabled: true }
    });
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    if (!isNumericId(channelId) || !isNumericId(messageId)) {
      throw new Error(`[telegram] invalid ids for delete: channel=${channelId} message=${messageId}`);
    }
    await this.bot.telegram.deleteMessage(channelId, Number(messageId));
  }

  async downloadMediaForFluxer(post: PrimitivePost): Promise<FluxerUploadFile[]> {
    const result: FluxerUploadFile[] = [];
    for (const media of post.media) {
      if (!media.sourceFileId) {
        console.warn("[telegram] skip media without sourceFileId");
        continue;
      }
      try {
        const file = await this.bot.telegram.getFile(media.sourceFileId);
        if (!file.file_path) {
          console.warn(`[telegram] getFile returned empty path for ${media.sourceFileId}`);
          continue;
        }
        const url = `https://api.telegram.org/file/bot${config.telegramBotToken}/${file.file_path}`;
        const data = await this.downloadBufferWithRetry(url, 3, 20000);
        const filename = media.filename || file.file_path.split("/").pop() || `file-${Date.now()}`;
        const contentType = media.mimeType || this.detectMimeType(filename);
        result.push({ filename, contentType, data });
      } catch (error) {
        console.error(`[telegram] failed to download media ${media.sourceFileId}:`, error);
      }
    }
    return result;
  }

  private async downloadBufferWithRetry(
    url: string,
    attempts: number,
    timeoutMs: number
  ): Promise<Buffer> {
    let lastError: unknown;
    for (let i = 1; i <= attempts; i += 1) {
      try {
        return await this.downloadBuffer(url, timeoutMs);
      } catch (error) {
        lastError = error;
        if (i < attempts) await new Promise((r) => setTimeout(r, i * 400));
      }
    }
    throw lastError;
  }

  private downloadBuffer(url: string, timeoutMs: number): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const req = https.get(url, { timeout: timeoutMs }, (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`[telegram] file download failed ${status} for ${url}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => resolve(Buffer.concat(chunks)));
      });
      req.on("timeout", () => req.destroy(new Error(`[telegram] file download timeout ${timeoutMs}ms`)));
      req.on("error", reject);
    });
  }

  private fromMessage(type: BridgeEvent["type"], update: Update, msg: any): BridgeEvent | null {
    const channelId = String(msg.chat.id);
    if (config.telegramAllowedChannelIds.size > 0 && !config.telegramAllowedChannelIds.has(channelId)) {
      return null;
    }

    const text = extractTelegramText(msg);
    const entities = msg.poll ? undefined : ("entities" in msg ? msg.entities : "caption_entities" in msg ? msg.caption_entities : undefined);
    const parsed = parseTelegramText(text, entities as MessageEntity[] | undefined);

    const sanitizedRawText = stripMaxPromoFromText(text);

    const post: PrimitivePost = {
      platform: "telegram",
      channelId,
      messageId: String(msg.message_id),
      authorId: msg.sender_chat ? String(msg.sender_chat.id) : undefined,
      authorName: msg.sender_chat?.title,
      rawText: sanitizedRawText,
      plainText: parsed.plainText,
      links: parsed.links,
      emojis: parsed.emojis,
      media: normalizeMedia(msg),
      createdAt: new Date((msg.date ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
      updatedAt: type === "message.edit" ? new Date().toISOString() : undefined
    };

    return {
      key: `tg:${type}:${channelId}:${msg.message_id}:${update.update_id}`,
      type,
      platform: "telegram",
      channelId,
      messageId: String(msg.message_id),
      actorId: msg.from ? String(msg.from.id) : undefined,
      post
    };
  }

  private renderPrimitive(post: PrimitivePost): string {
    return renderPrimitiveText(post);
  }

  private detectMimeType(filename: string): string {
    const lower = filename.toLowerCase();
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".gif")) return "image/gif";
    if (lower.endsWith(".mp4")) return "video/mp4";
    return "application/octet-stream";
  }

  private async updateDecisionMessage(ctx: any, status: string): Promise<void> {
    const msg = ctx.callbackQuery?.message;
    if (!msg || typeof msg.message_id !== "number") return;
    const text = typeof msg.text === "string" ? msg.text : undefined;
    const caption = typeof msg.caption === "string" ? msg.caption : undefined;
    const base = text ?? caption ?? "Запрос";
    const nextText = `${base}\n\nСтатус: ${status}`;
    try {
      if (caption !== undefined && text === undefined) {
        await ctx.telegram.editMessageCaption(msg.chat.id, msg.message_id, undefined, nextText, {
          reply_markup: { inline_keyboard: [] }
        });
      } else {
        await ctx.telegram.editMessageText(msg.chat.id, msg.message_id, undefined, nextText, {
          reply_markup: { inline_keyboard: [] }
        });
      }
    } catch {
      // Ignore if message was already updated by another handler.
    }
  }

  private buildPublishKeyboard(
    publishRequestId: number,
    selected: Platform[],
    all: Platform[]
  ): Array<Array<{ text: string; callback_data: string }>> {
    const selectedCodes = this.encodePlatformCodes(selected);
    const allCodes = this.encodePlatformCodes(all);
    const toggles = all.map((platform) => {
      const enabled = selected.includes(platform);
      return {
        text: `${enabled ? "✅" : "⬜"} ${this.platformLabel(platform)}`,
        callback_data: `toggle_publish:${publishRequestId}:${this.platformToCode(platform)}:${selectedCodes}:${allCodes}`
      };
    });
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (let i = 0; i < toggles.length; i += 2) rows.push(toggles.slice(i, i + 2));
    rows.push([
      { text: "Опубликовать", callback_data: `approve_publish:${publishRequestId}:${selectedCodes}` },
      { text: "Отклонить", callback_data: `reject_publish:${publishRequestId}` }
    ]);
    return rows;
  }

  private platformLabel(platform: Platform): string {
    if (platform === "telegram") return "Telegram";
    if (platform === "fluxer") return "Fluxer";
    if (platform === "vk") return "VK";
    if (platform === "max") return "MAX";
    return platform;
  }

  private platformToCode(platform: Platform): "t" | "f" | "v" | "m" {
    if (platform === "telegram") return "t";
    if (platform === "fluxer") return "f";
    if (platform === "vk") return "v";
    return "m";
  }

  private codeToPlatform(code: string): Platform | null {
    if (code === "t") return "telegram";
    if (code === "f") return "fluxer";
    if (code === "v") return "vk";
    if (code === "m") return "max";
    return null;
  }

  private encodePlatformCodes(platforms: Platform[]): string {
    const out: string[] = [];
    for (const p of platforms) {
      const code = this.platformToCode(p);
      if (!out.includes(code)) out.push(code);
    }
    return out.join("");
  }

  private decodePlatformCodes(codes: string): Platform[] {
    const out: Platform[] = [];
    for (const c of codes.split("")) {
      const p = this.codeToPlatform(c);
      if (p && !out.includes(p)) out.push(p);
    }
    return out;
  }

  private async loadCustomEmojiFallbacks(): Promise<void> {
    try {
      const mapPath = path.resolve(process.cwd(), "src/config/telegram-custom-emojis.json");
      const byLabel = JSON.parse(fs.readFileSync(mapPath, "utf-8")) as Record<string, string>;
      for (const [label, id] of Object.entries(byLabel)) {
        this.fallbackLabelByCustomId.set(String(id), label);
      }
      const ids = Object.values(byLabel);
      if (ids.length === 0) return;

      const chunks: string[][] = [];
      for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));

      for (const chunk of chunks) {
        const stickers = (await this.bot.telegram.callApi("getCustomEmojiStickers", {
          custom_emoji_ids: chunk
        })) as Array<{ custom_emoji_id?: string; emoji?: string }>;
        for (const s of stickers) {
          const id = String(s.custom_emoji_id ?? "");
          const glyph = String(s.emoji ?? "");
          if (id && glyph) this.fallbackEmojiByCustomId.set(id, glyph);
        }
      }
    } catch (error) {
      console.error("[telegram] failed to preload custom emoji fallbacks:", error);
    }
  }

  private async supportsCustomEmojiInChat(chatId: string): Promise<boolean> {
    const cached = this.chatTypeCache.get(chatId);
    if (cached) return cached !== "channel";

    try {
      const chat = await this.bot.telegram.getChat(chatId);
      const type = "type" in chat ? String(chat.type ?? "") : "";
      if (type) this.chatTypeCache.set(chatId, type);
      return type !== "channel";
    } catch {
      return true;
    }
  }

  private async publishRemainingMedia(
    channelId: string,
    mediaList: PrimitiveMedia[],
    startIndex: number
  ): Promise<void> {
    for (let i = startIndex; i < mediaList.length; i += 1) {
      const media = mediaList[i];
      const source = media.sourceUrl || media.sourceFileId;
      if (!source) continue;
      if (media.kind === "photo") {
        await this.bot.telegram.sendPhoto(channelId, source);
      } else if (media.kind === "video") {
        if (media.filename === "__video_note__.mp4") {
          await this.bot.telegram.sendVideoNote(channelId, source);
        } else {
          await this.bot.telegram.sendVideo(channelId, source);
        }
      } else if (media.kind === "audio") {
        if (media.filename === "__voice__.ogg") {
          await this.bot.telegram.sendVoice(channelId, source);
        } else {
          await this.bot.telegram.sendAudio(channelId, source);
        }
      } else {
        await this.bot.telegram.sendDocument(channelId, source);
      }
    }
  }

  private isTelegramAdmin(userId: string): boolean {
    return config.telegramAdminUserIds.has(userId);
  }

  private checkRateLimit(userId: string, command: string): boolean {
    const now = Date.now();
    const userCooldowns = this.commandCooldowns.get(userId) || new Map<string, number>();
    const lastCommand = userCooldowns.get(command) || 0;
    if (now - lastCommand < 5000) return false;
    userCooldowns.set(command, now);
    this.commandCooldowns.set(userId, userCooldowns);
    return true;
  }

  private cleanupExpiredSetupStates(): void {
    const now = Date.now();
    for (const [userId, state] of this.setupPendingByUser.entries()) {
      if (now > state.expiresAt) this.setupPendingByUser.delete(userId);
    }
  }

  private async handleCfgShowCommand(userId: string): Promise<void> {
    const snapshot = getRuntimeConfigSnapshot();
    const lines = [
      "Текущие runtime-конфиги:",
      ...Object.entries(snapshot).map(([k, v]) => `- ${k} = ${v}`),
      "",
      "Команды:",
      "/cfg_set <key> <value>",
      "/kw_add <tag>, /kw_del <tag>, /kw_list"
    ];
    await this.sendPrivateMessage(userId, lines.join("\n"));
  }

  private async handleCfgSetCommand(userId: string, rawText: string): Promise<void> {
    const payload = rawText.replace(/^\/cfg_set(?:@\w+)?\s*/i, "");
    const [keyRaw, ...valueParts] = payload.split(/\s+/);
    const key = String(keyRaw || "").trim();
    const value = valueParts.join(" ").trim();
    if (!key || !value) {
      await this.sendPrivateMessage(userId, "Формат: /cfg_set <key> <value>");
      return;
    }

    const result = setRuntimeConfigValue(key, value);
    if (!result.ok) {
      await this.sendPrivateMessage(userId, `Ошибка: ${result.error || "не удалось применить настройку"}`);
      return;
    }
    this.persistSetting(key, value);
    await this.sendPrivateMessage(userId, `Сохранено: ${key} = ${value}`);
  }

  private async handleKeywordAddCommand(userId: string, rawText: string): Promise<void> {
    const tag = rawText.replace(/^\/kw_add(?:@\w+)?\s*/i, "").trim();
    if (!tag) {
      await this.sendPrivateMessage(userId, "Формат: /kw_add <tag>");
      return;
    }
    const updated = addIgnoredHashtag(tag);
    this.persistSetting("router.ignored_hashtags", updated.join(","));
    await this.sendPrivateMessage(userId, `Добавлено. Игнорируемые хэштеги: ${updated.join(", ") || "(пусто)"}`);
  }

  private async handleKeywordDelCommand(userId: string, rawText: string): Promise<void> {
    const tag = rawText.replace(/^\/kw_del(?:@\w+)?\s*/i, "").trim();
    if (!tag) {
      await this.sendPrivateMessage(userId, "Формат: /kw_del <tag>");
      return;
    }
    const updated = removeIgnoredHashtag(tag);
    this.persistSetting("router.ignored_hashtags", updated.join(","));
    await this.sendPrivateMessage(userId, `Удалено. Игнорируемые хэштеги: ${updated.join(", ") || "(пусто)"}`);
  }

  private async handleKeywordListCommand(userId: string): Promise<void> {
    const snapshot = getRuntimeConfigSnapshot();
    const tags = snapshot["router.ignored_hashtags"] || "";
    await this.sendPrivateMessage(
      userId,
      `Игнорируемые хэштеги: ${tags || "(пусто)"}\nignore_any_hashtag=${snapshot["router.ignore_any_hashtag"]}`
    );
  }

  private persistSetting(key: string, value: string): void {
    if (!this.db) return;
    this.db.setAppSetting(key, value);
  }

  private async handleNewBridgeCommand(userId: string): Promise<void> {
    if (!this.db) {
      await this.sendPrivateMessage(userId, "База данных не подключена, /new недоступен.");
      return;
    }
    const bridgeCode = this.db.createBridge(userId);
    await this.sendPrivateMessage(userId, `Создан новый мост: ${bridgeCode}`);
    await this.sendBridgeWizardMenu(userId, bridgeCode);
  }

  private async sendBridgeWizardMenu(userId: string, bridgeCode: string): Promise<void> {
    await this.bot.telegram.sendMessage(
      Number(userId),
      `Шаги настройки моста ${bridgeCode}:\n1) Нажми кнопку нужной сети\n2) Прочитай гайд, пришли: <channel_id> [all|text|media|links]\n3) Нажми "Проверить" для сети\n4) Когда всё ок — "Готово"`,
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "Telegram", callback_data: `setup_bind:${bridgeCode}:telegram` },
              { text: "Проверить Telegram", callback_data: `setup_check:${bridgeCode}:telegram` }
            ],
            [
              { text: "Fluxer", callback_data: `setup_bind:${bridgeCode}:fluxer` },
              { text: "Проверить Fluxer", callback_data: `setup_check:${bridgeCode}:fluxer` }
            ],
            [
              { text: "VK", callback_data: `setup_bind:${bridgeCode}:vk` },
              { text: "Проверить VK", callback_data: `setup_check:${bridgeCode}:vk` }
            ],
            [
              { text: "MAX", callback_data: `setup_bind:${bridgeCode}:max` },
              { text: "Проверить MAX", callback_data: `setup_check:${bridgeCode}:max` }
            ],
            [{ text: "Готово", callback_data: `setup_done:${bridgeCode}` }]
          ]
        }
      }
    );
  }

  private async sendPlatformGuide(userId: string, bridgeCode: string, platform: Platform): Promise<void> {
    const filterHint = "Фильтр: all(всё), text(только текст), media(только медиа), links(только ссылки)";
    let body = "";
    if (platform === "telegram") {
      body =
        "Telegram:\n" +
        "- Добавь бота в канал/чат\n" +
        "- Выдай боту права администратора на публикацию\n" +
        "- Токен через BotFather -> /newbot (TELEGRAM_BOT_TOKEN)\n" +
        "Пришли: <channel_id> [all|text|media|links]";
    } else if (platform === "fluxer") {
      body =
        "Fluxer:\n" +
        "- Создай bot token в кабинете Fluxer\n" +
        "- Добавь бота в нужный канал с правом писать\n" +
        "- Токен: FLUXER_BOT_TOKEN\n" +
        "Пришли: <channel_id> [all|text|media|links]";
    } else if (platform === "vk") {
      body =
        "VK:\n" +
        "- Получи token сообщества/приложения с правами wall, photos, video, docs, groups, polls\n" +
        "- Убедись, что бот/токен имеет доступ к группе\n" +
        "- Токен: VK_ACCESS_TOKEN\n" +
        "Пришли: <owner_id> [all|text|media|links] (обычно -123456789)";
    } else {
      body =
        "MAX:\n" +
        "- Создай bot token в MAX\n" +
        "- Добавь бота в канал с правом публикации\n" +
        "- Токен: MAX_BOT_TOKEN\n" +
        "Пришли: <channel_id> [all|text|media|links]";
    }
    await this.sendPrivateMessage(
      userId,
      `Мост ${bridgeCode}. Настройка ${this.platformLabel(platform)}.\n${body}\n${filterHint}`
    );
  }

  private async handleSetupBindingInput(
    userId: string,
    input: string,
    bridgeCode: string,
    platform: Platform
  ): Promise<void> {
    if (!this.db || !this.db.isBridgeOwner(bridgeCode, userId)) {
      await this.sendPrivateMessage(userId, "Нет доступа к мосту.");
      return;
    }
    const [channelIdRaw, filterRaw] = input.trim().split(/\s+/, 2);
    const channelId = String(channelIdRaw || "").trim();
    const filterMode = this.parseFilterMode(filterRaw);
    if (!channelId || !this.validateChannelId(platform, channelId)) {
      await this.sendPrivateMessage(
        userId,
        "Неверный формат channel_id. Проверьте значение и попробуйте снова."
      );
      return;
    }
    this.db.upsertBridgeResource(bridgeCode, platform, channelId, filterMode);
    await this.sendPrivateMessage(
      userId,
      `Сохранено: ${bridgeCode} -> ${platform}:${channelId} (filter=${filterMode})`
    );
    await this.sendBridgeWizardMenu(userId, bridgeCode);
  }

  private async checkPlatformSetup(userId: string, bridgeCode: string, platform: Platform): Promise<void> {
    if (!this.db) return;
    const resources = this.db.getBridgeResources(bridgeCode).filter((r) => r.platform === platform);
    if (resources.length === 0) {
      await this.sendPrivateMessage(
        userId,
        `${this.platformLabel(platform)}: ресурс ещё не привязан. Сначала нажми кнопку сети и пришли channel_id.`
      );
      return;
    }

    const lines: string[] = [`Проверка ${this.platformLabel(platform)} для ${bridgeCode}:`];
    if (platform === "telegram") {
      const me = await this.bot.telegram.getMe();
      lines.push(`- token: ok (@${me.username || "unknown"})`);
      for (const r of resources) {
        const state = await this.getTelegramAdminState(r.channelId, me.id);
        lines.push(`- channel ${r.channelId}: ${state.label}`);
      }
    } else if (platform === "fluxer") {
      const selfCheck = await this.checkBotApiAccess(`${config.fluxerApiBase}/users/@me`, config.fluxerBotToken);
      lines.push(`- token/api: ${selfCheck}`);
      for (const r of resources) {
        const access = await this.checkBotApiAccess(
          `${config.fluxerApiBase}/channels/${r.channelId}`,
          config.fluxerBotToken
        );
        lines.push(`- channel ${r.channelId}: ${access}`);
      }
    } else if (platform === "vk") {
      if (!config.vkEnabled || !config.vkAccessToken) {
        lines.push("- token/api: не настроен (VK_ENABLED/VK_ACCESS_TOKEN)");
      } else {
        lines.push("- token/api: ok");
        for (const r of resources) {
          const state = await this.getVkAdminState(r.channelId);
          lines.push(`- channel ${r.channelId}: ${state.label}`);
        }
      }
    } else {
      if (!config.maxEnabled || !config.maxBotToken) {
        lines.push("- token/api: не настроен (MAX_ENABLED/MAX_BOT_TOKEN)");
      } else {
        const tokenCheck = await this.checkBotApiAccess(`${config.maxApiBase}/users/@me`, config.maxBotToken);
        lines.push(`- token/api: ${tokenCheck}`);
        for (const r of resources) {
          const access = await this.checkBotApiAccess(`${config.maxApiBase}/channels/${r.channelId}`, config.maxBotToken);
          lines.push(`- channel ${r.channelId}: ${access}`);
        }
      }
    }
    await this.sendPrivateMessage(userId, lines.join("\n"));
  }

  private async sendBridgeSummary(userId: string, bridgeCode: string): Promise<void> {
    if (!this.db || !this.db.isBridgeOwner(bridgeCode, userId)) {
      await this.sendPrivateMessage(userId, "Нет доступа к мосту.");
      return;
    }
    const resources = this.db.getBridgeResources(bridgeCode);
    if (resources.length === 0) {
      await this.sendPrivateMessage(userId, `Мост ${bridgeCode} пустой.`);
      return;
    }
    const lines = resources.map(
      (r) => `- ${this.platformLabel(r.platform)}: ${r.channelId} (filter=${r.filterMode})`
    );
    await this.sendPrivateMessage(userId, `Мост ${bridgeCode} настроен:\n${lines.join("\n")}`);
  }

  private parseFilterMode(raw: string | undefined): BridgeFilterMode {
    if (!raw) return "all";
    const v = raw.trim().toLowerCase();
    if (v === "text" || v === "media" || v === "links") return v;
    return "all";
  }

  private validateChannelId(platform: Platform, channelId: string): boolean {
    const patterns: Record<Platform, RegExp> = {
      telegram: /^(-100\d{10}|\d{6,15}|@\w{4,32})$/,
      fluxer: /^\d{15,20}$/,
      vk: /^-?\d{6,12}$/,
      max: /^[a-zA-Z0-9_-]{8,64}$/
    };
    return patterns[platform].test(channelId);
  }

  private isBotCommand(input: string, command: string): boolean {
    return new RegExp(`^\\/${command}(?:@\\w+)?(?:\\s|$)`, "i").test(input.trim());
  }

  private async handleStatusCommand(ctx: any): Promise<void> {
    const me = await this.bot.telegram.getMe();
    const channels = this.collectConfiguredChannels();
    const lines: string[] = [];

    lines.push(`Бот: @${me.username || "unknown"} (id=${me.id})`);
    lines.push("");

    lines.push("Telegram:");
    if (channels.telegram.size === 0) {
      lines.push("- не настроено");
    } else {
      const ids = Array.from(channels.telegram).sort((a, b) => a.localeCompare(b));
      for (const channelId of ids) {
        const state = await this.getTelegramAdminState(channelId, me.id);
        const titlePart = state.title ? ` | ${state.title}` : "";
        lines.push(
          `- ${channelId} | ${state.label}${titlePart} | ${this.buildChannelLink("telegram", channelId)}`
        );
      }
    }
    lines.push("");

    lines.push("VK:");
    if (channels.vk.size === 0) {
      lines.push("- не настроено");
    } else if (!config.vkEnabled || !config.vkAccessToken) {
      for (const channelId of Array.from(channels.vk).sort((a, b) => a.localeCompare(b))) {
        lines.push(`- ${channelId} | API не настроен | ${this.buildChannelLink("vk", channelId)}`);
      }
    } else {
      const ids = Array.from(channels.vk).sort((a, b) => a.localeCompare(b));
      for (const channelId of ids) {
        const state = await this.getVkAdminState(channelId);
        const namePart = state.name ? ` | ${state.name}` : "";
        lines.push(`- ${channelId} | ${state.label}${namePart} | ${state.link}`);
      }
    }
    lines.push("");

    lines.push("Fluxer:");
    if (channels.fluxer.size === 0) {
      lines.push("- не настроено");
    } else {
      const ids = Array.from(channels.fluxer).sort((a, b) => a.localeCompare(b));
      for (const channelId of ids) {
        const access = await this.checkBotApiAccess(
          `${config.fluxerApiBase}/channels/${channelId}`,
          config.fluxerBotToken
        );
        lines.push(`- ${channelId} | ${access} | ${this.buildChannelLink("fluxer", channelId)}`);
      }
    }
    lines.push("");

    lines.push("MAX:");
    if (channels.max.size === 0) {
      lines.push("- не настроено");
    } else if (!config.maxEnabled || !config.maxBotToken) {
      for (const channelId of Array.from(channels.max).sort((a, b) => a.localeCompare(b))) {
        lines.push(`- ${channelId} | API не настроен | ${this.buildChannelLink("max", channelId)}`);
      }
    } else {
      const ids = Array.from(channels.max).sort((a, b) => a.localeCompare(b));
      for (const channelId of ids) {
        const access = await this.checkBotApiAccess(
          `${config.maxApiBase}/channels/${channelId}`,
          config.maxBotToken
        );
        lines.push(`- ${channelId} | ${access} | ${this.buildChannelLink("max", channelId)}`);
      }
    }
    lines.push("");

    lines.push("Бриджи и направления:");
    const bridgeLines = this.buildBridgeDirectionLines();
    if (bridgeLines.length === 0) lines.push("- не настроено");
    else lines.push(...bridgeLines.map((v) => `- ${v}`));

    await this.sendChunkedMessage(ctx.message.chat.id, lines.join("\n"));
  }

  private async handleEmodjiCommand(ctx: any): Promise<void> {
    const entries = Array.from(this.fallbackLabelByCustomId.entries())
      .map(([id, label]) => ({
        id,
        label,
        fallback: this.fallbackEmojiByCustomId.get(id) || label
      }))
      .sort((a, b) => a.label.localeCompare(b.label, "ru"));

    if (entries.length === 0) {
      await this.bot.telegram.sendMessage(ctx.message.chat.id, "Нет привязанных эмоджи.");
      return;
    }

    const lines = ["Привязанные эмоджи:"];
    let idx = 1;
    for (const item of entries) {
      lines.push(`${idx}. ${item.label} | tg_id=${item.id} | fallback=${item.fallback}`);
      idx += 1;
    }
    await this.sendChunkedMessage(ctx.message.chat.id, lines.join("\n"));
  }

  private collectConfiguredChannels(): Record<Platform, Set<string>> {
    const channels: Record<Platform, Set<string>> = {
      telegram: new Set(config.telegramAllowedChannelIds),
      fluxer: new Set(config.fluxerAllowedChannelIds),
      vk: new Set(config.vkAllowedChannelIds),
      max: new Set(config.maxAllowedChannelIds)
    };

    for (const [tg, fx] of config.channelBindings.entries()) {
      channels.telegram.add(tg);
      channels.fluxer.add(fx);
    }

    for (const row of config.channelMatrix.values()) {
      for (const platform of ["telegram", "fluxer", "vk", "max"] as Platform[]) {
        const id = row[platform];
        if (id) channels[platform].add(id);
      }
    }

    return channels;
  }

  private buildBridgeDirectionLines(): string[] {
    const out = new Set<string>();

    for (const [groupId, row] of config.channelMatrix.entries()) {
      const present = (["telegram", "fluxer", "vk", "max"] as Platform[])
        .filter((p) => Boolean(row[p]))
        .map((p) => ({ platform: p, id: row[p] as string }));
      for (const source of present) {
        const targets = present.filter((t) => t.platform !== source.platform);
        if (targets.length === 0) continue;
        out.add(
          `${groupId}: ${source.platform}:${source.id} -> ${targets
            .map((t) => `${t.platform}:${t.id}`)
            .join(", ")}`
        );
      }
    }

    for (const [tg, fx] of config.channelBindings.entries()) {
      out.add(`legacy: telegram:${tg} -> fluxer:${fx}`);
      out.add(`legacy: fluxer:${fx} -> telegram:${tg}`);
    }

    return Array.from(out).sort((a, b) => a.localeCompare(b));
  }

  private buildChannelLink(platform: Platform, channelId: string): string {
    if (platform === "fluxer") return `https://fluxer.app/channels/${channelId}`;
    if (platform === "max") return `https://max.ru/channels/${channelId}`;
    if (platform === "vk") {
      const owner = Number(channelId);
      if (Number.isFinite(owner) && owner < 0) return `https://vk.com/club${Math.abs(owner)}`;
      return `https://vk.com/public${channelId}`;
    }
    if (channelId.startsWith("-100")) return `https://t.me/c/${channelId.slice(4)}`;
    if (channelId.startsWith("@")) return `https://t.me/${channelId.slice(1)}`;
    if (/^[a-zA-Z0-9_]{4,}$/.test(channelId)) return `https://t.me/${channelId}`;
    return `tg://resolve?domain=${channelId}`;
  }

  private async getTelegramAdminState(
    channelId: string,
    botId: number
  ): Promise<{ label: string; title?: string }> {
    try {
      const member = await this.bot.telegram.getChatMember(channelId, botId);
      const status = "status" in member ? String(member.status ?? "") : "";
      let title: string | undefined;
      try {
        const chat = await this.bot.telegram.getChat(channelId);
        title = "title" in chat ? String(chat.title ?? "") : "";
      } catch {
        // ignore
      }
      if (status === "administrator" || status === "creator") {
        return { label: `админ (${status})`, title };
      }
      if (status) return { label: `не админ (${status})`, title };
      return { label: "неизвестно", title };
    } catch (error: any) {
      const desc = String(error?.description || error?.message || "ошибка");
      return { label: `проверка не удалась (${desc})` };
    }
  }

  private async getVkAdminState(
    channelId: string
  ): Promise<{ label: string; link: string; name?: string }> {
    const raw = channelId.trim();
    const groupId = raw.startsWith("-") ? raw.slice(1) : raw;
    try {
      const response = await this.vkApiRequest<any[]>("groups.getById", {
        group_ids: groupId,
        fields: "is_admin,admin_level,screen_name,name"
      });
      const item = Array.isArray(response) ? response[0] : undefined;
      const screenName = typeof item?.screen_name === "string" ? item.screen_name : "";
      const id = Number(item?.id);
      const link = screenName
        ? `https://vk.com/${screenName}`
        : Number.isFinite(id)
        ? `https://vk.com/club${id}`
        : this.buildChannelLink("vk", channelId);
      const admin = Number(item?.is_admin) === 1;
      const adminLevel = Number(item?.admin_level);
      const levelPart = admin && Number.isFinite(adminLevel) ? `, level=${adminLevel}` : "";
      return {
        label: admin ? `админ${levelPart}` : "не админ",
        link,
        name: typeof item?.name === "string" ? item.name : undefined
      };
    } catch (error: any) {
      const desc = String(error?.message || "ошибка");
      return {
        label: `проверка не удалась (${desc})`,
        link: this.buildChannelLink("vk", channelId)
      };
    }
  }

  private async vkApiRequest<T = unknown>(method: string, params: Record<string, string>): Promise<T> {
    const qp = new URLSearchParams({
      access_token: String(config.vkAccessToken || ""),
      v: config.vkApiVersion
    });
    for (const [k, v] of Object.entries(params)) {
      if (v !== "") qp.set(k, v);
    }

    const res = await fetch(`${config.vkApiBase}/${method}?${qp.toString()}`);
    const payload = (await res.json()) as { error?: unknown; response?: T };
    if (!res.ok || payload?.error) {
      throw new Error(`[vk] ${method} failed: ${JSON.stringify(payload?.error || payload)}`);
    }
    return payload.response as T;
  }

  private async checkBotApiAccess(url: string, botToken: string): Promise<string> {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bot ${botToken}` }
      });
      if (res.ok) return "доступ есть";
      return `нет доступа (${res.status})`;
    } catch {
      return "проверка недоступна";
    }
  }

  private async sendChunkedMessage(chatId: number, text: string): Promise<void> {
    const limit = 3900;
    const chunks: string[] = [];
    let current = "";
    for (const line of text.split("\n")) {
      if ((current + "\n" + line).length > limit) {
        chunks.push(current);
        current = line;
      } else {
        current = current ? `${current}\n${line}` : line;
      }
    }
    if (current) chunks.push(current);
    for (const chunk of chunks) {
      await this.bot.telegram.sendMessage(chatId, chunk, {
        link_preview_options: { is_disabled: true }
      });
    }
  }
}

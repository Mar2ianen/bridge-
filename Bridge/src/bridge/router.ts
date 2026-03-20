import { BridgeDb } from "../db.js";
import type { BridgeEvent, Platform } from "../types.js";
import { FluxerAdapter } from "../adapters/fluxer.js";
import { TelegramAdapter } from "../adapters/telegram.js";
import { VkAdapter } from "../adapters/vk.js";
import { MaxAdapter } from "../adapters/max.js";
import { config } from "../config.js";
import { renderPrimitiveText } from "../normalizer/render.js";
import { getRuntimeConfig } from "../runtime-config.js";

type TargetRoute = {
  targetPlatform: Platform;
  targetChannelId: string;
  filterMode: "all" | "text" | "media" | "links";
};

export class BridgeRouter {
  constructor(
    private readonly db: BridgeDb,
    private readonly tg: TelegramAdapter,
    private readonly fluxer: FluxerAdapter,
    private readonly vk: VkAdapter,
    private readonly max: MaxAdapter
  ) {}

  async handle(event: BridgeEvent): Promise<void> {
    if (!this.db.rememberEvent(event.key)) return;

    if (this.isMaybeResourceSwitchCommand(event)) {
      if (!this.isDecisionEventAllowed(event)) return;
      await this.handleResourceSwitchCommand(event);
      return;
    }

    if (this.isPublishDecisionCommand(event)) {
      if (!this.isDecisionEventAllowed(event)) return;
      await this.handlePublishDecision(event);
      return;
    }

    if (this.isDeleteDecisionCommand(event)) {
      if (!this.isDecisionEventAllowed(event)) return;
      await this.handleDeleteDecision(event);
      return;
    }

    // Never mirror regular content from the dedicated Fluxer approvals channel.
    if (
      event.platform === "fluxer" &&
      config.fluxerApprovalChannelId &&
      event.channelId === config.fluxerApprovalChannelId
    ) {
      return;
    }

    if (!this.db.isChannelEnabled(event.platform, event.channelId)) {
      return;
    }

    if (event.type === "message.delete") {
      const approverId = this.resolveApproverId(event.actorId);
      if (!approverId) return;
      const requestId = this.db.createDeleteRequest(
        event.platform,
        event.channelId,
        event.messageId,
        approverId
      );

      if (event.platform === "telegram") {
        try {
          await this.withRetry(
            () => this.tg.sendDeleteApprovalPrompt(approverId, requestId),
            `tg.sendDeleteApprovalPrompt:${requestId}`
          );
        } catch (error) {
          console.error("[bridge] failed to send TG delete approval prompt:", error);
        }
      }
      return;
    }

    if (!event.post) return;
    if (this.shouldSkipByHashtag(event)) return;
    await this.syncFromOrigin(event);
  }

  private async syncFromOrigin(event: BridgeEvent): Promise<void> {
    if (!event.post) return;

    if (event.type === "message.new") {
      const targetRoutes = this.getTargetRoutes(event.platform, event.channelId);
      if (targetRoutes.length === 0) return;

      if (config.requirePublishApproval) {
        if (this.db.hasPublishRequest(event.platform, event.channelId, event.messageId)) {
          return;
        }
        const approverId = this.resolveApproverId(event.actorId);
        if (!approverId) return;
        const preferredTargets = this.db.getPublishTargetPreference(
          approverId,
          event.platform,
          event.channelId
        );
        const availableTargets = Array.from(new Set(targetRoutes.map((r) => r.targetPlatform)));
        const selectedTargets = preferredTargets
          ? preferredTargets.filter((p) => availableTargets.includes(p))
          : undefined;
        const requestId = this.db.createPublishRequest(
          event.platform,
          event.channelId,
          event.messageId,
          approverId,
          event.post
        );
        try {
          await this.withRetry(
            () =>
              this.tg.sendPublishApprovalPrompt(
                approverId,
                requestId,
                event.post!,
                availableTargets,
                selectedTargets
              ),
            `tg.sendPublishApprovalPrompt:${requestId}`
          );
        } catch (error) {
          console.error("[bridge] failed to send TG publish approval prompt:", error);
        }
        const preview = this.buildPreview(event.post);
        if (config.fluxerApprovalChannelId) {
          await this.withRetry(
            () => this.fluxer.sendPublishApprovalPrompt(config.fluxerApprovalChannelId!, requestId, preview),
            `fluxer.sendPublishApprovalPrompt:${requestId}`
          );
        }
        return;
      }

      await this.publishToMappedTargets(event.platform, event.channelId, event.messageId, event.post);
      return;
    }

    const targets = this.db.getTargets(event.platform, event.channelId, event.messageId);
    for (const target of targets) {
      await this.editOnTarget(target.targetPlatform, target.targetChannelId, target.targetMessageId, event.post);
    }
  }

  private isDeleteDecisionCommand(event: BridgeEvent): boolean {
    if (!event.post) return false;
    const parsed = this.parseDecisionCommand(event.post.plainText);
    return parsed?.kind === "delete";
  }

  private isPublishDecisionCommand(event: BridgeEvent): boolean {
    if (!event.post) return false;
    const parsed = this.parseDecisionCommand(event.post.plainText);
    return parsed?.kind === "publish";
  }

  private isMaybeResourceSwitchCommand(event: BridgeEvent): boolean {
    if (!event.post) return false;
    return /^\/(on|off)(?:@\w+)?(?:\s|$)/i.test(event.post.plainText.trim());
  }

  private async handlePublishDecision(event: BridgeEvent): Promise<void> {
    if (!event.post) return;
    const parsed = this.parseDecisionCommand(event.post.plainText);
    if (!parsed || parsed.kind !== "publish") return;
    const requestId = parsed.id;

    const req = this.db.getPublishRequest(requestId);
    if (!req || req.status !== "pending") return;
    if (!this.canApprove(event.platform, req.originActorId, event.actorId)) return;

    if (event.actorId && parsed.targetPlatforms && parsed.targetPlatforms.length > 0) {
      this.db.setPublishTargetPreference(
        event.actorId,
        req.originPlatform,
        req.originChannelId,
        parsed.targetPlatforms
      );
    }

    const approved = parsed.approved;
    const taken = this.db.resolvePublishRequest(requestId, approved);
    if (!taken) return;
    if (!approved) return;

    await this.publishToMappedTargets(
      req.originPlatform,
      req.originChannelId,
      req.originMessageId,
      req.post,
      parsed.targetPlatforms
    );
  }

  private async handleDeleteDecision(event: BridgeEvent): Promise<void> {
    if (!event.post) return;
    const parsed = this.parseDecisionCommand(event.post.plainText);
    if (!parsed || parsed.kind !== "delete") return;
    const requestId = parsed.id;

    const req = this.db.getDeleteRequest(requestId);
    if (!req || req.status !== "pending") return;
    if (!this.canApprove(event.platform, req.originActorId, event.actorId)) return;

    const approved = parsed.approved;
    const taken = this.db.resolveDeleteRequest(requestId, approved);
    if (!taken) return;
    if (!approved) return;

    const targets = this.db.getTargets(req.originPlatform, req.originChannelId, req.originMessageId);
    for (const target of targets) {
      if (target.targetPlatform === "telegram") {
        await this.withRetry(
          () => this.tg.deleteMessage(target.targetChannelId, target.targetMessageId),
          `tg.deleteMessage:${target.targetChannelId}:${target.targetMessageId}`
        );
      } else if (target.targetPlatform === "fluxer") {
        await this.withRetry(
          () => this.fluxer.deleteMessage(target.targetChannelId, target.targetMessageId),
          `fluxer.deleteMessage:${target.targetChannelId}:${target.targetMessageId}`
        );
      } else if (target.targetPlatform === "vk") {
        await this.withRetry(
          () => this.vk.deleteMessage(target.targetChannelId, target.targetMessageId),
          `vk.deleteMessage:${target.targetChannelId}:${target.targetMessageId}`
        );
      } else {
        await this.withRetry(
          () => this.max.deleteMessage(target.targetChannelId, target.targetMessageId),
          `max.deleteMessage:${target.targetChannelId}:${target.targetMessageId}`
        );
      }
    }
  }

  private async handleResourceSwitchCommand(event: BridgeEvent): Promise<void> {
    if (!event.post || !event.actorId) return;
    const parsed = this.parseResourceSwitchCommand(event.post.plainText);
    const hint = "Формат: /on <telegram|fluxer|vk|max> <channel_id> или /off <...>";
    if (!parsed) {
      await this.withRetry(
        () => this.tg.sendPrivateMessage(event.actorId!, `Не понял команду.\n${hint}`),
        `tg.sendPrivateMessage:resource-switch-help:${event.actorId}`
      );
      return;
    }

    this.db.setChannelEnabled(parsed.platform, parsed.channelId, parsed.enabled);
    const humanState = parsed.enabled ? "включен" : "выключен";
    await this.withRetry(
      () =>
        this.tg.sendPrivateMessage(
          event.actorId!,
          `Ресурс ${parsed.platform}:${parsed.channelId} ${humanState}.\n${hint}`
        ),
      `tg.sendPrivateMessage:resource-switch:${event.actorId}`
    );
  }

  private saveBidirectionalLink(
    sourcePlatform: Platform,
    sourceChannelId: string,
    sourceMessageId: string,
    targetPlatform: Platform,
    targetChannelId: string,
    targetMessageId: string
  ): void {
    this.db.upsertMessageLink({
      sourcePlatform,
      sourceChannelId,
      sourceMessageId,
      targetPlatform,
      targetChannelId,
      targetMessageId
    });
    this.db.upsertMessageLink({
      sourcePlatform: targetPlatform,
      sourceChannelId: targetChannelId,
      sourceMessageId: targetMessageId,
      targetPlatform: sourcePlatform,
      targetChannelId: sourceChannelId,
      targetMessageId: sourceMessageId
    });
  }

  private resolveApproverId(actorId: string | undefined): string | undefined {
    const resolved = actorId ?? config.approvalFallbackUserId;
    if (!resolved) {
      console.warn(
        "[router] cannot resolve approver: no actorId and no APPROVAL_FALLBACK_USER_ID configured"
      );
    }
    return resolved;
  }

  private isDecisionEventAllowed(event: BridgeEvent): boolean {
    if (!event.post) return false;
    if (event.platform === "telegram") {
      // Decision commands are accepted only in private chat with the bot.
      return Boolean(
        event.actorId &&
          event.channelId === event.actorId &&
          config.telegramAdminUserIds.has(event.actorId)
      );
    }
    if (event.platform === "fluxer") {
      if (!config.fluxerApprovalChannelId || event.channelId !== config.fluxerApprovalChannelId) {
        return false;
      }
      if (!event.actorId) return false;
      const parsed = this.parseDecisionCommand(event.post.plainText);
      if (!parsed) return false;
      if (parsed.kind === "publish") {
        const req = this.db.getPublishRequest(parsed.id);
        if (!req) return false;
        if (!req.originActorId) return true;
        if (req.originActorId === event.actorId) return true;
        return config.telegramAdminUserIds.has(event.actorId);
      }
      const req = this.db.getDeleteRequest(parsed.id);
      if (!req) return false;
      if (!req.originActorId) return true;
      if (req.originActorId === event.actorId) return true;
      return config.telegramAdminUserIds.has(event.actorId);
    }
    return false;
  }

  private canApprove(
    decisionPlatform: Platform,
    expectedActorId: string | undefined,
    actualActorId: string | undefined
  ): boolean {
    if (decisionPlatform === "fluxer") {
      // Approval channel itself is access-controlled in Fluxer.
      return true;
    }
    if (!actualActorId || !config.telegramAdminUserIds.has(actualActorId)) {
      return false;
    }
    // Fallback approver can resolve any pending request in Telegram private chat.
    if (actualActorId && config.approvalFallbackUserId && actualActorId === config.approvalFallbackUserId) {
      return true;
    }
    if (!expectedActorId) return true;
    if (!actualActorId) return false;
    return expectedActorId === actualActorId;
  }

  private buildPreview(post: NonNullable<BridgeEvent["post"]>): string {
    const rendered = renderPrimitiveText(post);
    const compact = rendered.replace(/\s+/g, " ").trim();
    if (compact.length <= 350) return compact;
    return `${compact.slice(0, 350)}...`;
  }

  private parseDecisionCommand(
    input: string
  ): {
    kind: "publish" | "delete";
    approved: boolean;
    id: number;
    targetPlatforms?: Platform[];
  } | null {
    const text = input.trim();

    const short = text.match(/^([+-])\s*(\d+)(?:\s+([tfvm]+))?$/i);
    if (short) {
      return {
        kind: "publish",
        approved: short[1] === "+",
        id: Number(short[2]),
        targetPlatforms: short[3] ? this.decodeTargetCodes(short[3]) : undefined
      };
    }

    const match = text.match(
      /\/?(approve|reject)_(publish|delete)\s+(\d+)(?:\s+([tfvm]+))?/i
    );
    if (!match) return null;
    return {
      approved: match[1].toLowerCase() === "approve",
      kind: match[2].toLowerCase() === "publish" ? "publish" : "delete",
      id: Number(match[3]),
      targetPlatforms: match[4] ? this.decodeTargetCodes(match[4]) : undefined
    };
  }

  private parseResourceSwitchCommand(
    input: string
  ): { enabled: boolean; platform: Platform; channelId: string } | null {
    const text = input.trim();
    const m = text.match(/^\/(on|off)(?:@\w+)?\s+(telegram|fluxer|vk|max)\s+(.+)$/i);
    if (!m) return null;
    const enabled = m[1].toLowerCase() === "on";
    const platform = m[2].toLowerCase() as Platform;
    const channelId = m[3].trim();
    if (!channelId) return null;
    return { enabled, platform, channelId };
  }

  private async withRetry<T>(fn: () => Promise<T>, label: string, maxAttempts = 3): Promise<T> {
    let attempt = 0;
    let delayMs = 400;
    let lastError: unknown;
    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        return await fn();
      } catch (error) {
        lastError = error;
        if (!this.isRetryableError(error)) {
          console.error(`[bridge] non-retryable error for ${label}:`, error);
          throw error;
        }
        if (attempt >= maxAttempts) break;
        console.error(`[bridge] retry ${attempt}/${maxAttempts} failed for ${label}:`, error);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs *= 2;
      }
    }
    throw lastError;
  }

  private isRetryableError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("401") || message.includes("403")) return false;
    if (message.includes("404")) return false;
    if (message.includes("429")) return true;
    if (/\b5\d{2}\b/.test(message)) return true;
    return true;
  }

  private async publishToMappedTargets(
    originPlatform: Platform,
    originChannelId: string,
    originMessageId: string,
    post: BridgeEvent["post"],
    targetFilter?: Platform[]
  ): Promise<void> {
    if (!post) return;
    const targets = this.getTargetRoutes(originPlatform, originChannelId);
    const allowed = targetFilter ? new Set(targetFilter) : null;
    for (const route of targets) {
      const targetPlatform = route.targetPlatform;
      const targetChannelId = route.targetChannelId;
      if (allowed && !allowed.has(targetPlatform)) continue;
      if (this.db.hasTarget(originPlatform, originChannelId, originMessageId, targetPlatform)) {
        continue;
      }

      const filteredPost = this.applyFilter(post, route.filterMode);
      if (!filteredPost) {
        console.warn(
          `[bridge] пропуск публикации в ${this.platformName(targetPlatform)}: фильтр ${route.filterMode} дал пустой пост`
        );
        continue;
      }

      const warnings = this.describeTransferLimitations(filteredPost, targetPlatform);
      if (warnings.length > 0) {
        console.warn(
          `[bridge] формат частично переносим в ${this.platformName(targetPlatform)}: ${warnings.join("; ")}`
        );
      }

      const published = await this.publishToTarget(targetPlatform, targetChannelId, filteredPost, originPlatform);
      this.saveBidirectionalLink(
        originPlatform,
        originChannelId,
        originMessageId,
        targetPlatform,
        published.channelId,
        published.messageId
      );

      const link = this.buildPostUrl(targetPlatform, published.channelId, published.messageId);
      console.info(`[bridge] пост в ${this.platformName(targetPlatform)} готов: ${link}`);
    }
  }

  private applyFilter(
    post: NonNullable<BridgeEvent["post"]>,
    mode: "all" | "text" | "media" | "links"
  ): NonNullable<BridgeEvent["post"]> | null {
    if (mode === "all") return post;
    if (mode === "text") {
      return {
        ...post,
        media: []
      };
    }
    if (mode === "media") {
      if (post.media.length === 0) return null;
      return {
        ...post,
        rawText: "",
        plainText: "",
        links: [],
        emojis: []
      };
    }
    const linkText = post.links.map((l) => l.url).join("\n").trim();
    if (!linkText) return null;
    return {
      ...post,
      rawText: linkText,
      plainText: linkText,
      media: [],
      emojis: []
    };
  }

  private async publishToTarget(
    targetPlatform: Platform,
    targetChannelId: string,
    post: NonNullable<BridgeEvent["post"]>,
    originPlatform: Platform
  ): Promise<{ channelId: string; messageId: string }> {
    if (targetPlatform === "telegram") {
      return this.withRetry(
        () => this.tg.publishFromPrimitive(post, targetChannelId),
        `tg.publishFromPrimitive:${targetChannelId}`
      );
    }
    if (targetPlatform === "fluxer") {
      const files =
        originPlatform === "telegram"
          ? await this.withRetry(
              () => this.tg.downloadMediaForFluxer(post),
              `tg.downloadMediaForFluxer:${post.channelId}:${post.messageId}`
            )
          : [];
      return this.withRetry(
        () => this.fluxer.publishFromPrimitive(post, targetChannelId, files),
        `fluxer.publishFromPrimitive:${targetChannelId}`
      );
    }
    if (targetPlatform === "vk") {
      return this.withRetry(
        () => this.vk.publishFromPrimitive(post, targetChannelId),
        `vk.publishFromPrimitive:${targetChannelId}`
      );
    }
    return this.withRetry(
      () => this.max.publishFromPrimitive(post, targetChannelId),
      `max.publishFromPrimitive:${targetChannelId}`
    );
  }

  private async editOnTarget(
    targetPlatform: Platform,
    targetChannelId: string,
    targetMessageId: string,
    post: NonNullable<BridgeEvent["post"]>
  ): Promise<void> {
    if (targetPlatform === "telegram") {
      await this.withRetry(
        () => this.tg.editMessage(targetChannelId, targetMessageId, post),
        `tg.editMessage:${targetChannelId}:${targetMessageId}`
      );
      return;
    }
    if (targetPlatform === "fluxer") {
      await this.withRetry(
        () => this.fluxer.editMessage(targetChannelId, targetMessageId, post),
        `fluxer.editMessage:${targetChannelId}:${targetMessageId}`
      );
      return;
    }
    if (targetPlatform === "vk") {
      await this.withRetry(
        () => this.vk.editMessage(targetChannelId, targetMessageId, post),
        `vk.editMessage:${targetChannelId}:${targetMessageId}`
      );
      return;
    }
    await this.withRetry(
      () => this.max.editMessage(targetChannelId, targetMessageId, post),
      `max.editMessage:${targetChannelId}:${targetMessageId}`
    );
  }

  private platformName(platform: Platform): string {
    if (platform === "telegram") return "telegram";
    if (platform === "fluxer") return "fluxer";
    if (platform === "vk") return "vk";
    return "max";
  }

  private buildPostUrl(platform: Platform, channelId: string, messageId: string): string {
    if (platform === "vk") return `https://vk.com/wall${channelId}_${messageId}`;
    if (platform === "fluxer") return `https://fluxer.app/channels/${channelId}/${messageId}`;
    if (platform === "telegram") {
      if (channelId.startsWith("-100")) {
        return `https://t.me/c/${channelId.slice(4)}/${messageId}`;
      }
      return `tg://resolve?domain=${channelId}&post=${messageId}`;
    }
    return `https://max.ru/channels/${channelId}/messages/${messageId}`;
  }

  private describeTransferLimitations(
    post: NonNullable<BridgeEvent["post"]>,
    targetPlatform: Platform
  ): string[] {
    const warnings: string[] = [];
    const hasPoll = (post.rawText || post.plainText).includes("[ОПРОС]");
    const mediaKinds = new Set(post.media.map((m) => m.kind));

    if (hasPoll) {
      warnings.push("опрос переносится как текст");
    }

    if (targetPlatform === "vk") {
      if (mediaKinds.has("audio") || mediaKinds.has("video") || mediaKinds.has("file")) {
        warnings.push("в VK медиа/опросы загружаются через API, но отдельные вложения могут быть пропущены при отказе прав или ограничениях");
      }
    }

    if (targetPlatform === "max") {
      if (post.media.length > 0) {
        warnings.push("в MAX сейчас уходит только текст, медиа пропускаются");
      }
    }

    if (targetPlatform === "fluxer") {
      if (post.platform !== "telegram" && post.media.length > 0) {
        warnings.push("в Fluxer медиа автоматически переносятся только из Telegram-источника");
      }
    }

    return warnings;
  }

  private getTargetRoutes(sourcePlatform: Platform, sourceChannelId: string): TargetRoute[] {
    const result = new Map<string, TargetRoute>();

    for (const row of config.channelMatrix.values()) {
      if (row[sourcePlatform] !== sourceChannelId) continue;
      for (const p of ["telegram", "fluxer", "vk", "max"] as Platform[]) {
        const ch = row[p];
        if (!ch || p === sourcePlatform) continue;
        result.set(`${p}:${ch}`, { targetPlatform: p, targetChannelId: ch, filterMode: "all" });
      }
    }

    if (sourcePlatform === "telegram") {
      const fx = config.channelBindings.get(sourceChannelId);
      if (fx) result.set(`fluxer:${fx}`, { targetPlatform: "fluxer", targetChannelId: fx, filterMode: "all" });
    } else if (sourcePlatform === "fluxer") {
      for (const [tg, fx] of config.channelBindings.entries()) {
        if (fx === sourceChannelId) {
          result.set(`telegram:${tg}`, { targetPlatform: "telegram", targetChannelId: tg, filterMode: "all" });
        }
      }
    }

    for (const route of this.db.getDynamicTargetRoutes(sourcePlatform, sourceChannelId)) {
      result.set(`${route.targetPlatform}:${route.targetChannelId}`, {
        targetPlatform: route.targetPlatform,
        targetChannelId: route.targetChannelId,
        filterMode: route.filterMode
      });
    }

    for (const [key, route] of Array.from(result.entries())) {
      if (!this.db.isChannelEnabled(route.targetPlatform, route.targetChannelId)) {
        result.delete(key);
      }
    }

    return Array.from(result.values());
  }

  private shouldSkipByHashtag(event: BridgeEvent): boolean {
    if (!event.post) return false;
    const text = `${event.post.plainText || ""}\n${event.post.rawText || ""}`;
    const hashtags = Array.from(text.matchAll(/(^|\s)#([^\s#]+)/gmu))
      .map((m) => String(m[2] || "").toLowerCase())
      .filter(Boolean);
    if (hashtags.length === 0) return false;

    const cfg = getRuntimeConfig();
    if (cfg.router.ignoreAnyHashtag) return true;
    if (cfg.router.ignoredHashtags.length === 0) return false;
    const ignored = new Set(cfg.router.ignoredHashtags.map((v) => v.toLowerCase()));
    return hashtags.some((tag) => ignored.has(tag));
  }

  private decodeTargetCodes(codes: string): Platform[] {
    const out: Platform[] = [];
    for (const c of codes.toLowerCase().split("")) {
      const p =
        c === "t"
          ? "telegram"
          : c === "f"
          ? "fluxer"
          : c === "v"
          ? "vk"
          : c === "m"
          ? "max"
          : null;
      if (p && !out.includes(p)) out.push(p);
    }
    return out;
  }
}

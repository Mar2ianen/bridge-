import dotenv from "dotenv";
import { z } from "zod";
import type { Platform } from "./types.js";

dotenv.config();

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z
    .string()
    .min(1)
    .regex(/^\d+:[a-zA-Z0-9_-]+$/, "Invalid Telegram bot token format"),
  TELEGRAM_ALLOWED_CHANNEL_IDS: z.string().default(""),
  TELEGRAM_ADMIN_USER_IDS: z.string().default(""),
  FLUXER_BOT_TOKEN: z.string().min(1),
  FLUXER_API_BASE: z.string().url().default("https://api.fluxer.app/v1"),
  FLUXER_GATEWAY_URL: z.string().url().default("wss://gateway.fluxer.app"),
  FLUXER_ALLOWED_CHANNEL_IDS: z.string().default(""),
  FLUXER_EMOJI_GUILD_ID: z.string().default(""),
  FLUXER_APPROVAL_CHANNEL_ID: z.string().default(""),
  CHANNEL_BINDINGS: z.string().default(""),
  CHANNEL_MATRIX_JSON: z.string().default("{}"),
  VK_ENABLED: z.string().default("false"),
  VK_ACCESS_TOKEN: z.string().default(""),
  VK_API_BASE: z.string().url().default("https://api.vk.com/method"),
  VK_API_VERSION: z.string().default("5.199"),
  VK_ALLOWED_CHANNEL_IDS: z.string().default(""),
  MAX_ENABLED: z.string().default("false"),
  MAX_BOT_TOKEN: z.string().default(""),
  MAX_API_BASE: z.string().url().default("https://api.max.ru/v1"),
  MAX_ALLOWED_CHANNEL_IDS: z.string().default(""),
  DB_PATH: z.string().default("./data/nedobridge.sqlite"),
  LOG_LEVEL: z.string().default("info"),
  REQUIRE_PUBLISH_APPROVAL: z.string().default("true"),
  APPROVAL_FALLBACK_USER_ID: z.string().default("")
});

const parsed = schema.parse(process.env);

const splitCsv = (value: string): string[] =>
  value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

const parseBindings = (value: string): Map<string, string> => {
  const map = new Map<string, string>();
  for (const pair of splitCsv(value)) {
    const [left, right] = pair.split(":");
    if (!left || !right) continue;
    map.set(left.trim(), right.trim());
  }
  return map;
};

type ChannelMatrix = Map<string, Partial<Record<Platform, string>>>;

const parseChannelMatrix = (raw: string): ChannelMatrix => {
  const matrix: ChannelMatrix = new Map();
  try {
    const parsed = JSON.parse(raw || "{}") as Record<string, any>;
    for (const [groupId, channels] of Object.entries(parsed)) {
      if (!channels || typeof channels !== "object") continue;
      const row: Partial<Record<Platform, string>> = {};
      for (const p of ["telegram", "fluxer", "vk", "max"] as Platform[]) {
        const v = channels[p];
        if (typeof v === "string" && v.trim()) row[p] = v.trim();
      }
      if (Object.keys(row).length > 0) matrix.set(groupId, row);
    }
  } catch (err) {
    console.warn(
      "[config] failed to parse CHANNEL_MATRIX_JSON:",
      err instanceof Error ? err.message : err,
      "value:",
      raw
    );
  }
  return matrix;
};

export const config = {
  telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
  telegramAllowedChannelIds: new Set(splitCsv(parsed.TELEGRAM_ALLOWED_CHANNEL_IDS)),
  telegramAdminUserIds: new Set(splitCsv(parsed.TELEGRAM_ADMIN_USER_IDS)),
  fluxerBotToken: parsed.FLUXER_BOT_TOKEN,
  fluxerApiBase: parsed.FLUXER_API_BASE,
  fluxerGatewayUrl: parsed.FLUXER_GATEWAY_URL,
  fluxerAllowedChannelIds: new Set(splitCsv(parsed.FLUXER_ALLOWED_CHANNEL_IDS)),
  fluxerEmojiGuildId: parsed.FLUXER_EMOJI_GUILD_ID.trim() || undefined,
  fluxerApprovalChannelId: parsed.FLUXER_APPROVAL_CHANNEL_ID.trim() || undefined,
  channelBindings: parseBindings(parsed.CHANNEL_BINDINGS),
  channelMatrix: parseChannelMatrix(parsed.CHANNEL_MATRIX_JSON),
  vkEnabled: parsed.VK_ENABLED.toLowerCase() === "true",
  vkAccessToken: parsed.VK_ACCESS_TOKEN.trim() || undefined,
  vkApiBase: parsed.VK_API_BASE,
  vkApiVersion: parsed.VK_API_VERSION.trim(),
  vkAllowedChannelIds: new Set(splitCsv(parsed.VK_ALLOWED_CHANNEL_IDS)),
  maxEnabled: parsed.MAX_ENABLED.toLowerCase() === "true",
  maxBotToken: parsed.MAX_BOT_TOKEN.trim() || undefined,
  maxApiBase: parsed.MAX_API_BASE,
  maxAllowedChannelIds: new Set(splitCsv(parsed.MAX_ALLOWED_CHANNEL_IDS)),
  dbPath: parsed.DB_PATH,
  logLevel: parsed.LOG_LEVEL,
  requirePublishApproval: parsed.REQUIRE_PUBLISH_APPROVAL.toLowerCase() !== "false",
  approvalFallbackUserId: parsed.APPROVAL_FALLBACK_USER_ID.trim() || undefined
};

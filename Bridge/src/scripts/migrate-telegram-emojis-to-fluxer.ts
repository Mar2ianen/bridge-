import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

const tgToken = process.env.TELEGRAM_BOT_TOKEN;
const fxToken = process.env.FLUXER_BOT_TOKEN;
const guildId = process.env.FLUXER_EMOJI_GUILD_ID || "1484186822334673418";

if (!tgToken || !fxToken) {
  throw new Error("TELEGRAM_BOT_TOKEN and FLUXER_BOT_TOKEN are required in .env");
}

const mappingPath = path.resolve(process.cwd(), "src/config/telegram-custom-emojis.json");
const mapping = JSON.parse(fs.readFileSync(mappingPath, "utf-8")) as Record<string, string>;

const entries = Object.entries(mapping);

const chunk = <T>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

const slugify = (value: string, fallback: string, index: number): string => {
  let slug = value
    .toLowerCase()
    .replace(/[()]/g, " ")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!slug) slug = `${fallback}_${index + 1}`;
  if (slug.length < 2) slug = `${slug}_x`;
  if (slug.length > 32) slug = slug.slice(0, 32);
  return slug;
};

const extToMime = (name: string): string => {
  const lower = name.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/webp";
};

const tg = async (method: string, body: Record<string, unknown>): Promise<any> => {
  const res = await fetch(`https://api.telegram.org/bot${tgToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`Telegram ${method} failed: ${JSON.stringify(json)}`);
  return json.result;
};

const fx = async (method: string, urlPath: string, body: unknown): Promise<any> => {
  const res = await fetch(`https://api.fluxer.app/v1${urlPath}`, {
    method,
    headers: {
      Authorization: `Bot ${fxToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Fluxer ${method} ${urlPath} failed: ${res.status} ${text}`);
  }
  return text ? JSON.parse(text) : {};
};

async function main(): Promise<void> {
  const ids = entries.map(([, id]) => id);
  const stickers = new Map<string, any>();

  for (const part of chunk(ids, 200)) {
    const result = await tg("getCustomEmojiStickers", { custom_emoji_ids: part });
    for (const item of result) {
      stickers.set(String(item.custom_emoji_id), item);
    }
  }

  const prepared: { name: string; image: string; sourceLabel: string }[] = [];
  const usedNames = new Set<string>();

  for (let i = 0; i < entries.length; i += 1) {
    const [label, emojiId] = entries[i];
    const sticker = stickers.get(emojiId);
    if (!sticker) {
      console.log(`skip: missing sticker for ${label} (${emojiId})`);
      continue;
    }

    const bestFileId =
      sticker.thumbnail?.file_id ||
      sticker.thumb?.file_id ||
      sticker.file_id;
    if (!bestFileId) {
      console.log(`skip: no file for ${label} (${emojiId})`);
      continue;
    }

    const file = await tg("getFile", { file_id: bestFileId });
    const filePath = String(file.file_path || "");
    if (!filePath) {
      console.log(`skip: no file_path for ${label} (${emojiId})`);
      continue;
    }

    const raw = await fetch(`https://api.telegram.org/file/bot${tgToken}/${filePath}`);
    if (!raw.ok) {
      console.log(`skip: download failed for ${label} (${emojiId})`);
      continue;
    }
    const arr = new Uint8Array(await raw.arrayBuffer());
    const base64 = Buffer.from(arr).toString("base64");
    const mime = extToMime(filePath);

    let name = slugify(label, "emoji", i);
    let bump = 2;
    while (usedNames.has(name)) {
      const next = `${name}_${bump}`;
      name = next.length > 32 ? next.slice(0, 32) : next;
      bump += 1;
    }
    usedNames.add(name);

    prepared.push({
      name,
      image: `data:${mime};base64,${base64}`,
      sourceLabel: label
    });
  }

  let success = 0;
  let failed = 0;
  for (const part of chunk(prepared, 50)) {
    const body = { emojis: part.map((x) => ({ name: x.name, image: x.image })) };
    const result = await fx("POST", `/guilds/${guildId}/emojis/bulk`, body);
    const okCount = Array.isArray(result.success) ? result.success.length : 0;
    const failCount = Array.isArray(result.failed) ? result.failed.length : 0;
    success += okCount;
    failed += failCount;
    console.log(`batch: success=${okCount}, failed=${failCount}`);
    if (failCount > 0) {
      console.log(JSON.stringify(result.failed, null, 2));
    }
  }

  console.log(`done: uploaded=${success}, failed=${failed}, total_prepared=${prepared.length}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

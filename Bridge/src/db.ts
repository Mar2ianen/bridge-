import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { config } from "./config.js";
import type { Platform, PrimitivePost } from "./types.js";

export type BridgeFilterMode = "all" | "text" | "media" | "links";

export interface MessageLink {
  sourcePlatform: Platform;
  sourceChannelId: string;
  sourceMessageId: string;
  targetPlatform: Platform;
  targetChannelId: string;
  targetMessageId: string;
}

export interface BridgeResource {
  bridgeCode: string;
  platform: Platform;
  channelId: string;
  filterMode: BridgeFilterMode;
}

export class BridgeDb {
  private db: Database.Database;
  private eventWrites = 0;

  constructor() {
    const dbDir = path.dirname(config.dbPath);
    fs.mkdirSync(dbDir, { recursive: true });
    this.db = new Database(config.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.migrate();
    this.pruneOldData();
  }

  private migrate(): void {
    const migrationsDir = path.resolve("sql");
    const files = fs
      .readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        filename TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    const appliedRows = this.db
      .prepare("SELECT filename FROM _migrations")
      .all() as Array<{ filename: string }>;
    const appliedSet = new Set<string>(appliedRows.map((r) => r.filename));

    for (const file of files) {
      if (appliedSet.has(file)) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf-8");
      this.db.transaction(() => {
        this.db.exec(sql);
        this.db.prepare("INSERT INTO _migrations (filename) VALUES (?)").run(file);
      })();
    }
  }

  rememberEvent(eventKey: string): boolean {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO event_dedup(event_key) VALUES (?)`
    );
    const info = stmt.run(eventKey);
    this.eventWrites += 1;
    if (this.eventWrites % 500 === 0) {
      this.pruneOldData();
    }
    return info.changes > 0;
  }

  upsertMessageLink(link: MessageLink): void {
    const stmt = this.db.prepare(
      `INSERT INTO message_links (
         source_platform, source_channel_id, source_message_id,
         target_platform, target_channel_id, target_message_id
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_platform, source_channel_id, source_message_id, target_platform)
       DO UPDATE SET
         target_channel_id = excluded.target_channel_id,
         target_message_id = excluded.target_message_id,
         last_synced_at = datetime('now')`
    );

    stmt.run(
      link.sourcePlatform,
      link.sourceChannelId,
      link.sourceMessageId,
      link.targetPlatform,
      link.targetChannelId,
      link.targetMessageId
    );
  }

  getTargets(sourcePlatform: Platform, sourceChannelId: string, sourceMessageId: string): MessageLink[] {
    const stmt = this.db.prepare(
      `SELECT source_platform, source_channel_id, source_message_id,
              target_platform, target_channel_id, target_message_id
       FROM message_links
       WHERE source_platform = ? AND source_channel_id = ? AND source_message_id = ?`
    );

    return stmt
      .all(sourcePlatform, sourceChannelId, sourceMessageId)
      .map((row: any) => ({
        sourcePlatform: row.source_platform,
        sourceChannelId: row.source_channel_id,
        sourceMessageId: row.source_message_id,
        targetPlatform: row.target_platform,
        targetChannelId: row.target_channel_id,
        targetMessageId: row.target_message_id
      }));
  }

  hasTarget(
    sourcePlatform: Platform,
    sourceChannelId: string,
    sourceMessageId: string,
    targetPlatform: Platform
  ): boolean {
    const stmt = this.db.prepare(
      `SELECT 1
       FROM message_links
       WHERE source_platform = ?
         AND source_channel_id = ?
         AND source_message_id = ?
         AND target_platform = ?
       LIMIT 1`
    );
    const row = stmt.get(sourcePlatform, sourceChannelId, sourceMessageId, targetPlatform);
    return Boolean(row);
  }

  createDeleteRequest(originPlatform: Platform, originChannelId: string, originMessageId: string, actorId?: string): number {
    const stmt = this.db.prepare(
      `INSERT INTO delete_requests (
         origin_platform, origin_channel_id, origin_message_id, origin_actor_id, status
       ) VALUES (?, ?, ?, ?, 'pending')`
    );
    const info = stmt.run(originPlatform, originChannelId, originMessageId, actorId ?? null);
    return Number(info.lastInsertRowid);
  }

  resolveDeleteRequest(id: number, approved: boolean): boolean {
    const stmt = this.db.prepare(
      `UPDATE delete_requests
       SET status = ?, decided_at = datetime('now')
       WHERE id = ? AND status = 'pending'`
    );
    const info = stmt.run(approved ? "approved" : "rejected", id);
    return info.changes > 0;
  }

  getDeleteRequest(id: number): {
    id: number;
    originPlatform: Platform;
    originChannelId: string;
    originMessageId: string;
    originActorId?: string;
    status: "pending" | "approved" | "rejected";
  } | null {
    const stmt = this.db.prepare(
      `SELECT id, origin_platform, origin_channel_id, origin_message_id, origin_actor_id, status
       FROM delete_requests
       WHERE id = ?`
    );
    const row = stmt.get(id) as {
      id: number;
      origin_platform: Platform;
      origin_channel_id: string;
      origin_message_id: string;
      origin_actor_id: string | null;
      status: "pending" | "approved" | "rejected";
    } | undefined;
    if (!row) return null;
    return {
      id: Number(row.id),
      originPlatform: row.origin_platform,
      originChannelId: row.origin_channel_id,
      originMessageId: row.origin_message_id,
      originActorId: row.origin_actor_id ?? undefined,
      status: row.status
    };
  }

  createPublishRequest(
    originPlatform: Platform,
    originChannelId: string,
    originMessageId: string,
    actorId: string | undefined,
    post: PrimitivePost
  ): number {
    const stmt = this.db.prepare(
      `INSERT INTO publish_requests (
         origin_platform, origin_channel_id, origin_message_id, origin_actor_id, payload_json, status
       ) VALUES (?, ?, ?, ?, ?, 'pending')`
    );
    const info = stmt.run(
      originPlatform,
      originChannelId,
      originMessageId,
      actorId ?? null,
      JSON.stringify(post)
    );
    return Number(info.lastInsertRowid);
  }

  getPublishRequest(id: number): {
    id: number;
    originPlatform: Platform;
    originChannelId: string;
    originMessageId: string;
    originActorId?: string;
    post: PrimitivePost;
    status: "pending" | "approved" | "rejected";
  } | null {
    const stmt = this.db.prepare(
      `SELECT id, origin_platform, origin_channel_id, origin_message_id, origin_actor_id, payload_json, status
       FROM publish_requests
       WHERE id = ?`
    );
    const row = stmt.get(id) as {
      id: number;
      origin_platform: Platform;
      origin_channel_id: string;
      origin_message_id: string;
      origin_actor_id: string | null;
      payload_json: string;
      status: "pending" | "approved" | "rejected";
    } | undefined;
    if (!row) return null;
    return {
      id: Number(row.id),
      originPlatform: row.origin_platform,
      originChannelId: row.origin_channel_id,
      originMessageId: row.origin_message_id,
      originActorId: row.origin_actor_id ?? undefined,
      post: JSON.parse(row.payload_json),
      status: row.status
    };
  }

  resolvePublishRequest(id: number, approved: boolean): boolean {
    const stmt = this.db.prepare(
      `UPDATE publish_requests
       SET status = ?, decided_at = datetime('now')
       WHERE id = ? AND status = 'pending'`
    );
    const info = stmt.run(approved ? "approved" : "rejected", id);
    return info.changes > 0;
  }

  hasPublishRequest(originPlatform: Platform, originChannelId: string, originMessageId: string): boolean {
    const stmt = this.db.prepare(
      `SELECT 1
       FROM publish_requests
       WHERE origin_platform = ?
         AND origin_channel_id = ?
         AND origin_message_id = ?
       LIMIT 1`
    );
    const row = stmt.get(originPlatform, originChannelId, originMessageId);
    return Boolean(row);
  }

  isChannelEnabled(platform: Platform, channelId: string): boolean {
    const stmt = this.db.prepare(
      `SELECT enabled
       FROM channel_switches
       WHERE platform = ? AND channel_id = ?
       LIMIT 1`
    );
    const row = stmt.get(platform, channelId) as { enabled: number } | undefined;
    if (!row) return true;
    return Number(row.enabled) === 1;
  }

  setChannelEnabled(platform: Platform, channelId: string, enabled: boolean): void {
    const stmt = this.db.prepare(
      `INSERT INTO channel_switches (platform, channel_id, enabled)
       VALUES (?, ?, ?)
       ON CONFLICT(platform, channel_id)
       DO UPDATE SET enabled = excluded.enabled, updated_at = datetime('now')`
    );
    stmt.run(platform, channelId, enabled ? 1 : 0);
  }

  getPublishTargetPreference(
    actorId: string,
    originPlatform: Platform,
    originChannelId: string
  ): Platform[] | null {
    const stmt = this.db.prepare(
      `SELECT targets
       FROM publish_target_preferences
       WHERE actor_id = ?
         AND origin_platform = ?
         AND origin_channel_id = ?
       LIMIT 1`
    );
    const row = stmt.get(actorId, originPlatform, originChannelId) as { targets: string } | undefined;
    if (!row || !row.targets) return null;
    const out: Platform[] = [];
    for (const p of row.targets.split(",")) {
      if (p === "telegram" || p === "fluxer" || p === "vk" || p === "max") {
        if (!out.includes(p)) out.push(p);
      }
    }
    return out;
  }

  setPublishTargetPreference(
    actorId: string,
    originPlatform: Platform,
    originChannelId: string,
    targets: Platform[]
  ): void {
    const uniqueTargets = Array.from(new Set(targets));
    const stmt = this.db.prepare(
      `INSERT INTO publish_target_preferences (actor_id, origin_platform, origin_channel_id, targets)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(actor_id, origin_platform, origin_channel_id)
       DO UPDATE SET targets = excluded.targets, updated_at = datetime('now')`
    );
    stmt.run(actorId, originPlatform, originChannelId, uniqueTargets.join(","));
  }

  createBridge(ownerUserId: string): string {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const code = `B${crypto.randomInt(100000, 1_000_000)}`;
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO bridges (bridge_code, owner_user_id, enabled)
         VALUES (?, ?, 1)`
      );
      const info = stmt.run(code, ownerUserId);
      if (info.changes > 0) return code;
    }
    throw new Error("[db] failed to generate unique bridge code");
  }

  upsertBridgeResource(
    bridgeCode: string,
    platform: Platform,
    channelId: string,
    filterMode: BridgeFilterMode
  ): void {
    const stmt = this.db.prepare(
      `INSERT INTO bridge_resources (bridge_code, platform, channel_id, filter_mode)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(bridge_code, platform)
       DO UPDATE SET channel_id = excluded.channel_id, filter_mode = excluded.filter_mode, updated_at = datetime('now')`
    );
    stmt.run(bridgeCode, platform, channelId, filterMode);
  }

  getBridgeResources(bridgeCode: string): BridgeResource[] {
    const stmt = this.db.prepare(
      `SELECT bridge_code, platform, channel_id, filter_mode
       FROM bridge_resources
       WHERE bridge_code = ?
       ORDER BY platform`
    );
    return stmt.all(bridgeCode).map((row: any) => ({
      bridgeCode: String(row.bridge_code),
      platform: row.platform,
      channelId: String(row.channel_id),
      filterMode: (row.filter_mode || "all") as BridgeFilterMode
    }));
  }

  getDynamicTargetRoutes(
    sourcePlatform: Platform,
    sourceChannelId: string
  ): Array<{ targetPlatform: Platform; targetChannelId: string; filterMode: BridgeFilterMode }> {
    const stmt = this.db.prepare(
      `SELECT tgt.platform AS target_platform,
              tgt.channel_id AS target_channel_id,
              tgt.filter_mode AS filter_mode
       FROM bridge_resources src
       JOIN bridge_resources tgt
         ON tgt.bridge_code = src.bridge_code
       JOIN bridges b
         ON b.bridge_code = src.bridge_code
       WHERE src.platform = ?
         AND src.channel_id = ?
         AND tgt.platform <> src.platform
         AND b.enabled = 1`
    );
    return stmt.all(sourcePlatform, sourceChannelId).map((row: any) => ({
      targetPlatform: row.target_platform as Platform,
      targetChannelId: String(row.target_channel_id),
      filterMode: (row.filter_mode || "all") as BridgeFilterMode
    }));
  }

  isBridgeOwner(bridgeCode: string, userId: string): boolean {
    const stmt = this.db.prepare(
      `SELECT 1 FROM bridges WHERE bridge_code = ? AND owner_user_id = ? LIMIT 1`
    );
    return Boolean(stmt.get(bridgeCode, userId));
  }

  getAppSettings(): Record<string, string> {
    const stmt = this.db.prepare(`SELECT key, value FROM app_settings`);
    const rows = stmt.all() as Array<{ key: string; value: string }>;
    const out: Record<string, string> = {};
    for (const row of rows) out[row.key] = row.value;
    return out;
  }

  setAppSetting(key: string, value: string): void {
    const stmt = this.db.prepare(
      `INSERT INTO app_settings (key, value)
       VALUES (?, ?)
       ON CONFLICT(key)
       DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    );
    stmt.run(key, value);
  }

  private pruneOldData(): void {
    this.db.prepare(
      `DELETE FROM event_dedup
       WHERE created_at < datetime('now', '-7 day')`
    ).run();

    this.db.prepare(
      `DELETE FROM publish_requests
       WHERE status IN ('approved', 'rejected')
         AND decided_at IS NOT NULL
         AND decided_at < datetime('now', '-30 day')`
    ).run();

    this.db.prepare(
      `DELETE FROM delete_requests
       WHERE status IN ('approved', 'rejected')
         AND decided_at IS NOT NULL
         AND decided_at < datetime('now', '-30 day')`
    ).run();
  }
}

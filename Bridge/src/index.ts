import { BridgeRouter } from "./bridge/router.js";
import { BridgeDb } from "./db.js";
import { FluxerAdapter } from "./adapters/fluxer.js";
import { TelegramAdapter } from "./adapters/telegram.js";
import { VkAdapter } from "./adapters/vk.js";
import { MaxAdapter } from "./adapters/max.js";
import { applyStoredRuntimeSettings } from "./runtime-config.js";

process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught Exception:", error);
  process.exit(1);
});

async function main(): Promise<void> {
  const db = new BridgeDb();
  applyStoredRuntimeSettings(db.getAppSettings());
  const telegram = new TelegramAdapter(db);
  const fluxer = new FluxerAdapter();
  const vk = new VkAdapter();
  const max = new MaxAdapter();
  const router = new BridgeRouter(db, telegram, fluxer, vk, max);

  await Promise.all([
    telegram.start((event) => router.handle(event)),
    fluxer.start((event) => router.handle(event)),
    vk.start((event) => router.handle(event)),
    max.start((event) => router.handle(event))
  ]);

  process.on("SIGINT", async () => {
    await Promise.all([telegram.stop(), fluxer.stop(), vk.stop(), max.stop()]);
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("Fatal bridge error:", err);
  process.exit(1);
});

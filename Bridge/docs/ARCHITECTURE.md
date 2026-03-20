# Архитектура NedoBridge

## 1. Назначение
NedoBridge — мультиплатформенный мост сообщений между `telegram`, `fluxer`, `vk`, `max`.
Система принимает события из источников, нормализует их в единую примитивную модель и публикует в связанные целевые ресурсы.

## 2. Главные компоненты

- `src/index.ts`
- `src/bridge/router.ts`
- `src/adapters/*.ts`
- `src/normalizer/*.ts`
- `src/db.ts`
- `src/config.ts`
- `sql/*.sql`

### 2.1 index.ts
Точка входа. Создает `BridgeDb`, адаптеры платформ, `BridgeRouter`, запускает все адаптеры.

### 2.2 BridgeRouter
Координатор логики:
- дедупликация событий,
- разбор команд подтверждения,
- маршрутизация публикаций/редактирования/удаления,
- применение фильтров и ограничений,
- логирование результатов публикации.

### 2.3 Адаптеры платформ
- `TelegramAdapter`: webhook/polling через Telegraf для TG, DM-команды, preview подтверждений.
- `FluxerAdapter`: gateway + polling fallback, REST publish/edit/delete.
- `VkAdapter`: polling + REST API VK для постинга и вложений.
- `MaxAdapter`: polling + REST API MAX.

### 2.4 Нормализаторы
- `normalizer/telegram.ts` — парсинг Telegram сущностей в примитивы.
- `normalizer/render.ts` — универсальный рендер + маркеры.
- `normalizer/render-telegram.ts`, `render-vk.ts`, `render-max.ts` — платформенные рендеры.
- `normalizer/markers.ts` — формат marker-ов.

### 2.5 DB слой
`BridgeDb` — thin DAO над SQLite (`better-sqlite3`) с миграциями из `sql/`.

Основные сущности:
- `event_dedup`
- `message_links`
- `publish_requests`
- `delete_requests`
- `channel_switches`
- `publish_target_preferences`
- `bridges`
- `bridge_resources`

## 3. Поток данных

### 3.1 Входящее событие
1. Адаптер получает событие платформы.
2. Приводит в `BridgeEvent` + `PrimitivePost`.
3. Передает в `BridgeRouter.handle()`.

### 3.2 Решение о маршрутизации
`BridgeRouter`:
1. Проверяет дедуп.
2. Обрабатывает системные команды (`/approve_*`, `/reject_*`, `/on`, `/off`, setup).
3. Проверяет ограничения доступа.
4. Определяет target routes:
   - статические (`CHANNEL_MATRIX_JSON`, `CHANNEL_BINDINGS`),
   - динамические (`bridges` + `bridge_resources`).
5. Применяет фильтр target-ресурса (`all/text/media/links`).
6. Публикует в целевые платформы.
7. Сохраняет `message_links` для edit/delete.

### 3.3 Удаление и подтверждения
Удаление и publish могут требовать подтверждения. Решения принимаются в приватном TG чате (и/или approvals в Fluxer), затем router применяет их к связанным сообщениям.

## 4. Модель данных

### 4.1 Platform
`type Platform = "telegram" | "fluxer" | "vk" | "max"`

### 4.2 PrimitivePost
Унифицированная форма поста:
- `rawText`, `plainText`
- `links[]`, `emojis[]`
- `media[]`

Эта модель — контракт между парсерами входящих событий и рендерами исходящих публикаций.

## 5. Конфигурация
См. `.env.example` и `src/config.ts`.
Ключевые переменные:
- токены API платформ,
- allowlists каналов,
- матрица каналов,
- флаги enable для VK/MAX,
- `TELEGRAM_ADMIN_USER_IDS` — жесткий allowlist админов.

## 6. Безопасность и доступ

- Команды администрирования в Telegram принимаются только от `TELEGRAM_ADMIN_USER_IDS`.
- Параметризованные SQL запросы.
- Дедуп событий для защиты от повторной обработки.

## 7. Наблюдаемость
Логи router и адаптеров:
- публикация в платформу,
- частичные ограничения формата,
- ошибки API/ретраи.

## 8. Ограничения текущей реализации

- В MAX медиа может не переноситься полноценно (в зависимости от endpoint/прав).
- Часть форматов платформы может деградировать в текст.
- Нет интеграционных автотестов e2e в репозитории.

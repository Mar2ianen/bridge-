# NedoBridge

Мультиплатформенный мост публикаций между Telegram, Fluxer, VK и MAX.

## Что умеет

- Двунаправленная синхронизация по маршрутам.
- Нормализация контента в единый `PrimitivePost` слой.
- Публикация, редактирование, удаление связанных постов.
- Подтверждение публикаций/удалений через Telegram DM (и approvals для Fluxer).
- Динамические мосты через мастер `/new`.
- Фильтры для target-ресурса: `all`, `text`, `media`, `links`.
- Управление ресурсами `/on` и `/off`.

## Быстрый запуск

1. Скопировать `.env.example` -> `.env`
2. Заполнить минимум:
   - `TELEGRAM_BOT_TOKEN`
   - `FLUXER_BOT_TOKEN`
   - `TELEGRAM_ADMIN_USER_IDS`
3. (Опционально) включить VK/MAX (`VK_ENABLED=true`, `MAX_ENABLED=true`) и задать токены.
4. Запустить в dev:

```bash
npm run dev
```

Сборка:

```bash
npm run build
npm start
```

## Главные команды (Telegram DM)

- `/new` — создать мост и пройти мастер по кнопкам платформ.
- `/status` — статус привязок/админства/маршрутов.
- `/emodji` — список привязанных emoji fallback-ов.
- `/on <platform> <channel_id>` — включить ресурс.
- `/off <platform> <channel_id>` — выключить ресурс.
- `/approve_publish <id> [codes]`, `/reject_publish <id>`
- `/approve_delete <id>`, `/reject_delete <id>`

`codes`: `t/f/v/m`.

## Маршрутизация

Поддерживаются:

1. Статическая конфигурация:
- `CHANNEL_MATRIX_JSON`
- `CHANNEL_BINDINGS` (legacy TG<->Fluxer)

2. Динамические мосты:
- таблицы `bridges`, `bridge_resources`
- создаются через `/new`

## Документация

- Архитектура: `docs/ARCHITECTURE.md`
- Эксплуатация: `docs/OPERATIONS.md`
- Расширение (новые адаптеры/парсеры/рендеры): `docs/EXTENDING.md`

## Лицензия

GNU General Public License v3.0 (`LICENSE`).

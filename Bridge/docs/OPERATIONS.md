# Эксплуатация и настройка

## 1. Быстрый старт

1. Скопировать `.env.example` -> `.env`
2. Заполнить токены и channel ids
3. Указать `TELEGRAM_ADMIN_USER_IDS` (через запятую)
4. Запустить:

```bash
npm run dev
```

## 2. Основные команды в Telegram DM

- `/new` — создать новый мост и открыть пошаговый мастер
- `/status` — статус ресурсов, ссылки, направления
- `/emodji` — список привязанных emoji
- `/on <platform> <channel_id>` — включить ресурс
- `/off <platform> <channel_id>` — выключить ресурс
- `/approve_publish <id> [codes]`
- `/reject_publish <id>`
- `/approve_delete <id>`
- `/reject_delete <id>`

`codes`: `t/f/v/m` (telegram/fluxer/vk/max)

## 3. Пошаговый мастер /new

1. Нажать `/new`
2. Получить bridge id (`Bxxxxxx`)
3. Для каждой платформы:
   - нажать кнопку платформы,
   - следовать гайду,
   - отправить `<channel_id> [all|text|media|links]`,
   - нажать кнопку `Проверить <platform>`
4. Нажать `Готово`

## 4. Как работает проверка кнопкой "Проверить"

- Telegram: проверка bot token + статус бота в канале
- Fluxer: проверка Bot API (`/users/@me`, `/channels/{id}`)
- VK: проверка доступности token и admin status в группе
- MAX: проверка Bot API и доступа к каналу

## 5. Фильтры контента ресурса

- `all` — полный пост
- `text` — только текст, без media
- `media` — только media
- `links` — только ссылки

Применяются per-target resource во время публикации.

## 6. Логи и аудит

Ключевые сообщения:
- `пост в <platform> готов: <link>`
- `формат частично переносим ...`
- ошибки API адаптеров

## 7. Частые проблемы

- Нет реакции на команды: проверь `TELEGRAM_ADMIN_USER_IDS`.
- Не публикуется в сеть: проверь токен, права и `Проверить <platform>`.
- Канал отключен: проверь `/status` и `/on`.

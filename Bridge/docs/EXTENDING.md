# Расширение: новые парсеры, рендеры и адаптеры

## 1. Общий принцип
Расширение делается вокруг `PrimitivePost`.

- Парсер: platform payload -> `PrimitivePost`
- Рендер: `PrimitivePost` -> platform payload
- Адаптер: доставка/получение событий, API вызовы

## 2. Добавление новой входящей сущности (парсер)

Пример: новый тип entity в Telegram.

1. Открыть `src/normalizer/telegram.ts`.
2. В парсере entity добавить преобразование в примитивы:
   - ссылки -> `PrimitiveLink`
   - эмоджи -> `PrimitiveEmoji`
   - текстовые маркеры в `plainText`.
3. Проверить, что `rawText`/`plainText` и marker-ы корректны.
4. Проверить рендеры платформ, куда это будет уходить.

Рекомендация: если формат нельзя корректно перенести, фиксировать деградацию явно в тексте/логах.

## 3. Добавление нового рендера

### 3.1 Вариант: новый движок рендера для существующей платформы

1. Создать/обновить `src/normalizer/render-<platform>.ts`.
2. Реализовать функцию вида `render<Platform>FromPrimitive(post)`.
3. Учесть:
   - лимиты длины,
   - формат ссылок,
   - формат эмоджи,
   - ограничения вложений.
4. Подключить вызов в адаптере платформы.

### 3.2 Правила деградации

При невозможности 1:1 переноса:
- не падать процессом;
- публиковать максимально корректный fallback;
- логировать предупреждение в router/adapters.

## 4. Добавление нового адаптера платформы

1. Создать `src/adapters/<platform>.ts`.
2. Реализовать минимальный контракт методов:
   - `start(onEvent)`
   - `stop()`
   - `publishFromPrimitive(post, channelId)`
   - `editMessage(channelId, messageId, post)`
   - `deleteMessage(channelId, messageId)`
3. Нормализовать входящие события в `BridgeEvent`.
4. Подключить адаптер в `src/index.ts`.
5. Добавить платформу в `Platform` type (`src/types.ts`) и роутинг router/config/db.
6. Добавить env-переменные в `.env.example` и `src/config.ts`.

## 5. Динамические мосты (/new)

Мастер в Telegram использует:
- `bridges`
- `bridge_resources`

Поддерживает фильтры target:
- `all`
- `text`
- `media`
- `links`

Если добавляется новая платформа:
1. добавить кнопку setup,
2. добавить guide/check callback,
3. добавить проверки токена/доступа,
4. учесть в `BridgeRouter.getTargetRoutes()`.

## 6. Миграции БД

- Все изменения схемы только через новый файл `sql/NNN_*.sql`.
- Нельзя редактировать старые миграции в существующих инсталляциях.
- Новые методы DAO добавлять в `src/db.ts`.

## 7. Проверка изменений

Минимум:
- `npm run check`
- `npm run build`

Желательно вручную:
- test publish/edit/delete в каждой включенной платформе,
- test approval flow,
- test /new wizard setup + check.

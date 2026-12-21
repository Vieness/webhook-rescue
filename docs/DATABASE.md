# Дані

Локально все в PostgreSQL. В AWS позначені **D** поля живуть у DynamoDB, а в PostgreSQL лишається копія для екрана.

## `events`

Ключ: (`destination_id`, `event_id`). Саме він не дає створити дубль.

| Поле | Навіщо |
|---|---|
| `destination_id`, `event_id` | `event_id` приходить від відправника |
| `body`, `headers` | сирі байти; лише локально, в AWS це S3 |
| `status` **D** | один із шести станів |
| `attempts` **D** | лічильник спроб, обнуляється у `waiting` |
| `lease_number`, `lease_until` **D** | захоплення |
| `last_attempt_at`, `prev_attempt_at` **D** | чи був успіх після передостанньої спроби |
| `next_attempt_at` | коли повтор; за ним локальна перевірка шукає "застряглі" |
| `portion_id` **D** | у якій порції |
| `first_waiting_at` | відлік 3 днів |
| `last_probed_at` | вибір пробного замовлення |
| `last_error` | коротко, без даних покупця |
| `received_at`, `delivered_at` | вік повідомлення, час відновлення |
| `expires_at` **D** | видалення |

Індекси: (`destination_id`, `status`, `received_at`) для екрана і порцій; (`status`, `next_attempt_at`) для "застряглих"; (`expires_at`).

## `attempts`

Ключ: (`destination_id`, `event_id`, `lease_number`). Повторний запис тієї самої спроби нічого не змінює.

Поля: `kind` (`normal`, `retry`, `portion`), `started_at`, `duration_ms`, `result` (клас відповіді), `http_status`, `error`.

## `destinations`

Ключ: `destination_id`. Усі поля стану **D**.

| Поле | Навіщо |
|---|---|
| `session_id` | чия це програма |
| `state`, `reason` | стан і причина: `failures`, `exhausted`, `bad_data_streak`, `portion_failed`, `gone`, `manual` |
| `version` | умовна зміна стану |
| `failure_streak`, `bad_data_streak` | id різних повідомлень, не більше 5 |
| `last_success_at` | |
| `next_check_at`, `probe_round`, `probes_left` | коли перевіряти, наскільки рідко, скільки проб лишилося |
| `last_portion_id`, `size_step` | номер останньої порції і наступний розмір |
| `portion` | поточна порція: id недоставлених повідомлень, скільки пройшло і не пройшло, строк |
| `locked_by`, `locked_until` | блокування recovery |
| `opened_at` | ще 5 хвилин шукаємо запізнілі |

## `sessions`

Ключ: `id_hash`. Сам випадковий id знає лише браузер, у базі його хеш: витік бази не дасть доступу до сесій. Поля: `created_at`, `expires_at`.

## Демо-магазин

Магазин це "чужа" програма, тому його таблиці окремі, а сервіс доставки до них не звертається.

| Таблиця | Ключ | Навіщо |
|---|---|---|
| `shop_orders` | (`destination_id`, `event_id`) | замовлення; ключ відкидає дубль |
| `shop_state` | `destination_id` | режим: справний, 500, 404, `/health` працює, а замовлення ні; лічильник відкинутих дублів |

Окремої таблиці оброблених id немає: ключ у `shop_orders` робить обидві справи одним записом.

## DynamoDB

Одна таблиця, оплата за запити.

| Запис | Partition key | Sort key |
|---|---|---|
| Повідомлення | `DEST#<destination_id>` | `MSG#<event_id>` |
| Отримувач | `DEST#<destination_id>` | `STATE` |

- `listActive` читає індекс, у який потрапляють лише отримувачі не в `open` або відкриті менше ніж 5 хвилин тому. Щохвилинна перевірка не читає всю таблицю.
- TTL видаляє записи із запізненням, тому `expires_at` перевіряємо і в коді.
- Усі повідомлення отримувача в одній partition. Для демо це нормально, для великого клієнта треба було б ділити.

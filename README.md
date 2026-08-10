# Foundry Performance Profiler

Диагностический модуль для поиска постепенно накапливающихся лагов в Foundry VTT v13.351. Интерфейс, запись и Console API доступны только пользователям с ролью GM; на клиенте обычного игрока профайлер не инициализируется.

## Что делает

Пассивный режим `REC` использует собственный requestAnimationFrame-измеритель и публичные Foundry hooks. Он отслеживает:

- FPS, средний frame time, p95/p99 frame time и число кадров >= 50 ms;
- число DOM-узлов;
- число зарегистрированных Foundry Hook handlers и типов hooks;
- число DOM-узлов приложений;
- JS heap, если браузер предоставляет `performance.memory`;
- частоту завершившихся ApplicationV1/ApplicationV2 render;
- частоту обновлений всех типов Document через конкретные `update<Type>` hooks и изменявшиеся имена полей;
- main-thread long tasks, если браузер поддерживает PerformanceObserver `longtask`;
- runtime errors и unhandled promise rejections.

Пассивный режим не monkey-patch'ит Application, Document, Hooks, EventTarget, timers или socket. Тяжёлые DOM/hook/app/heap замеры выполняются только в 5-секундных snapshots; HUD между ними использует кэш, чтобы сам профайлер не создавал заметную постоянную нагрузку.

`DEEP` временно включает трассировку источников:

- ApplicationV1/ApplicationV2 `.render()` calls;
- `Document.update()` calls, UUID документа и имена изменяемых полей;
- `Hooks.on/off/call/callAll`;
- `addEventListener/removeEventListener` deltas;
- `setInterval/setTimeout` registrations and active deltas текущего Deep Trace периода;
- socket `emit/on/off`;
- DOM mutations;
- call stacks с определением module/system source.

Deep Trace намеренно более тяжёлый. Включайте его на короткий период, когда лаг уже проявился, затем выключайте. Финальные значения активных listeners/timers/socket listeners сохраняются отдельно для каждого Deep Trace периода, после чего внутренние реестры очищаются.

## HUD

- `REC` — начать пассивную запись.
- `DEEP` — включить/выключить глубокую трассировку. Если REC не запущен, запускает его.
- `SNAP` — сохранить ручной snapshot.
- `LAG NOW` — поставить маркер момента лагов и сравнить состояние с baseline в начале записи.
- `EXPORT` — скачать JSON-отчёт.
- `STOP` — остановить запись, не удаляя собранные данные.
- `RESET` — удалить предыдущую локальную сессию профайлера.
- Нажатие `PERF` сворачивает/разворачивает HUD.

## Рекомендуемый сценарий игровой сессии

1. После входа в мир нажать `REC`.
2. Играть как обычно. Пассивный snapshot записывается каждые 5 секунд.
3. Когда лаги станут заметны, нажать `LAG NOW`.
4. Включить `DEEP` на 20–60 секунд и продолжить делать те действия, на которых Foundry тормозит.
5. Выключить `DEEP`.
6. При необходимости повторить шаги 3–5.
7. Нажать `STOP`, затем `EXPORT`.
8. Передать получившийся `foundry-performance-*.json` для анализа.

## Privacy

Отчёт не включает содержимое Actor, Item, ChatMessage или Journal и не включает пользовательские имена документов. Он включает только тип документа (`Actor`, `Item`, `Scene` и т. п.).

В Deep Trace включаются UUID обновлявшихся документов и **имена** изменённых полей, поскольку это необходимо для локализации циклов update/render. Значения полей не сохраняются.

## Установка

Скопировать папку `foundry-performance-profiler` в `Data/modules/`, перезапустить Foundry и включить модуль в мире.

## Console API

После hook `ready` на клиенте GM доступен:

```js
game.modules.get("foundry-performance-profiler").api
```

Методы: `start`, `stop`, `deepOn`, `deepOff`, `snapshot`, `markLag`, `export`, `getReport`.

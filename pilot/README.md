# Real project pilot — PL / api-contracts / BH

Цель: проверить качество фактов и полноту evidence на реальном проекте до подключения блокирующей проверки. Никаких изменений Jenkins, production-кода, правил или baseline автоматически.

## 0. Подготовить отдельный workspace

Пример для Windows / PowerShell (ВАРМ):

```text
C:\work\dfa-pilot\
  arch-gate\       # проверенный дистрибутив или checkout инструмента
  pl\              # React/TypeScript, Orval
  api-contracts\   # OpenAPI
  bh\              # Java/JAX-RS, Maven
  arch-gate.pilot.yml
```

Имена папок условны. Использовать отдельные рабочие копии, без незакоммиченных изменений, с совместимым набором трёх ревизий (не обязательно latest main). Не применять `git reset --hard` к рабочим репозиториям. Не переносить исходники, OpenAPI, SCIP и отчёты из защищённого контура без разрешения.

Проверенная основа инструмента: commit `c317aa4f60495dc7fc9a939a4963b360ea3e8bb6` (Production CI profile). Брать runtime архив только из доверенного CI, сверять SHA-256 с отдельно утверждённой контрольной суммой. Архив Linux CI не следует считать универсальным Windows-дистрибутивом; для первого запуска на Windows предпочтительно собрать утверждённый исходный дистрибутив локально, если это разрешено. Не обращаться к публичным registry из ВАРМ в обход ограничений: использовать доступные корпоративные зеркала/поставку.

В отдельной копии arch-gate, на утверждённой ревизии, с Node 22.16.0:

```powershell
node --version
npm --version
git --version
npm ci
npm run build
node dist/src/index.js
# Последняя команда показывает usage и возвращает 2: это проверка запуска.
```

Если kit доставлен отдельно, скопировать папку pilot из одобренной ревизии. Не заменять package-lock.json ручной установкой случайных версий.

## 1. Настроить политику

Из общего workspace:

```powershell
Copy-Item .\arch-gate\pilot\arch-gate.pilot.yml .\arch-gate.pilot.yml
```

Открыть YAML и сверить:

| Поле | Что нужно подтвердить |
| --- | --- |
| repositories.*.root | Фактические checkout PL, api-contracts, BH относительно файла YAML |
| frontend.sourceDir | Все анализируемые исходники приложения |
| generatedRuntimeDirs | Реальные каталоги Orval runtime и contract-generated типов, не весь shared/api |
| allowDirectHttpDirs | Только явно согласованные исключения; стартуем с [] |
| httpModules | Реальные транспортные пакеты; axios — пример, fetch встроен |
| contracts.openapi | Файл фактически используемого OpenAPI, соответствующий ревизиям PL и BH |
| backend.sourceDirs | Java source roots, включая relevant generated sources после генерации |
| backend.frameworks | jax-rs; Spring MVC сейчас не поддерживается |
| *.scipIndex | Фактический выходной путь индексатора |

Отдельно проверить, где именно Orval вызывает mutator и где находится физический HTTP-вызов. Не помечать весь ручной transport layer как generated ради зелёного результата. Если наш generated runtime вызывает общий HTTP transport, API003/API004/API007 могут не увидеть операцию там, где мы её ожидаем: это диагностический результат, а не повод немедленно разрешать bypass. Указать реальный контракт PL → BH; BH → PPRB не входит в этот набор правил. Если BH содержит другие endpoints, API005 может их выявлять: текущий DSL не фильтрует маршруты по префиксу. Не считать такой результат дефектом бизнес-кода без проверки области политики.

API001: HTTP через generated runtime; API002: provenance типов аргументов на generated boundary; API003/004: наличие операции в контракте и статическая определимость; API005/006: endpoint ↔ контракт; API007: каждая контрактная операция имеет generated frontend call. API007 предполагает полное покрытие фронтом: при намеренно неполном покрытии сохранить finding как несоответствие области правила, а не исправлять код. API002 не доказывает полную эквивалентность структур всех DTO.

## 2. Получить SCIP

Сначала установить зависимости/выполнить штатную генерацию PL и BH по их собственным инструкциям (не изменяя lockfile). Не запускать неизвестный build/индексатор с production-секретами. Сверить доступность индексаторов: lab проверяет scip-typescript 0.4.0 и scip-java 0.14.2, Java 21. Поставку этих версий согласовать внутри контура. Не устанавливать глобально из внешней сети, если это запрещено.

```powershell
# Из общего workspace.
Push-Location .\pl
try {
  & scip-typescript index
  if ($LASTEXITCODE -ne 0) { throw "TypeScript index failed: $LASTEXITCODE" }
  if (-not (Test-Path .\index.scip)) { throw "Missing TypeScript index" }
} finally { Pop-Location }

Push-Location .\bh
try {
  & coursier launch org.scip-code:scip-java:0.14.2 -M org.scip_code.scip_java.ScipJava -- index
  if ($LASTEXITCODE -ne 0) { throw "Java index failed: $LASTEXITCODE" }
  if (-not (Test-Path .\index.scip)) { throw "Missing Java index" }
} finally { Pop-Location }
```

Имена executable зависят от корпоративной поставки: `scip-typescript.cmd`, `cs`, `coursier.exe` и т.д. Команды выше соответствуют lab, но Maven build discovery, multi-module, нестандартные tsconfig, Windows path и закрытые registry ещё не проверялись на реальном проекте. Если нужен другой output, исправить scipIndex. Не использовать старый index после неуспешной генерации: сначала убрать прежний индекс из отдельной pilot-копии, затем создать заново. Зафиксировать версии индексаторов, JDK, Maven, команды генерации, время и причины ошибок вручную. Отсутствие индексатора — блокер пилота, не основание объявить PASS.

## 3. Первый запуск (advisory)

```powershell
$run = "pilot-" + (Get-Date -Format "yyyyMMdd-HHmmss")
node .\arch-gate\pilot\run.mjs .\arch-gate .\arch-gate.pilot.yml $run
$pilotExit = $LASTEXITCODE
Get-Content "$run\run.json"
Get-Content "$run\check.stdout.txt"
Get-Content "$run\check.stderr.txt"
```

Runner ничего не устанавливает, не генерирует индекс и не изменяет проект. Запускает обычный check и отдельный snapshot в новом каталоге. Сохраняет фактический exit code check (0/1/2/3), отдельно статус snapshot, ревизии, признак изменений tracked files, хэш policy/index и длительность обоих запусков. Это наблюдения, не аттестация полноты или неизменности всех входов. Если изменились записанные metadata, результат нужно отбросить. При конфигурационной ошибке до создания output диагностировать вывод терминала. Snapshot может быть PARTIAL при PASS обычного check: он требует полную coverage всех fact kinds. Не сравнивать snapshots разных ревизий инструмента.

## 4. Разбор результатов

Не создавать baseline на первом запуске.

- ERROR (2): исправить окружение/конфигурацию; проверить stderr.
- PARTIAL (3): разобрать gaps и диагностику. Отдельно отмечать отсутствующие документы/символы SCIP, неизвестные вызовы, Java @Path, неподдерживаемые OpenAPI refs.
- FAIL (1): отделить реальные нарушения от ошибки извлечения факта и несовпадения области политики. При наличии gaps FAIL не означает полное покрытие.
- PASS (0): проверить ненулевое ожидаемое количество contract-operation, generated http-call, backend-endpoint, http-reach, api-boundary-type. Сверить несколько известных endpoint и ручных обходов; отсутствие фактов может быть допустимым, но не доказательством качества пилота.

Для отдельного rule ID:

```powershell
node .\arch-gate\dist\src\index.js explain --config .\arch-gate.pilot.yml --rule API003 --format json
```

Результаты хранятся только внутри контура. Для обсуждения за его пределами использовать согласованные обезличенные примеры. В частности, не передавать полный snapshot или SCIP. Заполнить таблицу review.md.

## 5. Критерии перехода к CI

Сначала сверить факты с известными бизнес-операциями, вручную проверить хотя бы один положительный и один отрицательный сценарий на отдельной тестовой копии PL. Проверить покрытие API001–API007 и объяснить все gaps; измерить wall time SCIP и gate отдельно. Только после этого настроить scipFreshness (все реальные inputs: source/generated, tsconfig/extends, зависимости/lockfiles, Maven POM, resolved dependencies), генерировать индекс через scip-index и использовать ci-check с доверенным manifest. На Windows subprocess spawn без shell не запускает .cmd напрямую: для freshness использовать реальный executable либо согласованный Node launcher; не подставлять произвольные строки из PR в shell.

Нельзя включать blocking CI при необъяснённом PARTIAL или неподтверждённой области правил. На первом этапе не требуется менять закрытый release job Jenkins. Отдельный диагностический job — следующая стадия после локальной проверки. Проверяемая ревизия не должна управлять инструментом, policy, baseline или manifest.

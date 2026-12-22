# QuantPulse — Інтелектуальний симулятор трейдинг-бота Binance

![TypeScript](https://img.shields.io/badge/TypeScript-5%2B-3178C6?logo=typescript&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?logo=tailwindcss&logoColor=white)
![Express](https://img.shields.io/badge/Express-4.21-000000?logo=express&logoColor=white)
![PWA Ready](https://img.shields.io/badge/PWA-Installable-5A0FC8)
![License MIT](https://img.shields.io/badge/License-MIT-10B981)

[![Deploy to Cloud Run](https://deploy.cloud.run/button.svg)](https://deploy.cloud.run/?git_repo=https://github.com/Dimacey/quantpulse-binance)
[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/Dimacey/quantpulse-binance)

> **Примітка перед розгортанням:** у посиланнях кнопок вище замініть `Dimacey/quantpulse-binance` на шлях вашого власного GitHub-репозиторію.

**QuantPulse** — це full-stack симулятор трейдинг-бота для ринків Binance (**Спот** та **Фʼючерси USDT-M**), побудований навколо детермінованого багатофакторного ядра конфлюенсу, Walk-Forward бектестера, реалістичної паперової торгівлі (Paper Trading) та системи сповіщень у браузері й Telegram.

---

## Ключові можливості

- **Мисляче ядро конфлюенсу (6 незалежних факторів):**
  - *Детектор режиму ринку:* `ADX(14)`, нахил `EMA(50)/EMA(200)` і ширина смуг Боллінджера класифікують тренд, боковик та високу волатильність.
  - *Мультитаймфреймне узгодження (MTF):* перевірка збігу робочого графіка (`5m`/`15m`/`1h`) зі старшим таймфреймом (`1h`/`4h`).
  - *Імпульс і дивергенції:* `RSI(14)`, пошук бичачих/ведмежих дивергенцій і гістограма `MACD`.
  - *Обсяг та потік ордерів:* співвідношення `Taker Buy / Total Volume` (дельта покупців у свічках Binance), сплеск обсягів, `OBV` та дисбаланс верхніх 20 рівнів книги ордерів (`Order Book Imbalance`).
  - *Динамічний ризик-менеджмент:* `Stop-Loss`, `TP1`, `TP2` на базі `ATR` з мінімальним цензом `R:R ≥ 1.8` та антиспам-машиною станів (`cooldown`).
- **Каскад ринкових даних Binance (захист від HTTP 451):** публічний маркет-кластер `data-api.binance.vision` та `fapi.binance.com` з автоматичним переходом на детерміновану локальну симуляцію при гео-обмеженнях чи офлайні.
- **Спот і Фʼючерси Paper Trading:** урахування комісій (0.1% / 0.05% + знижка BNB), спреду, кредитного плеча `1x–20x`, розрахунку ціни ліквідації (Isolated) та автоматичного переведення стопу в беззбитковість на `TP1`.
- **Walk-Forward бектестер:** чесний покроковий прогін історії без зазирання в майбутнє з кривою капіталу, Win Rate, Profit Factor та максимальною просадкою.
- **Автономний 24/7 режим (Cloud Run + Google Cloud Storage + Cloud Scheduler):**
  - миттєві сповіщення та live-тіки в застосунку через ізольований шлюз `/ws`;
  - безпечний серверний проксі Telegram Bot API з автопошуком `Chat ID` в один клік;
  - персистентне збереження стану бота (`botConfig`, відкриті позиції, історія угод, cooldown-таймери) в один JSON-файл у безкоштовному шарі **Google Cloud Storage** (`GCS_STATE_BUCKET`, Always Free до 5 ГБ) із локальним фолбеком `.data/autonomous-state.json`;
  - ендпоїнт `POST /api/bot/cron-scan` для **Cloud Scheduler** (до 3 завдань/місяць безкоштовно) із засинанням інстансу на `minScale: 0` у перервах між тиками.
- **Експорт, бекап та PWA:** JSON-бекап у `localStorage`, звіт А4 + експорт у PDF/HTML, встановлення як PWA з офлайн-режимом.

---

## Архітектура безпеки та приватності

1. **Повна ізоляція від реальних коштів:** застосунок працює виключно як симулятор і ніколи не запитує торгових API-ключів Binance з правами виставлення ордерів.
2. **Захист бюджету ШІ (`GUEST_STRICT_MODE` + BYOK):**
   - Уся математика сигналів, графіки, бектестер і симулятор працюють **без витрат токенів ШІ**.
   - У продакшні (`NODE_ENV=production`) та на публічних посиланнях серверний `GEMINI_API_KEY` заблоковано для гостей (`guest_strict_blocked`). Користувач може підключити власний ключ у модалці **API-ключ** (зберігається лише в `localStorage` браузера).
   - Усі ШІ-запити захищені лімітом `30 запитів/хв`, 20-секундним таймаутом та автоматичним каскадом моделей із локальним офлайн-резервом.
3. **Захист керування 24/7 та Telegram-токена:** у продакшні синхронізація та запуск `/api/bot/cron-scan` суворо захищені секретом `CRON_SECRET`, токен Telegram ніколи не повертається назовні у відповідях API, а введений у браузері секрет керування зберігається виключно в оперативній памʼяті вкладки.

---

## Локальний запуск

```bash
# 1. Клонування та встановлення залежностей
npm install

# 2. Створення файлу середовища (за потреби)
cp .env.example .env

# 3. Запуск тестів і перевірка типів
npm test
npm run lint

# 4. Запуск у режимі розробки (порт 3000)
npm run dev
```

Докладна інструкція з налаштування стратегій і Telegram-бота наведена у [посібнику користувача](docs/USER_GUIDE.md).

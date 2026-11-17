# BOT — Sistema Cuantitativo de Trading Automático para OKX (Demo y Real)

Aplicación full-stack determinista de trading algorítmico conectada a la API v5 de **OKX (Demo y Real)**, con gestión de riesgo multi-par, múltiples estrategias basadas en reglas e indicadores matemáticos, backtesting offline, optimización Grid Search, validación Walk-Forward, Meta-Controlador de régimen de mercado, notificaciones a Telegram, autenticación de usuario con `bcrypt` y persistencia completa en **Upstash Redis** + **Almacenamiento de Objetos (Cloudflare R2 / AWS S3 / Backblaze B2)**.

> **100% Determinista**: No utiliza ninguna API de IA ni modelos generativos en tiempo de ejecución. Todas las decisiones de entrada, salida, dimensionamiento de posición y control de riesgo responden exclusivamente a reglas matemáticas e indicadores técnicos verificables.

---

## 🧱 Arquitectura del Proyecto

```text
/
├── backend/
│   ├── src/
│   │   ├── index.ts                 # Servidor Express + Socket.io + Graceful Shutdown
│   │   ├── auth/                    # Autenticación bcrypt, sesiones en Upstash y Rate Limiting
│   │   ├── bot/                     # botEngine, strategyEngine, orderExecutor, positionManager, riskGuard, riskManager, killSwitch
│   │   ├── strategy/                # emaRsiStrategy, indicators, metaController, regimeDetector
│   │   ├── backtest/                # backtester, optimizer (<=500 comb), walkForward (IS/OOS >=60%)
│   │   ├── services/                # okxRest, okxWebSocket, upstashClient, objectStorage, telegramNotifier, healthCheck
│   │   ├── routes/                  # auth, bot, balance, orders, logs, proposals, notifications, audit, health
│   │   ├── config/                  # strategy.config.ts (parámetros y mapa sectorial)
│   │   ├── utils/                   # signature (HMAC-SHA256 Base64), encryption (AES-256-GCM)
│   │   └── types/
│   ├── .env.example
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── App.tsx
│   │   ├── pages/                   # Login, Dashboard, Strategy, Lab, Logs, Orders, Notifications, Settings, Audit
│   │   ├── components/              # CandleEmaRsiChart (lightweight-charts), Modals (Pánico y CONFIRMAR)
│   │   ├── api/
│   │   ├── hooks/                   # useBotRealtime (Socket.io)
│   │   └── types/
│   └── package.json
├── server.ts                        # Punto de entrada unificado Full-Stack (Puerto 3000)
└── README.md
```

---

## ⚙️ Instalación y Configuración de `.env`

1. **Clonar el repositorio e instalar dependencias:**
   ```bash
   npm install
   ```

2. **Configurar variables de entorno:**
   Copia `.env.example` a `.env` y completa tus credenciales:
   ```bash
   cp .env.example .env
   ```

   Variables clave en `.env`:
   - `ENCRYPTION_MASTER_KEY`: Clave maestra de 32 bytes (64 caracteres hexadecimales) usada por `AES-256-GCM` para cifrar las API Keys de OKX y el Bot Token de Telegram antes de guardarlos en Upstash Redis.
   - `UPSTASH_REDIS_REST_URL` y `UPSTASH_REDIS_REST_TOKEN`: Credenciales REST de tu base de datos Upstash Redis. *(Si no se definen en desarrollo local, el sistema activa automáticamente un espejo persistente en disco compatible con toda la estructura de claves).*
   - `OBJECT_STORAGE_ENDPOINT`, `OBJECT_STORAGE_BUCKET`, `OBJECT_STORAGE_ACCESS_KEY_ID`, `OBJECT_STORAGE_SECRET_ACCESS_KEY`: Bucket S3 / Cloudflare R2 / Backblaze B2 para archivar históricos masivos de velas en formato columnar comprimido `.parquet.gz`.

3. **Arrancar Backend + Frontend:**
   ```bash
   npm run dev
   ```
   El servidor full-stack (API REST + Socket.io + Frontend React) escuchará en `http://localhost:3000`.

---

## 🧪 Cómo Probar con OKX Demo Trading

1. Inicia sesión en el panel (`http://localhost:3000`). Puedes usar la cuenta de operador preconfigurada:
   - **Email:** `operator@bot-okx.io`
   - **Contraseña:** `QuantBot2026!`
2. En tu cuenta de **OKX**, activa el modo **Demo Trading (Trading Simulado)** y genera un juego de credenciales (`API Key`, `Secret Key`, `Passphrase`) con permisos de lectura y trading.
3. Ve a la pestaña **Configuración** del panel, selecciona `DEMO` en el formulario de credenciales y guarda tus claves. Se cifrarán con `AES-256-GCM` en `credenciales:<userId>:demo`.
4. En modo **DEMO**:
   - Todas las peticiones privadas de `okxRest.ts` inyectan automáticamente la cabecera obligatoria `x-simulated-trading: 1`.
   - El cliente WebSocket conecta a `wss://wspap.okx.com:8443/ws/v5/business`.
5. En el **Dashboard**, puedes pulsar **START** para que el bot evalúe cada vela cerrada (`confirm === '1'`) o pulsar **Orden LONG + SL/TP** / **Orden SHORT + SL/TP** para verificar el envío inmediato de una orden demo con Stop-Loss, Take-Profit e idempotencia (`clOrdId`).

---

## 🏥 Monitoreo con UptimeRobot o Better Stack (`/health`)

El backend expone dos endpoints de monitoreo:

1. **`GET /health` (Público — Ideal para UptimeRobot / Better Stack):**
   - Devuelve `HTTP 200 OK` cuando el servidor, la conexión a Upstash Redis y el WebSocket de OKX están operativos.
   - Devuelve `HTTP 503 Service Unavailable` si Upstash falla o si el WebSocket de OKX lleva más de 60 segundos desconectado, enviando además una alerta automática a Telegram.
   - **Configuración en UptimeRobot / Better Stack:**
     - Tipo de monitor: `HTTP(s)` o `Keyword`
     - URL: `https://<TU-DOMINIO>/health`
     - Intervalo recomendado: `1 minuto`
     - Keyword esperada: `"status":"OK"`

2. **`GET /health/detailed` (Autenticado):**
   - Devuelve uptime del proceso, consumo de memoria (`rss`, `heapUsed`), número de posiciones abiertas, timestamp de la última vela procesada y último error registrado.

---

## ⚠️ Advertencias de Riesgo

- **Operativa con Derivados Perpetuos (`SWAP`):** El trading algorítmico de futuros perpetuos conlleva alto riesgo financiero.
- **Protección de Cuenta Real:** El bot inicia siempre en estado `STOPPED` (o `PAUSED` tras un reinicio si estaba corriendo) y **nunca** permite activar el modo `REAL` sin cerrar posiciones previas y escribir manualmente la palabra `"CONFIRMAR"`.
- **Validación Previa:** Ejecuta siempre pruebas exhaustivas en **OKX Demo** y verifica que la validación **Walk-Forward** arroje el veredicto `PASA` (eficiencia Out-Of-Sample $\ge 60\%$) antes de autorizar propuestas en cuenta real.

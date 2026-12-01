import React, { useEffect, useState } from 'react';
import { Bell, Send, ShieldCheck, AlertTriangle } from 'lucide-react';
import { botApi } from '../api/client';

const DEFAULT_TELEGRAM_EVENTS = {
  tradeOpen: true,
  tradeClose: true,
  killSwitch: true,
  criticalError: false,
  healthCheckFail: false,
  dailySummary: false,
  strategyRecommendation: false,
  watchlistReview: true,
  lifecycle: false,
};

export const NotificationsPage: React.FC = () => {
  const [botToken, setBotToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [maskedToken, setMaskedToken] = useState('');
  const [maskedChatId, setMaskedChatId] = useState('');
  const [configured, setConfigured] = useState(false);
  const [tokenFormatValid, setTokenFormatValid] = useState(true);

  const [events, setEvents] = useState(DEFAULT_TELEGRAM_EVENTS);
  const [hasUnsavedEventChanges, setHasUnsavedEventChanges] = useState(false);

  const [feedback, setFeedback] = useState<string | null>(null);
  const [isErrorFeedback, setIsErrorFeedback] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const normalizeEvents = (raw?: Partial<typeof DEFAULT_TELEGRAM_EVENTS>) => ({
    tradeOpen: Boolean(raw?.tradeOpen ?? DEFAULT_TELEGRAM_EVENTS.tradeOpen),
    tradeClose: Boolean(raw?.tradeClose ?? DEFAULT_TELEGRAM_EVENTS.tradeClose),
    killSwitch: Boolean(raw?.killSwitch ?? DEFAULT_TELEGRAM_EVENTS.killSwitch),
    criticalError: Boolean(raw?.criticalError ?? DEFAULT_TELEGRAM_EVENTS.criticalError),
    healthCheckFail: Boolean(raw?.healthCheckFail ?? DEFAULT_TELEGRAM_EVENTS.healthCheckFail),
    dailySummary: Boolean(raw?.dailySummary ?? DEFAULT_TELEGRAM_EVENTS.dailySummary),
    strategyRecommendation: Boolean(
      raw?.strategyRecommendation ?? DEFAULT_TELEGRAM_EVENTS.strategyRecommendation
    ),
    watchlistReview: Boolean(
      raw?.watchlistReview ?? DEFAULT_TELEGRAM_EVENTS.watchlistReview
    ),
    lifecycle: Boolean(raw?.lifecycle ?? DEFAULT_TELEGRAM_EVENTS.lifecycle),
  });

  const loadConfig = async () => {
    try {
      const res = await botApi.getTelegramConfig();
      setConfigured(res.configured);
      setTokenFormatValid(res.tokenFormatValid !== false);
      setMaskedToken(res.maskedToken);
      setMaskedChatId(res.chatId);
      if (res.events) {
        setEvents(normalizeEvents(res.events));
        setHasUnsavedEventChanges(false);
      }
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(`Error cargando configuración de Telegram: ${(err as Error).message}`);
    }
  };

  useEffect(() => {
    void loadConfig();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.saveTelegramConfig({
        botToken: botToken.trim() || undefined,
        chatId: chatId.trim() || undefined,
        events,
      });
      const savedEvents = res.config?.events || res.events;
      if (savedEvents) {
        setEvents(normalizeEvents(savedEvents));
      }
      if (res.config) {
        setConfigured(res.config.configured);
        setTokenFormatValid(res.config.tokenFormatValid !== false);
        setMaskedToken(res.config.maskedToken);
        setMaskedChatId(res.config.chatId);
      } else {
        await loadConfig();
      }
      setHasUnsavedEventChanges(false);
      setFeedback(res.message);
      setBotToken('');
      setChatId('');
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(`Error: ${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      if (botToken.trim() || chatId.trim() || hasUnsavedEventChanges) {
        await botApi.saveTelegramConfig({
          botToken: botToken.trim() || undefined,
          chatId: chatId.trim() || undefined,
          events,
        });
        setHasUnsavedEventChanges(false);
      }
      const res = await botApi.testTelegram({
        botToken: botToken.trim() || undefined,
        chatId: chatId.trim() || undefined,
      });
      setFeedback(res.message);
      if (botToken.trim() || chatId.trim()) {
        setBotToken('');
        setChatId('');
        await loadConfig();
      }
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(`Error: ${(err as Error).message}`);
      await loadConfig();
    } finally {
      setTesting(false);
    }
  };

  const toggleEvent = (key: keyof typeof events) => {
    setEvents((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
    setHasUnsavedEventChanges(true);
  };

  const EVENT_LABELS: Array<{ key: keyof typeof events; title: string; desc: string }> = [
    {
      key: 'tradeOpen',
      title: 'Apertura de Operación',
      desc: 'Notifica cada orden LONG/SHORT ejecutada con precio de entrada, SL y TP.',
    },
    {
      key: 'tradeClose',
      title: 'Cierre de Operación',
      desc: 'Notifica cierres por TP, SL, Trailing Stop, Break-Even, señal contraria o cierre manual.',
    },
    {
      key: 'killSwitch',
      title: 'Kill Switch Activado / Botón de Pánico',
      desc: 'Alerta prioritaria si cualquiera de los 8 kill switches detiene el bot.',
    },
    {
      key: 'criticalError',
      title: 'Errores Críticos y Posiciones Huérfanas',
      desc: 'Alerta ante errores consecutivos en OKX o detección de posiciones huérfanas al reconciliar.',
    },
    {
      key: 'healthCheckFail',
      title: 'Fallos de Health Check (503)',
      desc: 'Alerta cuando WebSocket cae >60s o Upstash es inaccesible.',
    },
    {
      key: 'dailySummary',
      title: 'Resumen Diario de P&L',
      desc: 'Reporte consolidado de P&L realizado, winrate y drawdown del día.',
    },
    {
      key: 'strategyRecommendation',
      title: 'Recomendación del Meta-Controlador',
      desc: 'Aviso cuando el Meta-Controlador cambia automáticamente de estrategia.',
    },
    {
      key: 'watchlistReview',
      title: 'Revisión Semanal de Watchlist',
      desc: 'Reporte dominical con rendimiento por par y sugerencias de reemplazo (sin cambios automáticos).',
    },
    {
      key: 'lifecycle',
      title: 'Perfiles de Riesgo, Arranque y Parada',
      desc: 'Notifica cambios de Perfil de Riesgo (Conservador/Normal/Arriesgado), inicio y apagado.',
    },
  ];

  return (
    <div className="w-full min-w-0 space-y-6">
      <form
        onSubmit={handleSave}
        className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h2 className="text-base font-semibold text-slate-100 flex flex-wrap items-center gap-2">
              <Bell className="h-4 w-4 text-emerald-400" />
              <span>Notificaciones a Telegram (Cifrado AES-256-GCM en Upstash)</span>
              <span
                className={`px-2 py-0.5 text-[11px] font-mono rounded border ${
                  configured
                    ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-300'
                    : 'border-rose-500/40 bg-rose-950/30 text-rose-300'
                }`}
              >
                {configured ? '✅ Telegram Conectado (Guardado en Upstash)' : '❌ Faltan credenciales'}
              </span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Clave Redis: <code className="font-mono">telegram:&lt;userId&gt;</code> · Sincronizado entre todos los dispositivos.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={testing}
              onClick={handleTest}
              className="px-3.5 py-2 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap"
            >
              <Send className="h-3.5 w-3.5" />
              {testing ? 'Enviando...' : 'Probar Telegram'}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded transition-colors whitespace-nowrap"
            >
              {saving ? 'Cifrando...' : 'Guardar Configuración'}
            </button>
          </div>
        </div>

        {maskedToken && !tokenFormatValid && (
          <div className="rounded border border-amber-500/50 bg-amber-950/30 px-4 py-3 text-xs text-amber-200 flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <strong>Formato de Token Incompleto ({maskedToken}):</strong> Un Bot Token de{' '}
              <code className="font-mono">@BotFather</code> siempre incluye el ID numérico seguido de{' '}
              <code className="font-mono">:</code> y la clave secreta (ejemplo:{' '}
              <code className="font-mono">7123456789:AAH...</code>). Pega el token completo abajo y pulsa{' '}
              <strong>Guardar Configuración</strong> o <strong>Probar Telegram</strong>.
            </div>
          </div>
        )}

        {feedback && (
          <div
            className={`rounded border px-4 py-2.5 text-xs font-mono ${
              isErrorFeedback
                ? 'border-red-500/50 bg-red-950/30 text-red-300'
                : 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
            }`}
          >
            {feedback}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div>
            <label className="block text-slate-300 font-medium mb-1">
              Telegram Bot Token{' '}
              {maskedToken && (
                <span
                  className={`font-mono ${
                    tokenFormatValid ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  ({maskedToken})
                </span>
              )}
            </label>
            <input
              type="password"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={
                maskedToken
                  ? 'Pega aquí un nuevo token completo (123456789:AAH...) para actualizarlo'
                  : '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ'
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-slate-300 font-medium mb-1">
              Telegram Chat ID{' '}
              {maskedChatId && <span className="text-emerald-400 font-mono">({maskedChatId})</span>}
            </label>
            <input
              type="text"
              value={chatId}
              onChange={(e) => setChatId(e.target.value)}
              placeholder={
                maskedChatId
                  ? 'Dejar vacío para conservar el Chat ID actual'
                  : 'Ej: 5768128940 o -100192837465'
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100 focus:border-emerald-500 focus:outline-none"
            />
          </div>
        </div>

        <div className="pt-4 border-t border-slate-800">
          <h3 className="text-sm font-semibold text-slate-100 mb-3">
            Selector Granular de Eventos (On / Off)
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {EVENT_LABELS.map((item) => (
              <label
                key={item.key}
                className="flex items-start justify-between gap-3 rounded border border-slate-800 bg-[#0B0F17] p-3.5 cursor-pointer hover:border-slate-700 transition-colors"
              >
                <div>
                  <div className="text-xs font-semibold text-slate-200">{item.title}</div>
                  <div className="mt-0.5 text-[11px] text-slate-400">{item.desc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={events[item.key]}
                  onChange={() => toggleEvent(item.key)}
                  className="mt-1 h-4 w-4 accent-emerald-500 shrink-0"
                />
              </label>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-500 pt-2">
          <ShieldCheck className="h-4 w-4 text-emerald-500 shrink-0" />
          <span>
            El backend valida primero el token con <code className="font-mono">/getMe</code> y envía las alertas a{' '}
            <code className="font-mono">https://api.telegram.org/bot&lt;TOKEN&gt;/sendMessage</code>.
          </span>
        </div>
      </form>
    </div>
  );
};

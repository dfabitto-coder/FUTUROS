import React, { useEffect, useState } from 'react';
import {
  KeyRound,
  ShieldAlert,
  Activity,
  Globe,
  Sliders,
  AlertTriangle,
  RefreshCw,
  Clock,
  Copy,
  Check,
  Play,
} from 'lucide-react';
import {
  FullBotSnapshot,
  MarginMode,
  OkxAccountConfig,
  StrategyConfig,
  TradingMode,
} from '../types/index';
import { botApi } from '../api/client';
import { RiskProfileSelector } from '../components/RiskProfileSelector';
import { NotificationsPage } from './Notifications';

interface Props {
  snapshot: FullBotSnapshot;
  onRefresh: () => Promise<void>;
  onRequestLiveSwitch: () => void;
}

const AVAILABLE_PAIRS = [
  { instId: 'BTC-USDT-SWAP', sector: 'L1' },
  { instId: 'ETH-USDT-SWAP', sector: 'L1' },
  { instId: 'SOL-USDT-SWAP', sector: 'L1' },
  { instId: 'AVAX-USDT-SWAP', sector: 'L1' },
  { instId: 'SUI-USDT-SWAP', sector: 'L1' },
  { instId: 'ARB-USDT-SWAP', sector: 'L2' },
  { instId: 'OP-USDT-SWAP', sector: 'L2' },
  { instId: 'UNI-USDT-SWAP', sector: 'DeFi' },
  { instId: 'AAVE-USDT-SWAP', sector: 'DeFi' },
  { instId: 'LINK-USDT-SWAP', sector: 'Infra' },
  { instId: 'DOGE-USDT-SWAP', sector: 'Memes' },
  { instId: 'PEPE-USDT-SWAP', sector: 'Memes' },
];

export const SettingsPage: React.FC<Props> = ({
  snapshot,
  onRefresh,
  onRequestLiveSwitch,
}) => {
  const { status, config } = snapshot;

  const [credMode, setCredMode] = useState<TradingMode>(status.mode || 'demo');
  const [apiKey, setApiKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [cronSecretInput, setCronSecretInput] = useState('');
  const [copiedCronUrl, setCopiedCronUrl] = useState(false);
  const [testingCron, setTestingCron] = useState(false);
  const [credStatus, setCredStatus] = useState<{
    demoConfigured: boolean;
    demoMaskedKey: string;
    liveConfigured: boolean;
    liveMaskedKey: string;
    telegramConfigured?: boolean;
    telegramMaskedToken?: string;
    cronSecretConfigured?: boolean;
    cronSecretMasked?: string;
    upstashQuotaExceeded?: boolean;
    upstashQuotaError?: string | null;
  } | null>(null);
  const [purgingUpstash, setPurgingUpstash] = useState(false);
  const [acctConfig, setAcctConfig] = useState<OkxAccountConfig | undefined>(
    status.okxAccountConfig
  );
  const [checkingAccount, setCheckingAccount] = useState(false);

  const [watchlist, setWatchlist] = useState<string[]>(status.watchlist);
  const [riskForm, setRiskForm] = useState<StrategyConfig>(config);
  const [healthInfo, setHealthInfo] = useState<{
    status: string;
    uptimeSeconds: number;
    memoryMb: { rss: number; heapUsed: number; heapTotal: number };
    openPositionsCount: number;
    lastProcessedCandleTs: number | null;
    lastError: string | null;
    upstash: { connected: boolean; driver: string; latencyMs: number };
    okxWebSocket: { connected: boolean; endpoint: string; disconnectedSeconds: number };
  } | null>(null);

  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    setRiskForm(config);
  }, [config]);

  useEffect(() => {
    if (status.okxAccountConfig) {
      setAcctConfig((prev) => {
        if (prev?.connected && !status.okxAccountConfig?.connected) {
          return prev;
        }
        return status.okxAccountConfig;
      });
    }
  }, [status.okxAccountConfig]);

  useEffect(() => {
    void (async () => {
      try {
        const cStatus = await botApi.getCredentialsStatus();
        setCredStatus(cStatus);
        const queryMode: TradingMode =
          status.mode === 'live' && !cStatus.liveConfigured && cStatus.demoConfigured
            ? 'demo'
            : status.mode === 'demo' && !cStatus.demoConfigured && cStatus.liveConfigured
            ? 'live'
            : status.mode;
        const freshAcct = await botApi.getAccountConfig(queryMode);
        setAcctConfig(freshAcct);
      } catch {
        // ignore
      }
    })();
    void botApi.getHealthDetailed().then(setHealthInfo).catch(() => {});
  }, [status.mode]);

  const handleRefreshAccountConfig = async () => {
    setCheckingAccount(true);
    try {
      const queryMode: TradingMode =
        status.mode === 'live' && credStatus && !credStatus.liveConfigured && credStatus.demoConfigured
          ? 'demo'
          : status.mode === 'demo' && credStatus && !credStatus.demoConfigured && credStatus.liveConfigured
          ? 'live'
          : status.mode;
      const fresh = await botApi.getAccountConfig(queryMode);
      setAcctConfig(fresh);
      await onRefresh();
    } catch (err) {
      setFeedback(`Error consultando cuenta OKX: ${(err as Error).message}`);
    } finally {
      setCheckingAccount(false);
    }
  };

  const handlePurgeUpstashCache = async () => {
    setPurgingUpstash(true);
    setFeedback(null);
    try {
      const res = await botApi.purgeUpstashCache();
      setFeedback(res.message);
      const updated = await botApi.getCredentialsStatus();
      setCredStatus(updated);
    } catch (err) {
      setFeedback(`Error liberando espacio en Upstash: ${(err as Error).message}`);
    } finally {
      setPurgingUpstash(false);
    }
  };

  const handleSaveCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      const res = await botApi.saveCredentials({
        mode: credMode,
        apiKey,
        secretKey,
        passphrase,
      });
      setFeedback(res.message);
      setApiKey('');
      setSecretKey('');
      setPassphrase('');
      const [updated, freshAcct] = await Promise.all([
        botApi.getCredentialsStatus(),
        botApi.getAccountConfig(credMode),
      ]);
      setCredStatus(updated);
      setAcctConfig(freshAcct);
      await onRefresh();
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    }
  };

  const handleSaveCronSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cronSecretInput.trim()) return;
    setFeedback(null);
    try {
      const res = await botApi.saveCredentials({
        cronSecret: cronSecretInput.trim(),
      });
      setFeedback(res.message);
      setCronSecretInput('');
      const updated = await botApi.getCredentialsStatus();
      setCredStatus(updated);
    } catch (err) {
      setFeedback(`Error guardando CRON_SECRET: ${(err as Error).message}`);
    }
  };

  const handleTestCronEndpoint = async () => {
    const tokenToTest = cronSecretInput.trim();
    if (!tokenToTest) {
      setFeedback(
        'Introduce tu token CRON_SECRET en el campo de abajo para probar una llamada directa a GET /api/cron/tick?token=...'
      );
      return;
    }
    setTestingCron(true);
    setFeedback(null);
    try {
      if (!credStatus?.cronSecretConfigured) {
        await botApi.saveCredentials({ cronSecret: tokenToTest });
      }
      const res = await botApi.triggerCronTick(tokenToTest);
      setFeedback(
        `Cron Tick ejecutado ({ status: "${res.status}", action: "${res.action}" }) · ${res.details || ''}`
      );
      const updated = await botApi.getCredentialsStatus();
      setCredStatus(updated);
      await onRefresh();
    } catch (err) {
      setFeedback(`Error en Cron Tick: ${(err as Error).message}`);
    } finally {
      setTestingCron(false);
    }
  };

  const handleSaveRiskLimits = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      const res = await botApi.updateConfig(riskForm);
      setFeedback(res.message);
      await onRefresh();
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    }
  };

  const togglePairInWatchlist = async (instId: string) => {
    const exists = watchlist.includes(instId);
    const next = exists
      ? watchlist.filter((item) => item !== instId)
      : [...watchlist, instId];
    if (next.length === 0) return;
    setWatchlist(next);
    const res = await botApi.updateWatchlist(next);
    setWatchlist(res.watchlist);
    setFeedback(`Watchlist multi-par actualizada (${res.watchlist.length} pares activos).`);
    await onRefresh();
  };

  const currentTdMode: MarginMode = riskForm.tdMode === 'isolated' ? 'isolated' : 'cross';
  const appOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://tu-dominio.vercel.app';
  const cronTickUrlExample = `${appOrigin}/api/cron/tick?token=${
    cronSecretInput.trim() || 'TU_CRON_SECRET'
  }`;

  return (
    <div className="space-y-6 min-w-0">
      {feedback && (
        <div className="rounded border border-emerald-500/40 bg-emerald-950/20 px-4 py-2.5 text-xs text-emerald-300 font-mono">
          {feedback}
        </div>
      )}

      {/* Resumen Rápido de Persistencia de Credenciales en Upstash Redis + Bóveda AES-256-GCM */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-emerald-400" />
              Estado de Persistencia en Upstash Redis + Bóveda AES-256-GCM (<code className="font-mono text-xs">GET /api/credentials/status</code>)
            </h2>
            <p className="text-xs text-slate-400">
              Cifrado AES-256-GCM en servidor con caché en memoria (ahorro &gt;95% llamadas Upstash) y Bóveda Serverless anticorte de cuota.
            </p>
          </div>
          <button
            type="button"
            disabled={purgingUpstash}
            onClick={handlePurgeUpstashCache}
            className="px-3 py-1.5 text-xs font-semibold text-amber-200 bg-amber-950/40 hover:bg-amber-900/50 border border-amber-500/40 rounded transition-colors whitespace-nowrap self-start sm:self-auto"
          >
            {purgingUpstash ? 'Liberando espacio...' : '🧹 Liberar Espacio en Upstash (Borrar Logs/Caché)'}
          </button>
        </div>

        {credStatus?.upstashQuotaExceeded && (
          <div className="rounded border border-amber-500/50 bg-amber-950/30 p-3 text-xs text-amber-200 space-y-1">
            <div className="font-semibold text-amber-300">
              ⚡ Cuota de Upstash Redis agotada — Bóveda Serverless AES-256-GCM Activa
            </div>
            <p className="text-[11px] text-amber-200/90">
              Upstash rechazó escrituras por límite de llamadas/espacio ({credStatus.upstashQuotaError || 'Límite diario superado'}), pero tus credenciales de OKX están protegidas por la Bóveda Cifrada del Servidor (<code className="font-mono">/tmp</code> + token <code className="font-mono">AES-256-GCM</code>) y <strong>no se borrarán al recargar la página</strong>.
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs font-mono">
          <div
            className={`p-3 rounded border ${
              credStatus?.demoConfigured
                ? 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
                : 'border-rose-500/40 bg-rose-950/20 text-rose-300'
            }`}
          >
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-sans mb-0.5">
              Cuenta OKX Demo (Simulación)
            </div>
            <div className="font-sans font-semibold">
              {credStatus?.demoConfigured
                ? '✅ OKX Demo Conectado (Guardado en Upstash)'
                : '❌ OKX Demo: Faltan credenciales'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400 truncate">
              {credStatus?.demoMaskedKey || 'credenciales:<userId>:demo'}
            </div>
          </div>

          <div
            className={`p-3 rounded border ${
              credStatus?.liveConfigured
                ? 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
                : status.mode === 'live'
                ? 'border-rose-500/40 bg-rose-950/20 text-rose-300'
                : 'border-slate-700 bg-slate-900/40 text-slate-300'
            }`}
          >
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-sans mb-0.5">
              Cuenta OKX Real (Live)
            </div>
            <div className="font-sans font-semibold">
              {credStatus?.liveConfigured
                ? '✅ OKX Real Conectado (Guardado en Upstash)'
                : status.mode === 'live'
                ? '❌ OKX Real: Faltan credenciales'
                : '⚪ OKX Real: No configurada (Opcional en Demo)'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400 truncate">
              {credStatus?.liveMaskedKey || 'Opcional si operas en modo Demo'}
            </div>
          </div>

          <div
            className={`p-3 rounded border ${
              credStatus?.telegramConfigured || status.telegramConfigured
                ? 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
                : 'border-rose-500/40 bg-rose-950/20 text-rose-300'
            }`}
          >
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-sans mb-0.5">
              Alertas Bot de Telegram
            </div>
            <div className="font-sans font-semibold">
              {credStatus?.telegramConfigured || status.telegramConfigured
                ? '✅ Telegram Conectado (Guardado en Upstash)'
                : '❌ Telegram: Faltan credenciales'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400 truncate">
              {credStatus?.telegramMaskedToken || 'telegram:<userId>'}
            </div>
          </div>
        </div>
      </div>

      {/* Widget: Estado de la Cuenta OKX (GET /api/v5/account/config) */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <h2 className="text-base font-semibold text-slate-100 flex items-center gap-2">
              <Activity className="h-4 w-4 text-emerald-400" />
              Estado de la Cuenta OKX (<code className="font-mono text-xs">/api/v5/account/config</code>)
            </h2>
            <p className="text-xs text-slate-400">
              Verifica el nivel de margen de tu cuenta OKX, el modo de posición (Neto vs Long/Short) y el modo de margen (<code className="font-mono">tdMode</code>).
            </p>
          </div>
          <button
            type="button"
            disabled={checkingAccount}
            onClick={handleRefreshAccountConfig}
            className="px-3.5 py-2 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap self-start sm:self-auto"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-emerald-400 ${checkingAccount ? 'animate-spin' : ''}`} />
            {checkingAccount ? 'Consultando OKX...' : 'Actualizar Estado OKX'}
          </button>
        </div>

        {/* Alerta Roja si la cuenta está en modo Simple */}
        {acctConfig?.isSimpleMode && (
          <div className="rounded-lg border-2 border-red-500 bg-red-950/50 p-4 flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-red-400 shrink-0 mt-0.5" />
            <div className="text-xs text-red-200 space-y-1">
              <div className="text-sm font-bold text-red-300">
                ⚠️ MODO DE CUENTA &ldquo;SIMPLE&rdquo; DETECTADO EN OKX (Error 51010)
              </div>
              <p>
                Tu cuenta de OKX está configurada en modo <strong>Simple</strong> (<code className="font-mono">acctLv = 1</code>), el cual solo permite Spot y bloquea todas las órdenes de futuros perpetuos (SWAP).
              </p>
              <p>
                <strong>Solución en OKX:</strong> Ve a tu cuenta de OKX &rarr; Trading &rarr; Configuración &rarr; Modo de cuenta y cámbialo a{' '}
                <span className="underline font-semibold text-white">
                  &ldquo;Margen de una sola moneda&rdquo; (Single-currency margin)
                </span>{' '}
                o{' '}
                <span className="underline font-semibold text-white">
                  &ldquo;Margen de cartera&rdquo; (Portfolio margin)
                </span>{' '}
                para poder operar futuros.
              </p>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs font-mono">
          <div className="p-3.5 rounded border border-slate-800 bg-[#0B0F17]">
            <div className="text-slate-400 font-sans">Modo de Cuenta OKX (acctLv)</div>
            <div
              className={`mt-1.5 font-semibold ${
                acctConfig?.isSimpleMode
                  ? 'text-red-400'
                  : acctConfig?.connected || credStatus?.demoConfigured || credStatus?.liveConfigured
                  ? 'text-emerald-400'
                  : 'text-amber-400'
              }`}
            >
              {acctConfig?.connected
                ? acctConfig.acctLvLabel
                : credStatus?.demoConfigured || credStatus?.liveConfigured
                ? `✅ Credenciales OKX Conectadas (${
                    credStatus?.demoConfigured
                      ? `DEMO: ${credStatus.demoMaskedKey}`
                      : `REAL: ${credStatus.liveMaskedKey}`
                  })`
                : acctConfig?.acctLvLabel || 'Sin verificar'}
            </div>
          </div>

          <div className="p-3.5 rounded border border-slate-800 bg-[#0B0F17]">
            <div className="text-slate-400 font-sans">Modo de Posición OKX (posMode)</div>
            <div className="mt-1.5 font-semibold text-slate-100">
              {acctConfig?.connected && acctConfig.posModeLabel !== 'Desconocido'
                ? acctConfig.posModeLabel
                : credStatus?.demoConfigured || credStatus?.liveConfigured
                ? 'Conectado (Pulsa Actualizar Estado OKX para sincronizar)'
                : acctConfig?.posModeLabel || 'Desconocido'}
            </div>
            {acctConfig?.posMode === 'net_mode' && (
              <div className="mt-1 text-[11px] text-amber-300 font-sans">
                En modo Neto no se permite abrir Long y Short al mismo tiempo en el mismo par.
              </div>
            )}
          </div>

          <div className="p-3.5 rounded border border-slate-800 bg-[#0B0F17]">
            <div className="text-slate-400 font-sans mb-1.5">
              Modo de Margen de Órdenes (<code className="font-mono">tdMode</code>)
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={async () => {
                  const next = { ...riskForm, tdMode: 'cross' as MarginMode };
                  setRiskForm(next);
                  const res = await botApi.updateConfig({ tdMode: 'cross' });
                  setFeedback(`Modo de margen actualizado a CROSS (Cruzado). ${res.message}`);
                  await onRefresh();
                }}
                className={`flex-1 py-1.5 px-2.5 rounded border text-center font-semibold transition-colors ${
                  currentTdMode === 'cross'
                    ? 'border-emerald-500 bg-emerald-950/30 text-emerald-300'
                    : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                }`}
              >
                Cross (Cruzado)
              </button>
              <button
                type="button"
                onClick={async () => {
                  const next = { ...riskForm, tdMode: 'isolated' as MarginMode };
                  setRiskForm(next);
                  const res = await botApi.updateConfig({ tdMode: 'isolated' });
                  setFeedback(`Modo de margen actualizado a ISOLATED (Aislado). ${res.message}`);
                  await onRefresh();
                }}
                className={`flex-1 py-1.5 px-2.5 rounded border text-center font-semibold transition-colors ${
                  currentTdMode === 'isolated'
                    ? 'border-emerald-500 bg-emerald-950/30 text-emerald-300'
                    : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                }`}
              >
                Isolated (Aislado)
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 1. Selector de Perfil de Riesgo: [ Conservador ] | [ Normal ] | [ Arriesgado ] */}
      <RiskProfileSelector
        config={config}
        onRefresh={onRefresh}
        onFeedback={(msg) => setFeedback(msg)}
      />

      {/* 2. Configuración de Telegram (Integrado en Ajustes) */}
      <NotificationsPage />

      {/* 3. Entorno de Ejecución OKX y Modo Autónomo */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-100 flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-amber-400" />
              Entorno de Ejecución OKX y Modo Autónomo
            </h2>
            <p className="text-xs text-slate-400">
              En modo DEMO el cliente inyecta <code className="font-mono">x-simulated-trading: 1</code>.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              role="switch"
              aria-checked={riskForm.autonomousMode !== false}
              onClick={async () => {
                const nextVal = !(riskForm.autonomousMode !== false);
                const nextConfig = {
                  ...riskForm,
                  autonomousMode: nextVal,
                  requireManualResumeAfterCooldown: !nextVal,
                };
                setRiskForm(nextConfig);
                const res = await botApi.updateConfig({
                  autonomousMode: nextVal,
                  requireManualResumeAfterCooldown: !nextVal,
                });
                setFeedback(
                  nextVal
                    ? 'Modo Autónomo (Auto-Resume) ACTIVADO: el bot arrancará directamente en RUNNING y auto-aprobará estrategias.'
                    : res.message
                );
                await onRefresh();
              }}
              className="flex items-center gap-2.5 px-3.5 py-2 rounded border border-slate-700 bg-[#0B0F17] text-xs font-medium text-slate-100 hover:border-slate-600 transition-colors"
            >
              <span>Modo Autónomo (Auto-Resume)</span>
              <span
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                  riskForm.autonomousMode !== false ? 'bg-emerald-500' : 'bg-slate-600'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                    riskForm.autonomousMode !== false ? 'translate-x-4' : 'translate-x-1'
                  }`}
                />
              </span>
            </button>

            <button
              type="button"
              onClick={async () => {
                if (status.mode !== 'demo') {
                  const res = await botApi.switchMode('demo');
                  setFeedback(res.message);
                  await onRefresh();
                }
              }}
              className={`px-4 py-2 text-xs font-bold rounded transition-colors whitespace-nowrap ${
                status.mode === 'demo'
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              [ DEMO ] Simulación OKX
            </button>

            <button
              type="button"
              onClick={() => {
                if (status.mode !== 'live') {
                  onRequestLiveSwitch();
                }
              }}
              className={`px-4 py-2 text-xs font-bold rounded transition-colors whitespace-nowrap ${
                status.mode === 'live'
                  ? 'bg-red-600 text-white'
                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              [ REAL ] Cuenta OKX Live
            </button>
          </div>
        </div>

        <div className="rounded border border-amber-500/40 bg-amber-950/30 px-4 py-3 text-xs text-amber-200 font-medium">
          ⚠️ Advertencia Cuenta Real: El modo autónomo en cuenta real operará con tu dinero sin pedir permiso. Asegúrate de haber probado en Demo
        </div>
      </div>

      {/* 4. Credenciales API OKX y Watchlist Multi-Par */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <form
          onSubmit={handleSaveCredentials}
          className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4"
        >
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-emerald-400" />
                Credenciales API de OKX (AES-256-GCM)
              </h3>
              <p className="text-xs text-slate-400">
                Envío directo a <code className="font-mono">POST /api/credentials</code> &rarr; Upstash <code className="font-mono">credenciales:&lt;userId&gt;:&lt;mode&gt;</code>
              </p>
            </div>
            <div className="flex items-center gap-1 p-1 bg-[#0B0F17] rounded border border-slate-800 text-xs">
              <button
                type="button"
                onClick={() => setCredMode('demo')}
                className={`px-2.5 py-1 rounded font-mono ${
                  credMode === 'demo' ? 'bg-slate-800 text-emerald-400' : 'text-slate-400'
                }`}
              >
                DEMO
              </button>
              <button
                type="button"
                onClick={() => setCredMode('live')}
                className={`px-2.5 py-1 rounded font-mono ${
                  credMode === 'live' ? 'bg-slate-800 text-red-400' : 'text-slate-400'
                }`}
              >
                REAL
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs font-mono bg-[#0B0F17] p-3 rounded border border-slate-800">
            <div>
              <div className="text-slate-400 font-sans mb-0.5">Estado DEMO:</div>
              <div className={credStatus?.demoConfigured ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                {credStatus?.demoConfigured
                  ? '✅ OKX Demo Conectado (Guardado en Upstash)'
                  : '❌ OKX Demo: Faltan credenciales'}
              </div>
              {credStatus?.demoConfigured && (
                <div className="text-[11px] text-slate-400 truncate mt-0.5">{credStatus.demoMaskedKey}</div>
              )}
            </div>
            <div>
              <div className="text-slate-400 font-sans mb-0.5">Estado REAL:</div>
              <div
                className={
                  credStatus?.liveConfigured
                    ? 'text-emerald-400 font-semibold'
                    : status.mode === 'live'
                    ? 'text-rose-400 font-semibold'
                    : 'text-slate-400 font-semibold'
                }
              >
                {credStatus?.liveConfigured
                  ? '✅ OKX Real Conectado (Guardado en Upstash)'
                  : status.mode === 'live'
                  ? '❌ OKX Real: Faltan credenciales'
                  : '⚪ No configurada (Opcional en Demo)'}
              </div>
              {credStatus?.liveConfigured && (
                <div className="text-[11px] text-slate-400 truncate mt-0.5">{credStatus.liveMaskedKey}</div>
              )}
            </div>
          </div>

          <div className="space-y-3 text-xs">
            <div>
              <label className="block text-slate-300 mb-1">
                OKX API Key ({credMode.toUpperCase()})
              </label>
              <input
                type="password"
                required
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="Introduce tu OKX API Key"
                className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
              />
            </div>

            <div>
              <label className="block text-slate-300 mb-1">
                OKX Secret Key ({credMode.toUpperCase()})
              </label>
              <input
                type="password"
                required
                value={secretKey}
                onChange={(e) => setSecretKey(e.target.value)}
                placeholder="Introduce tu OKX Secret Key"
                className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
              />
            </div>

            <div>
              <label className="block text-slate-300 mb-1">
                OKX Passphrase ({credMode.toUpperCase()})
              </label>
              <input
                type="password"
                required
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder="Introduce tu OKX Passphrase"
                className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
              />
            </div>
          </div>

          <button
            type="submit"
            className="w-full py-2 px-4 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition-colors"
          >
            Guardar Credenciales en Upstash ({credMode.toUpperCase()})
          </button>
        </form>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
          <div className="border-b border-slate-800 pb-3">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Globe className="h-4 w-4 text-emerald-400" />
              Watchlist Multi-Par
            </h3>
            <p className="text-xs text-slate-400">
              Selecciona los instrumentos perpetuos que el motor evaluará automáticamente en cada tick.
            </p>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs font-mono">
            {AVAILABLE_PAIRS.map((item) => {
              const active = watchlist.includes(item.instId);
              return (
                <button
                  key={item.instId}
                  type="button"
                  onClick={() => togglePairInWatchlist(item.instId)}
                  className={`p-2.5 rounded border text-left transition-colors flex items-center justify-between ${
                    active
                      ? 'border-emerald-500/60 bg-emerald-950/20 text-slate-100'
                      : 'border-slate-800 bg-[#0B0F17] text-slate-400 hover:border-slate-700'
                  }`}
                >
                  <span className="truncate">{item.instId.replace('-USDT-SWAP', '')}</span>
                  <span className="text-[11px] text-slate-400">{item.sector}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 4B. Adaptación para Cron Jobs Externos (Serverless / Vercel / cron-job.org) */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100 flex flex-wrap items-center gap-2">
              <Clock className="h-4 w-4 text-sky-400" />
              <span>Cron Job Externo Serverless (<code className="font-mono text-xs">GET /api/cron/tick?token=TU_CRON_SECRET</code>)</span>
              <span
                className={`px-2 py-0.5 text-[11px] font-mono rounded border ${
                  credStatus?.cronSecretConfigured
                    ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-300'
                    : 'border-amber-500/40 bg-amber-950/30 text-amber-300'
                }`}
              >
                {credStatus?.cronSecretConfigured
                  ? `✅ CRON_SECRET Configurado (${credStatus.cronSecretMasked})`
                  : '⚠️ Configura tu CRON_SECRET'}
              </span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Compatible con Vercel Serverless y Render Free (sin bucles infinitos <code className="font-mono">setInterval</code>). Configura cron-job.org cada 1 o 5 minutos hacia este endpoint.
            </p>
          </div>
        </div>

        <form onSubmit={handleSaveCronSecret} className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-end text-xs">
          <div className="lg:col-span-2">
            <label className="block text-slate-300 font-medium mb-1">
              Token Secreto (<code className="font-mono">CRON_SECRET</code>)
            </label>
            <input
              type="password"
              value={cronSecretInput}
              onChange={(e) => setCronSecretInput(e.target.value)}
              placeholder="Define o pega tu CRON_SECRET (ej. mi_token_secreto_cron_2026)"
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              type="submit"
              className="flex-1 py-2 px-3 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition-colors whitespace-nowrap"
            >
              Guardar CRON_SECRET
            </button>
            <button
              type="button"
              disabled={testingCron}
              onClick={handleTestCronEndpoint}
              className="py-2 px-3 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-100 transition-colors flex items-center gap-1.5 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5 text-sky-400" />
              {testingCron ? 'Ejecutando...' : 'Probar Tick'}
            </button>
          </div>
        </form>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          <div className="p-3.5 rounded border border-slate-800 bg-[#0B0F17] space-y-2">
            <div className="text-slate-300 font-semibold">
              URL para tu servicio de Cron Job externo (ej. cron-job.org cada 1 o 5 min):
            </div>
            <div className="flex items-center justify-between gap-2 p-2 rounded bg-[#111827] border border-slate-800 font-mono text-[11px] text-sky-300 break-all">
              <span>{cronTickUrlExample}</span>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(cronTickUrlExample);
                  setCopiedCronUrl(true);
                  setTimeout(() => setCopiedCronUrl(false), 2000);
                }}
                className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 shrink-0 flex items-center gap-1"
              >
                {copiedCronUrl ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedCronUrl ? 'Copiado' : 'Copiar'}</span>
              </button>
            </div>
            <div className="text-[11px] text-slate-400">
              Respuesta inmediata JSON: <code className="font-mono">{`{ "status": "ok", "action": "hold" | "traded" }`}</code>
            </div>
          </div>

          <div className="p-3.5 rounded border border-slate-800 bg-[#0B0F17] space-y-1.5">
            <div className="text-slate-300 font-semibold">
              Variables de Entorno requeridas en Vercel / Render:
            </div>
            <ul className="font-mono text-[11px] text-slate-300 space-y-1">
              <li>
                <span className="text-emerald-400">UPSTASH_REDIS_REST_URL</span> = URL HTTPS de tu base Upstash Redis
              </li>
              <li>
                <span className="text-emerald-400">UPSTASH_REDIS_REST_TOKEN</span> = Token REST de tu base Upstash Redis
              </li>
              <li>
                <span className="text-sky-400">CRON_SECRET</span> = El mismo token secreto configurado en tu Cron Job
              </li>
              <li>
                <span className="text-amber-400">ENCRYPTION_MASTER_KEY</span> = Clave hexadecimal de 64 caracteres (AES-256-GCM)
              </li>
            </ul>
          </div>
        </div>
      </div>

      {/* 5. Límites de Kill Switch Adaptados al Perfil */}
      <form
        onSubmit={handleSaveRiskLimits}
        className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Sliders className="h-4 w-4 text-emerald-400" />
              Límites de Seguridad y Kill Switches (Adaptados al Perfil)
            </h3>
            <p className="text-xs text-slate-400">
              Se ajustan automáticamente al cambiar entre Conservador, Normal y Arriesgado, o puedes personalizarlos.
            </p>
          </div>
          <button
            type="submit"
            className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded transition-colors whitespace-nowrap self-start sm:self-auto"
          >
            Guardar Límites
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <div>
            <label className="block text-slate-400 mb-1">
              Riesgo por Operación (%)
            </label>
            <input
              type="number"
              step="0.1"
              value={riskForm.riskPercent}
              onChange={(e) =>
                setRiskForm({ ...riskForm, riskPercent: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">
              Máx Posiciones Abiertas
            </label>
            <input
              type="number"
              value={riskForm.maxTotalOpenPositions}
              onChange={(e) =>
                setRiskForm({ ...riskForm, maxTotalOpenPositions: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">
              Stop-Loss (%)
            </label>
            <input
              type="number"
              step="0.1"
              value={riskForm.stopLossPercent}
              onChange={(e) =>
                setRiskForm({ ...riskForm, stopLossPercent: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">
              Take-Profit (%)
            </label>
            <input
              type="number"
              step="0.1"
              value={riskForm.takeProfitPercent}
              onChange={(e) =>
                setRiskForm({ ...riskForm, takeProfitPercent: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">
              Pérdida Diaria Máx DEMO (%)
            </label>
            <input
              type="number"
              step="0.1"
              value={riskForm.maxDailyLossPercentDemo}
              onChange={(e) =>
                setRiskForm({ ...riskForm, maxDailyLossPercentDemo: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">
              Pérdida Diaria Máx REAL (%)
            </label>
            <input
              type="number"
              step="0.1"
              value={riskForm.maxDailyLossPercentLive}
              onChange={(e) =>
                setRiskForm({ ...riskForm, maxDailyLossPercentLive: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">
              Máx Posiciones por Sector
            </label>
            <input
              type="number"
              value={riskForm.maxOpenPositionsPerSector}
              onChange={(e) =>
                setRiskForm({ ...riskForm, maxOpenPositionsPerSector: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">
              Pérdidas Consecutivas (Cooldown)
            </label>
            <input
              type="number"
              value={riskForm.maxConsecutiveLosses}
              onChange={(e) =>
                setRiskForm({ ...riskForm, maxConsecutiveLosses: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>
        </div>
      </form>

      {/* Diagnóstico de Salud */}
      {healthInfo && (
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-3">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Activity className="h-4 w-4 text-emerald-400" />
              Diagnóstico de Salud del Sistema
            </h3>
            <span className="text-xs font-mono text-emerald-400">
              {healthInfo.status} · Uptime: {healthInfo.uptimeSeconds}s
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs font-mono tabular-nums">
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Upstash Redis</div>
              <div className="mt-1 text-slate-100">
                {healthInfo.upstash.connected ? 'CONECTADO' : 'ERROR'} ({healthInfo.upstash.driver} ·{' '}
                {healthInfo.upstash.latencyMs}ms)
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">OKX WebSocket</div>
              <div className="mt-1 text-slate-100 truncate" title={healthInfo.okxWebSocket.endpoint}>
                {healthInfo.okxWebSocket.connected ? 'ACTIVO' : 'CAÍDO'}
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Memoria Node.js</div>
              <div className="mt-1 text-slate-100">
                {healthInfo.memoryMb.rss} MB / {healthInfo.memoryMb.heapUsed} MB
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

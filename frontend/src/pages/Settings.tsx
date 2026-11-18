import React, { useEffect, useState } from 'react';
import {
  KeyRound,
  ShieldAlert,
  Activity,
  Globe,
  Sliders,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import {
  FullBotSnapshot,
  MarginMode,
  OkxAccountConfig,
  StrategyConfig,
  TradingMode,
} from '../types/index.ts';
import { botApi } from '../api/client.ts';
import { RiskProfileSelector } from '../components/RiskProfileSelector.tsx';
import { NotificationsPage } from './Notifications.tsx';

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

  const [credMode, setCredMode] = useState<TradingMode>('demo');
  const [apiKey, setApiKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [credStatus, setCredStatus] = useState<{
    demoConfigured: boolean;
    demoMaskedKey: string;
    liveConfigured: boolean;
    liveMaskedKey: string;
  } | null>(null);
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
      setAcctConfig(status.okxAccountConfig);
    }
  }, [status.okxAccountConfig]);

  useEffect(() => {
    void botApi.getCredentialsStatus().then(setCredStatus);
    void botApi.getHealthDetailed().then(setHealthInfo);
    void botApi.getAccountConfig(status.mode).then(setAcctConfig).catch(() => {});
  }, [status.mode]);

  const handleRefreshAccountConfig = async () => {
    setCheckingAccount(true);
    try {
      const fresh = await botApi.getAccountConfig(status.mode);
      setAcctConfig(fresh);
      await onRefresh();
    } catch (err) {
      setFeedback(`Error consultando cuenta OKX: ${(err as Error).message}`);
    } finally {
      setCheckingAccount(false);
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

  return (
    <div className="space-y-6 min-w-0">
      {feedback && (
        <div className="rounded border border-emerald-500/40 bg-emerald-950/20 px-4 py-2.5 text-xs text-emerald-300 font-mono">
          {feedback}
        </div>
      )}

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
                  : acctConfig?.connected
                  ? 'text-emerald-400'
                  : 'text-amber-400'
              }`}
            >
              {acctConfig?.acctLvLabel || 'Sin verificar'}
            </div>
          </div>

          <div className="p-3.5 rounded border border-slate-800 bg-[#0B0F17]">
            <div className="text-slate-400 font-sans">Modo de Posición OKX (posMode)</div>
            <div className="mt-1.5 font-semibold text-slate-100">
              {acctConfig?.posModeLabel || 'Desconocido'}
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
              En modo DEMO el cliente inyecta <code className="font-mono">x-simulated-trading: 1</code> y conecta a{' '}
              <code className="font-mono">wss://wspap.okx.com:8443</code>.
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
                Clave Upstash: <code className="font-mono">credenciales:&lt;userId&gt;:&lt;mode&gt;</code>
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

          {credStatus && (
            <div className="grid grid-cols-2 gap-3 text-xs font-mono bg-[#0B0F17] p-3 rounded border border-slate-800">
              <div>
                <div className="text-slate-400 font-sans">Estado DEMO:</div>
                <div className="text-emerald-400 truncate">{credStatus.demoMaskedKey}</div>
              </div>
              <div>
                <div className="text-slate-400 font-sans">Estado REAL:</div>
                <div className={`truncate ${credStatus.liveConfigured ? 'text-amber-400' : 'text-slate-500'}`}>
                  {credStatus.liveMaskedKey}
                </div>
              </div>
            </div>
          )}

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
            Guardar Credenciales ({credMode.toUpperCase()})
          </button>
        </form>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
          <div className="border-b border-slate-800 pb-3">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Globe className="h-4 w-4 text-emerald-400" />
              Watchlist Multi-Par
            </h3>
            <p className="text-xs text-slate-400">
              Selecciona los instrumentos perpetuos que el motor evaluará automáticamente.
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

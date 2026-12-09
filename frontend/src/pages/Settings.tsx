import React, { useEffect, useRef, useState } from 'react';
import {
  KeyRound,
  ShieldAlert,
  Activity,
  Globe,
  Sliders,
  AlertTriangle,
  RefreshCw,
  Sun,
  Moon,
  Bell,
  ChevronDown,
  Sparkles,
  Check,
} from 'lucide-react';
import {
  FullBotSnapshot,
  MarginMode,
  MarketRegime,
  OkxAccountConfig,
  RiskProfile,
  StrategyConfig,
  TradingMode,
} from '../types/index';
import { botApi } from '../api/client';
import { RiskProfileSelector } from '../components/RiskProfileSelector';
import { NotificationsPage } from './Notifications';

interface Props {
  snapshot: FullBotSnapshot;
  onRefresh: () => Promise<void>;
  onConfigApplied?: (config: StrategyConfig) => void;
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

const TIMEFRAME_MINUTES: Record<string, number> = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '1H': 60,
  '4H': 240,
  '1D': 1440,
};

type SettingsTab = 'operacion' | 'cuentas' | 'notificaciones' | 'sistema';

const TABS: Array<{ id: SettingsTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'operacion', label: 'Operación', icon: Sliders },
  { id: 'cuentas', label: 'Cuentas', icon: KeyRound },
  { id: 'notificaciones', label: 'Alertas', icon: Bell },
  { id: 'sistema', label: 'Sistema', icon: Activity },
];

/** Componente Acordeón reutilizable */
const Section: React.FC<{
  title: string;
  subtitle?: string;
  icon: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}> = ({ title, subtitle, icon, open, onToggle, children }) => (
  <div className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
    <button
      type="button"
      onClick={onToggle}
      className="w-full flex items-center justify-between gap-3 p-4 sm:p-5 text-left hover:bg-slate-800/40 transition-colors"
    >
      <div className="flex items-center gap-3 min-w-0">
        <span className="shrink-0">{icon}</span>
        <div className="min-w-0">
          <div className="text-sm font-semibold text-slate-100 truncate">{title}</div>
          {subtitle && <div className="text-xs text-slate-400 truncate">{subtitle}</div>}
        </div>
      </div>
      <ChevronDown
        className={`h-4 w-4 text-slate-400 shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
      />
    </button>
    {open && (
      <div className="px-4 sm:px-5 pb-4 sm:pb-5 pt-4 border-t border-slate-800 space-y-4">
        {children}
      </div>
    )}
  </div>
);

export const SettingsPage: React.FC<Props> = ({
  snapshot,
  onRefresh,
  onConfigApplied,
  onRequestLiveSwitch,
}) => {
  const { status, config } = snapshot;

  // ---- Estado de UI (tabs + acordeones) ----
  const [activeTab, setActiveTab] = useState<SettingsTab>('operacion');
  const [open, setOpen] = useState<Record<string, boolean>>({
    perfil: true,        // ✅ Abierto: para que veas el selector al entrar
    limites: false,      // 🔒 Cerrado por defecto
    avanzados: false,    // 🔒 Cerrado por defecto
    entorno: false,      // 🔒 Cerrado por defecto
    watchlist: false,    // 🔒 Cerrado por defecto
    conexiones: false,   // 🔒 Cerrado por defecto
    credenciales: false, // 🔒 Cerrado por defecto
    cuenta: false,       // 🔒 Cerrado por defecto
    notificaciones: false, // 🔒 Cerrado por defecto
    tema: false,         // 🔒 Cerrado por defecto
    cuota: false,        // 🔒 Cerrado por defecto
    salud: false,        // 🔒 Cerrado por defecto
  });
  const toggle = (k: string) => setOpen((p) => ({ ...p, [k]: !p[k] }));

  // ---- Estado de negocio ----
  const [credMode, setCredMode] = useState<TradingMode>(status.mode || 'demo');
  const [apiKey, setApiKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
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
  const [acctConfig, setAcctConfig] = useState<OkxAccountConfig | undefined>(status.okxAccountConfig);
  const [checkingAccount, setCheckingAccount] = useState(false);
  const [selectedPairs, setSelectedPairs] = useState<string[]>(status.watchlist);
  const [savingWatchlist, setSavingWatchlist] = useState(false);
  const watchlistDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [riskForm, setRiskForm] = useState<StrategyConfig>(config);
  const lastConfigJsonRef = useRef<string>(JSON.stringify(config));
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
  const [isErrorFeedback, setIsErrorFeedback] = useState(false);
  const [savingAdvanced, setSavingAdvanced] = useState(false);
  const [analysisPair, setAnalysisPair] = useState<string>(status.activeInstId || 'BTC-USDT-SWAP');
  const [analyzingProfile, setAnalyzingProfile] = useState(false);
  const [applyingSuggested, setApplyingSuggested] = useState(false);
  const [profileSuggestion, setProfileSuggestion] = useState<{
    recommendedProfile: RiskProfile;
    label: string;
    instId: string;
    regime: MarketRegime;
    regimeLabel: string;
    reason: string;
    metrics: {
      profitFactor: number;
      winRate: number;
      maxDrawdown: number;
      netPnlPercent: number;
      totalTrades: number;
    };
  } | null>(null);
  const [isLightTheme, setIsLightTheme] = useState<boolean>(() => {
    try { return localStorage.getItem('app-theme') === 'light'; } catch { return false; }
  });

  // ---- Effects ----
  useEffect(() => {
    const nextTheme: 'dark' | 'light' = isLightTheme ? 'light' : 'dark';
    try { localStorage.setItem('app-theme', nextTheme); } catch { /* ignore */ }
    if (isLightTheme) {
      document.documentElement.classList.remove('dark');
      document.documentElement.classList.add('light-theme', 'light');
      document.body.classList.add('light-theme', 'light');
    } else {
      document.documentElement.classList.add('dark');
      document.documentElement.classList.remove('light-theme', 'light');
      document.body.classList.remove('light-theme', 'light');
    }
    window.dispatchEvent(new CustomEvent('app-theme-change', { detail: nextTheme }));
  }, [isLightTheme]);

  useEffect(() => {
    const serialized = JSON.stringify(config);
    if (serialized !== lastConfigJsonRef.current) {
      lastConfigJsonRef.current = serialized;
      setRiskForm(config);
    }
  }, [config]);

  useEffect(() => {
    if (status.okxAccountConfig) {
      setAcctConfig((prev) => {
        if (prev?.connected && !status.okxAccountConfig?.connected) return prev;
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
          status.mode === 'live' && !cStatus.liveConfigured && cStatus.demoConfigured ? 'demo'
          : status.mode === 'demo' && !cStatus.demoConfigured && cStatus.liveConfigured ? 'live'
          : status.mode;
        const freshAcct = await botApi.getAccountConfig(queryMode);
        setAcctConfig(freshAcct);
      } catch { /* ignore */ }
    })();
    void botApi.getHealthDetailed().then(setHealthInfo).catch(() => {});
  }, [status.mode]);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const res = await botApi.getWatchlist();
        if (!mounted) return;
        const saved = Array.isArray(res.instIds) && res.instIds.length > 0 ? res.instIds
          : Array.isArray(res.watchlist) && res.watchlist.length > 0 ? res.watchlist : [];
        if (saved.length > 0) setSelectedPairs(saved);
      } catch { /* fallback */ }
    })();
    return () => {
      mounted = false;
      if (watchlistDebounceRef.current) clearTimeout(watchlistDebounceRef.current);
    };
  }, []);

  // ---- Handlers ----
  const handleRefreshAccountConfig = async () => {
    setCheckingAccount(true);
    try {
      const queryMode: TradingMode =
        status.mode === 'live' && credStatus && !credStatus.liveConfigured && credStatus.demoConfigured ? 'demo'
        : status.mode === 'demo' && credStatus && !credStatus.demoConfigured && credStatus.liveConfigured ? 'live'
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
      const res = await botApi.saveCredentials({ mode: credMode, apiKey, secretKey, passphrase });
      setFeedback(res.message);
      setApiKey(''); setSecretKey(''); setPassphrase('');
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
    setIsErrorFeedback(false);
    try {
      const res = await botApi.updateConfig(riskForm);
      setRiskForm(res.config); // ✅ FIX CRÍTICO: Evita que la caché muestre valores viejos
      onConfigApplied?.(res.config);
      setFeedback(res.message);
      await onRefresh();
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(`Error: ${(err as Error).message}`);
    }
  };

  const handleSaveAdvancedParams = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setIsErrorFeedback(false);

    const execTf = riskForm.executionTimeframe || '5m';
    const confTf = riskForm.confirmationTimeframe || '1H';
    const rsiBuy = Number(riskForm.rsiBuyThreshold ?? riskForm.rsiShortMin ?? 30);
    const rsiSell = Number(riskForm.rsiSellThreshold ?? riskForm.rsiLongMax ?? 70);
    const minVolume = Number(riskForm.minVolumeUsdt ?? 50_000_000);
    const minEmaDist = Number(riskForm.minEmaDistancePercent ?? 0.5);

    if ((TIMEFRAME_MINUTES[confTf] || 60) < (TIMEFRAME_MINUTES[execTf] || 5)) {
      setIsErrorFeedback(true);
      setFeedback(
        `Error: El Timeframe de Confirmación (${confTf}) debe ser mayor o igual al Timeframe de Ejecución (${execTf}).`
      );
      return;
    }
    if (
      !Number.isFinite(rsiBuy) ||
      !Number.isFinite(rsiSell) ||
      rsiBuy < 1 ||
      rsiSell > 99 ||
      rsiBuy >= rsiSell
    ) {
      setIsErrorFeedback(true);
      setFeedback(
        'Error: El RSI para Compra (Sobreventa) debe ser menor que el RSI para Venta (Sobrecompra) y estar entre 1 y 99.'
      );
      return;
    }
    if (!Number.isFinite(minVolume) || minVolume < 0) {
      setIsErrorFeedback(true);
      setFeedback('Error: El Volumen Mínimo 24h (USDT) debe ser mayor o igual a 0.');
      return;
    }
    if (!Number.isFinite(minEmaDist) || minEmaDist < 0) {
      setIsErrorFeedback(true);
      setFeedback('Error: La Distancia Mínima EMA (%) debe ser mayor o igual a 0.');
      return;
    }

    setSavingAdvanced(true);
    try {
      const res = await botApi.updateConfig({
        executionTimeframe: execTf,
        confirmationTimeframe: confTf,
        rsiBuyThreshold: rsiBuy,
        rsiSellThreshold: rsiSell,
        rsiShortMin: rsiBuy,
        rsiLongMax: rsiSell,
        minVolumeUsdt: minVolume,
        minEmaDistancePercent: minEmaDist,
        strategySwitchMode: riskForm.strategySwitchMode || 'propose',
        selfAdaptationMode: riskForm.selfAdaptationMode || 'demo_only',
      });
      setRiskForm(res.config);
      onConfigApplied?.(res.config);
      setIsErrorFeedback(false);
      setFeedback('Parámetros avanzados de estrategia actualizados en Upstash Redis.');
      await onRefresh();
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(`Error: ${(err as Error).message}`);
    } finally {
      setSavingAdvanced(false);
    }
  };

  const persistWatchlistSelection = async (pairsToSave: string[]) => {
    setSavingWatchlist(true);
    try {
      const res = await botApi.saveWatchlist(pairsToSave);
      const saved = Array.isArray(res.instIds) && res.instIds.length > 0 ? res.instIds : res.watchlist;
      setSelectedPairs(saved);
      setFeedback(`Watchlist guardada en Upstash (${saved.length} pares activos).`);
      await onRefresh();
    } catch (err) {
      setFeedback(`Error guardando Watchlist: ${(err as Error).message}`);
    } finally {
      setSavingWatchlist(false);
    }
  };

  const togglePairInWatchlist = (instId: string) => {
    const exists = selectedPairs.includes(instId);
    const next = exists ? selectedPairs.filter((i) => i !== instId) : [...selectedPairs, instId];
    if (next.length === 0) {
      setFeedback('La Watchlist debe mantener al menos 1 par perpetuo activo.');
      return;
    }
    setSelectedPairs(next);
    if (watchlistDebounceRef.current) clearTimeout(watchlistDebounceRef.current);
    watchlistDebounceRef.current = setTimeout(() => {
      watchlistDebounceRef.current = null;
      void persistWatchlistSelection(next);
    }, 500);
  };

  const handleSaveWatchlist = async () => {
    if (watchlistDebounceRef.current) { clearTimeout(watchlistDebounceRef.current); watchlistDebounceRef.current = null; }
    if (selectedPairs.length === 0) { setFeedback('Selecciona al menos 1 par perpetuo antes de guardar.'); return; }
    setFeedback(null);
    await persistWatchlistSelection(selectedPairs);
  };

  const handleAnalyzeMarketProfile = async () => {
    setAnalyzingProfile(true);
    setFeedback(null);
    try {
      const targetPair = analysisPair || status.activeInstId || 'BTC-USDT-SWAP';
      const rec = await botApi.getRecommendedProfile(targetPair);
      setProfileSuggestion({
        recommendedProfile: rec.recommendedProfile,
        label: rec.label,
        instId: rec.instId,
        regime: rec.regime,
        regimeLabel: rec.regimeLabel,
        reason: rec.reason,
        metrics: rec.metrics,
      });
    } catch (err) {
      setFeedback(`Error analizando mercado: ${(err as Error).message}`);
    } finally {
      setAnalyzingProfile(false);
    }
  };

  const handleApplySuggestedProfile = async () => {
    if (!profileSuggestion || applyingSuggested) return;
    setApplyingSuggested(true);
    setFeedback(null);
    try {
      const res = await botApi.setRiskProfile(profileSuggestion.recommendedProfile);
      setRiskForm(res.config);
      onConfigApplied?.(res.config);
      setFeedback(res.message);
      await onRefresh();
    } catch (err) {
      setFeedback(`Error aplicando perfil sugerido: ${(err as Error).message}`);
    } finally {
      setApplyingSuggested(false);
    }
  };

  const [togglingAutoAdjust, setTogglingAutoAdjust] = useState(false);

  const handleToggleAutoAdjustRisk = async () => {
    if (togglingAutoAdjust) return;
    const nextVal = !Boolean(riskForm.autoAdjustRiskProfile);
    setTogglingAutoAdjust(true);
    setFeedback(null);
    setRiskForm((prev) => ({ ...prev, autoAdjustRiskProfile: nextVal }));
    try {
      const res = await botApi.updateConfig({ autoAdjustRiskProfile: nextVal });
      setRiskForm(res.config);
      onConfigApplied?.(res.config);
      setFeedback(
        nextVal
          ? '🤖 Modo Auto-Ajuste de Riesgo ACTIVADO: el bot evaluará el mercado en 4H automáticamente cada 24h o ante cambios bruscos.'
          : 'Modo Auto-Ajuste de Riesgo DESACTIVADO: puedes elegir el perfil manualmente.'
      );
      await onRefresh();
    } catch (err) {
      setRiskForm((prev) => ({ ...prev, autoAdjustRiskProfile: !nextVal }));
      setFeedback(`Error cambiando Modo Auto-Ajuste: ${(err as Error).message}`);
    } finally {
      setTogglingAutoAdjust(false);
    }
  };

  const currentTdMode: MarginMode = riskForm.tdMode === 'isolated' ? 'isolated' : 'cross';

  return (
    <div className="space-y-4 min-w-0">
      {feedback && (
        <div
          className={`rounded border px-4 py-2.5 text-xs font-mono ${
            isErrorFeedback || feedback.startsWith('Error')
              ? 'border-red-500/50 bg-red-950/30 text-red-300'
              : 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
          }`}
        >
          {feedback}
        </div>
      )}

      {/* Barra de Tabs */}
      <div className="flex items-center gap-1.5 p-1.5 bg-[#0B0F17] rounded-lg border border-slate-800 overflow-x-auto">
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-md text-xs font-semibold whitespace-nowrap transition-colors ${
                isActive ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* ================= TAB: OPERACIÓN ================= */}
      {activeTab === 'operacion' && (
        <div className="space-y-4">
          <Section title="Perfil de Riesgo" subtitle="Muy Conservador · Conservador · Normal · Arriesgado · Muy Arriesgado"
            icon={<ShieldAlert className="h-4 w-4 text-emerald-400" />} open={open.perfil} onToggle={() => toggle('perfil')}>
            <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-slate-100">
                    Modo Auto-Ajuste de Riesgo
                  </span>
                  <span className="px-2 py-0.5 text-[10px] font-mono rounded border border-slate-700 bg-[#111827] text-slate-300">
                    MTF: {config.executionTimeframe || '5m'} / {config.trendTimeframe || '4H'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400">
                  {riskForm.autoAdjustRiskProfile
                    ? 'ON: El bot analiza las últimas 50 velas de 4H (ADX + EMA50/200) y cambia el perfil automáticamente cada 24h o ante cambios bruscos.'
                    : 'OFF: Modo manual activo. Selecciona tú mismo uno de los 5 perfiles de riesgo.'}
                </p>
              </div>

              <button
                type="button"
                role="switch"
                aria-label="Modo Auto-Ajuste de Riesgo"
                aria-checked={Boolean(riskForm.autoAdjustRiskProfile)}
                disabled={togglingAutoAdjust}
                onClick={() => void handleToggleAutoAdjustRisk()}
                className="flex items-center gap-2.5 px-3 py-2 rounded border border-slate-700 bg-[#111827] hover:border-slate-600 disabled:opacity-50 transition-colors shrink-0 self-start sm:self-center"
              >
                <span className="text-xs font-mono font-semibold text-slate-200">
                  {riskForm.autoAdjustRiskProfile ? 'ON (Autónomo)' : 'OFF (Manual)'}
                </span>
                <span
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                    riskForm.autoAdjustRiskProfile ? 'bg-emerald-500' : 'bg-slate-600'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                      riskForm.autoAdjustRiskProfile ? 'translate-x-4' : 'translate-x-1'
                    }`}
                  />
                </span>
              </button>
            </div>

            <RiskProfileSelector
              config={config}
              onRefresh={onRefresh}
              onConfigApplied={onConfigApplied}
              onFeedback={(msg) => {
                setIsErrorFeedback(msg.startsWith('Error'));
                setFeedback(msg);
              }}
              disabled={Boolean(riskForm.autoAdjustRiskProfile)}
            />

            <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-4 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold text-slate-100 flex items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                    Recomendación Automática de Perfil
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Evalúa las últimas 100 velas de 15m (EMAs + RSI) y simula los 5 perfiles para sugerir el más adecuado.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Par para analizar perfil recomendado"
                    value={analysisPair}
                    onChange={(e) => setAnalysisPair(e.target.value)}
                    className="rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 text-xs font-mono text-slate-100"
                  >
                    {(selectedPairs.length > 0 ? selectedPairs : [status.activeInstId || 'BTC-USDT-SWAP']).map((pair) => (
                      <option key={pair} value={pair}>
                        {pair}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    disabled={analyzingProfile}
                    onClick={() => void handleAnalyzeMarketProfile()}
                    className="px-3.5 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-500 disabled:opacity-50 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <Sparkles className={`h-3.5 w-3.5 ${analyzingProfile ? 'animate-spin' : ''}`} />
                    {analyzingProfile ? 'Analizando mercado...' : 'Analizar mercado y sugerir perfil'}
                  </button>
                </div>
              </div>

              {profileSuggestion && (
                <div className="rounded-md border border-sky-500/40 bg-sky-950/20 p-3.5 space-y-2.5 text-xs">
                  <div className="text-sky-200 leading-relaxed font-medium">
                    💡 El bot sugiere usar el perfil{' '}
                    <span className="font-bold text-slate-100">{profileSuggestion.label}</span>{' '}
                    para <span className="font-mono font-bold text-slate-100">{profileSuggestion.instId}</span>{' '}
                    porque {profileSuggestion.reason}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-sky-500/20">
                    <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-slate-300 tabular-nums">
                      <span>Régimen: <strong className="text-sky-300">{profileSuggestion.regimeLabel}</strong></span>
                      <span>PF: <strong className="text-emerald-400">{profileSuggestion.metrics.profitFactor}</strong></span>
                      <span>Win Rate: <strong className="text-slate-100">{profileSuggestion.metrics.winRate}%</strong></span>
                      <span>DD Máx: <strong className="text-rose-400">-{profileSuggestion.metrics.maxDrawdown}%</strong></span>
                    </div>

                    <button
                      type="button"
                      disabled={applyingSuggested}
                      onClick={() => void handleApplySuggestedProfile()}
                      className="px-3 py-1.5 text-[11px] font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded transition-colors flex items-center gap-1 whitespace-nowrap"
                    >
                      <Check className="h-3.5 w-3.5" />
                      {applyingSuggested ? 'Aplicando...' : `Aplicar ${profileSuggestion.label}`}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </Section>

          <form onSubmit={handleSaveRiskLimits}>
            <Section title="Límites de Seguridad y Kill Switches" subtitle="Riesgo, SL/TP, pérdidas diarias y consecutivas"
              icon={<Sliders className="h-4 w-4 text-emerald-400" />} open={open.limites} onToggle={() => toggle('limites')}>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
                <div><label className="block text-slate-400 mb-1">Riesgo por Operación (%)</label>
                  <input type="number" step="0.1" value={riskForm.riskPercent} onChange={(e) => setRiskForm({ ...riskForm, riskPercent: Number(e.target.value) })} className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
                <div><label className="block text-slate-400 mb-1">Máx Posiciones Abiertas</label>
                  <input type="number" value={riskForm.maxTotalOpenPositions} onChange={(e) => setRiskForm({ ...riskForm, maxTotalOpenPositions: Number(e.target.value) })} className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
                <div><label className="block text-slate-400 mb-1">Stop-Loss (%)</label>
                  <input type="number" step="0.1" value={riskForm.stopLossPercent} onChange={(e) => setRiskForm({ ...riskForm, stopLossPercent: Number(e.target.value) })} className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
                <div><label className="block text-slate-400 mb-1">Take-Profit (%)</label>
                  <input type="number" step="0.1" value={riskForm.takeProfitPercent} onChange={(e) => setRiskForm({ ...riskForm, takeProfitPercent: Number(e.target.value) })} className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
                <div><label className="block text-slate-400 mb-1">Pérdida Diaria Máx DEMO (%)</label>
                  <input type="number" step="0.1" value={riskForm.maxDailyLossPercentDemo} onChange={(e) => setRiskForm({ ...riskForm, maxDailyLossPercentDemo: Number(e.target.value) })} className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
                <div><label className="block text-slate-400 mb-1">Pérdida Diaria Máx REAL (%)</label>
                  <input type="number" step="0.1" value={riskForm.maxDailyLossPercentLive} onChange={(e) => setRiskForm({ ...riskForm, maxDailyLossPercentLive: Number(e.target.value) })} className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
                <div><label className="block text-slate-400 mb-1">Máx Posiciones por Sector</label>
                  <input type="number" value={riskForm.maxOpenPositionsPerSector} onChange={(e) => setRiskForm({ ...riskForm, maxOpenPositionsPerSector: Number(e.target.value) })} className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
                <div><label className="block text-slate-400 mb-1">Pérdidas Consecutivas (Cooldown)</label>
                  <input type="number" value={riskForm.maxConsecutiveLosses} onChange={(e) => setRiskForm({ ...riskForm, maxConsecutiveLosses: Number(e.target.value) })} className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
              </div>
              <button type="submit" className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded transition-colors">Guardar Límites</button>
            </Section>
          </form>

          <form onSubmit={handleSaveAdvancedParams}>
            <Section
              title="Parámetros Avanzados de Estrategia"
              subtitle="Timeframes de ejecución/confirmación, umbrales RSI, volumen mínimo y distancia EMA"
              icon={<Sliders className="h-4 w-4 text-sky-400" />}
              open={open.avanzados}
              onToggle={() => toggle('avanzados')}
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
                <div>
                  <label className="block text-slate-400 mb-1">Timeframe de Ejecución</label>
                  <select
                    aria-label="Timeframe de Ejecución"
                    value={riskForm.executionTimeframe || '5m'}
                    onChange={(e) =>
                      setRiskForm({
                        ...riskForm,
                        executionTimeframe: e.target.value as StrategyConfig['executionTimeframe'],
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
                  >
                    <option value="1m">1m</option>
                    <option value="5m">5m</option>
                    <option value="15m">15m</option>
                    <option value="1H">1H</option>
                  </select>
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Timeframe de Confirmación</label>
                  <select
                    aria-label="Timeframe de Confirmación"
                    value={riskForm.confirmationTimeframe || '1H'}
                    onChange={(e) =>
                      setRiskForm({
                        ...riskForm,
                        confirmationTimeframe: e.target.value as StrategyConfig['confirmationTimeframe'],
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
                  >
                    <option value="15m">15m</option>
                    <option value="1H">1H</option>
                    <option value="4H">4H</option>
                  </select>
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">RSI para Compra (Sobreventa)</label>
                  <input
                    type="number"
                    min={1}
                    max={98}
                    step="1"
                    value={riskForm.rsiBuyThreshold ?? riskForm.rsiShortMin ?? 30}
                    onChange={(e) =>
                      setRiskForm({ ...riskForm, rsiBuyThreshold: Number(e.target.value) })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">RSI para Venta (Sobrecompra)</label>
                  <input
                    type="number"
                    min={2}
                    max={99}
                    step="1"
                    value={riskForm.rsiSellThreshold ?? riskForm.rsiLongMax ?? 70}
                    onChange={(e) =>
                      setRiskForm({ ...riskForm, rsiSellThreshold: Number(e.target.value) })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Volumen Mínimo 24h (USDT)</label>
                  <input
                    type="number"
                    min={0}
                    step="1000000"
                    value={riskForm.minVolumeUsdt ?? 50000000}
                    onChange={(e) =>
                      setRiskForm({ ...riskForm, minVolumeUsdt: Number(e.target.value) })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Distancia Mínima EMA (%)</label>
                  <input
                    type="number"
                    min={0}
                    step="0.1"
                    value={riskForm.minEmaDistancePercent ?? 0.5}
                    onChange={(e) =>
                      setRiskForm({ ...riskForm, minEmaDistancePercent: Number(e.target.value) })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Cambio de Estrategia por Régimen</label>
                  <select
                    aria-label="Cambio de Estrategia por Régimen"
                    value={riskForm.strategySwitchMode || 'propose'}
                    onChange={(e) =>
                      setRiskForm({
                        ...riskForm,
                        strategySwitchMode: e.target.value as StrategyConfig['strategySwitchMode'],
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
                  >
                    <option value="propose">Solo proponer (requiere aprobación)</option>
                    <option value="auto">Automático (sin posiciones abiertas)</option>
                    <option value="off">Desactivado (estrategia fija)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Auto-Adaptación Estadística</label>
                  <select
                    aria-label="Auto-Adaptación Estadística"
                    value={riskForm.selfAdaptationMode || 'demo_only'}
                    onChange={(e) =>
                      setRiskForm({
                        ...riskForm,
                        selfAdaptationMode: e.target.value as StrategyConfig['selfAdaptationMode'],
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
                  >
                    <option value="demo_only">Activa solo en DEMO (recomendado)</option>
                    <option value="off">Desactivada (solo propuestas manuales)</option>
                    <option value="demo_and_live">Activa en DEMO y REAL</option>
                  </select>
                </div>
              </div>

              {riskForm.selfAdaptationMode === 'demo_and_live' && (
                <div className="rounded border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200">
                  En DEMO y REAL, el bot ajustará estrategia, pausará pares/combos con ≥10 trades perdedores y aplicará Walk-Forward semanal acotado (con reversión automática) también en dinero real.
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <p className="text-[11px] text-slate-400">
                  Al cambiar los timeframes se invalida la caché de velas para descargar la nueva serie inmediatamente.
                </p>
                <button
                  type="submit"
                  disabled={savingAdvanced}
                  className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded transition-colors"
                >
                  {savingAdvanced ? 'Guardando...' : 'Guardar Parámetros Avanzados'}
                </button>
              </div>
            </Section>
          </form>

          <Section title="Entorno de Ejecución OKX" subtitle="DEMO / REAL · Modo Autónomo"
            icon={<Globe className="h-4 w-4 text-emerald-400" />} open={open.entorno} onToggle={() => toggle('entorno')}>
            <div className="flex flex-wrap items-center gap-2.5">
              <button type="button" role="switch" aria-checked={riskForm.autonomousMode !== false}
                onClick={async () => {
                  const nextVal = !(riskForm.autonomousMode !== false);
                  const nextConfig = { ...riskForm, autonomousMode: nextVal, requireManualResumeAfterCooldown: !nextVal };
                  setRiskForm(nextConfig);
                  const res = await botApi.updateConfig({ autonomousMode: nextVal, requireManualResumeAfterCooldown: !nextVal });
                  setRiskForm(res.config);
                  onConfigApplied?.(res.config);
                  setFeedback(nextVal ? 'Modo Autónomo (Auto-Resume) ACTIVADO.' : res.message);
                  await onRefresh();
                }}
                className="flex items-center gap-2.5 px-3.5 py-2 rounded border border-slate-700 bg-[#0B0F17] text-xs font-medium text-slate-100 hover:border-slate-600 transition-colors">
                <span>Modo Autónomo (Auto-Resume)</span>
                <span className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${riskForm.autonomousMode !== false ? 'bg-emerald-500' : 'bg-slate-600'}`}>
                  <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${riskForm.autonomousMode !== false ? 'translate-x-4' : 'translate-x-1'}`} />
                </span>
              </button>
              <button type="button" onClick={async () => { if (status.mode !== 'demo') { const res = await botApi.switchMode('demo'); setFeedback(res.message); await onRefresh(); } }}
                className={`px-4 py-2 text-xs font-bold rounded transition-colors ${status.mode === 'demo' ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}>[ DEMO ]</button>
              <button type="button" onClick={() => { if (status.mode !== 'live') onRequestLiveSwitch(); }}
                className={`px-4 py-2 text-xs font-bold rounded transition-colors ${status.mode === 'live' ? 'bg-red-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}>[ REAL ]</button>
            </div>
            <div className="rounded border border-amber-500/40 bg-amber-950/30 px-4 py-3 text-xs text-amber-200 font-medium">
              ⚠️ En cuenta REAL el modo autónomo opera con tu dinero sin pedir permiso. Asegúrate de haber probado en Demo.
            </div>
          </Section>

          <Section title="Watchlist Multi-Par" subtitle={`${selectedPairs.length} activos evaluados en cada tick`}
            icon={<Globe className="h-4 w-4 text-emerald-400" />} open={open.watchlist} onToggle={() => toggle('watchlist')}>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs font-mono">
              {AVAILABLE_PAIRS.map((item) => {
                const active = selectedPairs.includes(item.instId);
                return (
                  <button key={item.instId} type="button" onClick={() => togglePairInWatchlist(item.instId)}
                    className={`p-2.5 rounded border text-left transition-colors flex items-center justify-between ${active ? 'border-emerald-500/60 bg-emerald-950/20 text-slate-100' : 'border-slate-800 bg-[#0B0F17] text-slate-400 hover:border-slate-700'}`}>
                    <span className="truncate">{item.instId.replace('-USDT-SWAP', '')}</span>
                    <span className="text-[11px] text-slate-400">{item.sector}</span>
                  </button>
                );
              })}
            </div>
            <button type="button" disabled={savingWatchlist} onClick={handleSaveWatchlist}
              className="w-full py-2 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-semibold text-white transition-colors">
              {savingWatchlist ? 'Guardando...' : 'Guardar Watchlist'}</button>
          </Section>
        </div>
      )}

      {/* ================= TAB: CUENTAS ================= */}
      {activeTab === 'cuentas' && (
        <div className="space-y-4">
          <Section title="Estado de Conexiones" subtitle="OKX Demo · OKX Real · Telegram"
            icon={<Activity className="h-4 w-4 text-emerald-400" />} open={open.conexiones} onToggle={() => toggle('conexiones')}>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs font-mono">
              <div className={`p-3 rounded border ${credStatus?.demoConfigured ? 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300' : 'border-rose-500/40 bg-rose-950/20 text-rose-300'}`}>
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-sans mb-0.5">OKX Demo</div>
                <div className="font-sans font-semibold">{credStatus?.demoConfigured ? '✅ Conectado' : '❌ Sin credenciales'}</div>
                {credStatus?.demoConfigured && <div className="mt-1 text-[11px] text-slate-400 truncate">{credStatus.demoMaskedKey}</div>}
              </div>
              <div className={`p-3 rounded border ${credStatus?.liveConfigured ? 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300' : 'border-slate-700 bg-slate-900/40 text-slate-300'}`}>
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-sans mb-0.5">OKX Real</div>
                <div className="font-sans font-semibold">{credStatus?.liveConfigured ? '✅ Conectado' : '⚪ No configurada'}</div>
                {credStatus?.liveConfigured && <div className="mt-1 text-[11px] text-slate-400 truncate">{credStatus.liveMaskedKey}</div>}
              </div>
              <div className={`p-3 rounded border ${credStatus?.telegramConfigured || status.telegramConfigured ? 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300' : 'border-rose-500/40 bg-rose-950/20 text-rose-300'}`}>
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-sans mb-0.5">Telegram</div>
                <div className="font-sans font-semibold">{credStatus?.telegramConfigured || status.telegramConfigured ? '✅ Conectado' : '❌ Sin credenciales'}</div>
                {(credStatus?.telegramConfigured || status.telegramConfigured) && <div className="mt-1 text-[11px] text-slate-400 truncate">{credStatus?.telegramMaskedToken}</div>}
              </div>
            </div>
          </Section>

          <form onSubmit={handleSaveCredentials}>
            <Section title="Credenciales API de OKX" subtitle="AES-256-GCM · cifrado en servidor"
              icon={<KeyRound className="h-4 w-4 text-emerald-400" />} open={open.credenciales} onToggle={() => toggle('credenciales')}>
              <div className="flex items-center gap-1 p-1 bg-[#0B0F17] rounded border border-slate-800 text-xs w-fit">
                <button type="button" onClick={() => setCredMode('demo')} className={`px-2.5 py-1 rounded font-mono ${credMode === 'demo' ? 'bg-slate-800 text-emerald-400' : 'text-slate-400'}`}>DEMO</button>
                <button type="button" onClick={() => setCredMode('live')} className={`px-2.5 py-1 rounded font-mono ${credMode === 'live' ? 'bg-slate-800 text-red-400' : 'text-slate-400'}`}>REAL</button>
              </div>
              <div className="space-y-3 text-xs">
                <div><label className="block text-slate-300 mb-1">OKX API Key ({credMode.toUpperCase()})</label>
                  <input type="password" required value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="Introduce tu OKX API Key" className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
                <div><label className="block text-slate-300 mb-1">OKX Secret Key ({credMode.toUpperCase()})</label>
                  <input type="password" required value={secretKey} onChange={(e) => setSecretKey(e.target.value)} placeholder="Introduce tu OKX Secret Key" className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
                <div><label className="block text-slate-300 mb-1">OKX Passphrase ({credMode.toUpperCase()})</label>
                  <input type="password" required value={passphrase} onChange={(e) => setPassphrase(e.target.value)} placeholder="Introduce tu OKX Passphrase" className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100" /></div>
              </div>
              <button type="submit" className="w-full py-2 px-4 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition-colors">Guardar Credenciales ({credMode.toUpperCase()})</button>
            </Section>
          </form>

          <Section title="Estado de la Cuenta OKX" subtitle="acctLv · posMode · tdMode"
            icon={<ShieldAlert className="h-4 w-4 text-amber-400" />} open={open.cuenta} onToggle={() => toggle('cuenta')}>
            <button type="button" disabled={checkingAccount} onClick={handleRefreshAccountConfig}
              className="px-3.5 py-2 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded transition-colors flex items-center gap-1.5">
              <RefreshCw className={`h-3.5 w-3.5 text-emerald-400 ${checkingAccount ? 'animate-spin' : ''}`} />
              {checkingAccount ? 'Consultando...' : 'Actualizar Estado OKX'}</button>
            {acctConfig?.isSimpleMode && (
              <div className="rounded-lg border-2 border-red-500 bg-red-950/50 p-4 flex items-start gap-3">
                <AlertTriangle className="h-5 w-5 text-red-400 shrink-0 mt-0.5" />
                <div className="text-xs text-red-200 space-y-1">
                  <div className="text-sm font-bold text-red-300">⚠️ Cuenta en modo "Simple" (Error 51010)</div>
                  <p>Cámbiala en OKX a <strong>Single-currency margin</strong> o <strong>Portfolio margin</strong> para operar futuros.</p>
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs font-mono">
              <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]"><div className="text-slate-400 font-sans">Modo Cuenta</div><div className="mt-1 font-semibold text-emerald-400">{acctConfig?.acctLvLabel || 'Sin verificar'}</div></div>
              <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]"><div className="text-slate-400 font-sans">Modo Posición</div><div className="mt-1 font-semibold text-slate-100">{acctConfig?.posModeLabel || 'Desconocido'}</div></div>
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={async () => { setRiskForm({ ...riskForm, tdMode: 'cross' }); const res = await botApi.updateConfig({ tdMode: 'cross' }); setFeedback(res.message); await onRefresh(); }}
                className={`flex-1 py-1.5 px-2.5 rounded border text-center font-semibold transition-colors ${currentTdMode === 'cross' ? 'border-emerald-500 bg-emerald-950/30 text-emerald-300' : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'}`}>Cross</button>
              <button type="button" onClick={async () => { setRiskForm({ ...riskForm, tdMode: 'isolated' }); const res = await botApi.updateConfig({ tdMode: 'isolated' }); setFeedback(res.message); await onRefresh(); }}
                className={`flex-1 py-1.5 px-2.5 rounded border text-center font-semibold transition-colors ${currentTdMode === 'isolated' ? 'border-emerald-500 bg-emerald-950/30 text-emerald-300' : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'}`}>Isolated</button>
            </div>
          </Section>
        </div>
      )}

      {/* ================= TAB: ALERTAS ================= */}
      {activeTab === 'notificaciones' && (
        <Section title="Notificaciones a Telegram" subtitle="Cifrado AES-256-GCM · selector granular de eventos"
          icon={<Bell className="h-4 w-4 text-emerald-400" />} open={open.notificaciones} onToggle={() => toggle('notificaciones')}>
          <NotificationsPage />
        </Section>
      )}

      {/* ================= TAB: SISTEMA ================= */}
      {activeTab === 'sistema' && (
        <div className="space-y-4">
          <Section title="Apariencia" subtitle="Tema Oscuro / Claro"
            icon={isLightTheme ? <Sun className="h-4 w-4 text-amber-400" /> : <Moon className="h-4 w-4 text-emerald-400" />} open={open.tema} onToggle={() => toggle('tema')}>
            <div className="flex items-center justify-between">
              <div className="text-xs text-slate-400">Alterna el tema de alto contraste (guardado en <code className="font-mono">localStorage</code>).</div>
              <button type="button" role="switch" aria-checked={isLightTheme} onClick={() => setIsLightTheme((p) => !p)}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${isLightTheme ? 'bg-emerald-600' : 'bg-slate-700'}`}>
                <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ${isLightTheme ? 'translate-x-5' : 'translate-x-0'}`} />
              </button>
            </div>
          </Section>

          <Section title="Cuota Upstash Redis" subtitle="Bóveda AES-256-GCM · liberar espacio"
            icon={<Activity className="h-4 w-4 text-amber-400" />} open={open.cuota} onToggle={() => toggle('cuota')}>
            {credStatus?.upstashQuotaExceeded && (
              <div className="rounded border border-amber-500/50 bg-amber-950/30 p-3 text-xs text-amber-200 space-y-1">
                <div className="font-semibold text-amber-300">⚡ Cuota agotada — Bóveda Serverless activa</div>
                <p className="text-[11px]">Tus credenciales están protegidas por la Bóveda Cifrada y no se borrarán al recargar.</p>
              </div>
            )}
            <button type="button" disabled={purgingUpstash} onClick={handlePurgeUpstashCache}
              className="px-3 py-1.5 text-xs font-semibold text-amber-200 bg-amber-950/40 hover:bg-amber-900/50 border border-amber-500/40 rounded transition-colors">
              {purgingUpstash ? 'Liberando...' : '🧹 Liberar Espacio (Borrar Logs/Caché)'}</button>
          </Section>

          {healthInfo && (
            <Section title="Diagnóstico de Salud" subtitle={`${healthInfo.status} · Uptime ${healthInfo.uptimeSeconds}s`}
              icon={<Activity className="h-4 w-4 text-emerald-400" />} open={open.salud} onToggle={() => toggle('salud')}>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs font-mono tabular-nums">
                <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]"><div className="text-slate-400 font-sans">Upstash Redis</div><div className="mt-1 text-slate-100">{healthInfo.upstash.connected ? 'CONECTADO' : 'ERROR'} · {healthInfo.upstash.latencyMs}ms</div></div>
                <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]"><div className="text-slate-400 font-sans">OKX WebSocket</div><div className="mt-1 text-slate-100">{healthInfo.okxWebSocket.connected ? 'ACTIVO' : 'CAÍDO'}</div></div>
                <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]"><div className="text-slate-400 font-sans">Memoria Node.js</div><div className="mt-1 text-slate-100">{healthInfo.memoryMb.rss} / {healthInfo.memoryMb.heapUsed} MB</div></div>
              </div>
            </Section>
          )}
        </div>
      )}
    </div>
  );
};
import React, { useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  Play,
  Pause,
  Square,
  RotateCcw,
  RefreshCw,
  Send,
  XCircle,
} from 'lucide-react';
import { FullBotSnapshot, MarginMode, StrategyConfig } from '../types/index';
import { botApi } from '../api/client';
import { RiskProfileSelector } from '../components/RiskProfileSelector';

interface Props {
  snapshot: FullBotSnapshot;
  onRefresh: () => Promise<void>;
  onConfigApplied?: (config: StrategyConfig) => void;
  onOpenPanicModal: () => void;
}

export const DashboardPage: React.FC<Props> = ({
  snapshot,
  onRefresh,
  onConfigApplied,
  onOpenPanicModal,
}) => {
  const { status, balance, openPositions, config } = snapshot;
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [isErrorMsg, setIsErrorMsg] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [selectedPair, setSelectedPair] = useState(status.activeInstId || 'BTC-USDT-SWAP');

  const currentTdMode: MarginMode = config.tdMode === 'isolated' ? 'isolated' : 'cross';
  const okxAcct = status.okxAccountConfig;

  const runAction = async (fn: () => Promise<{ message: string }>) => {
    setBusy(true);
    setActionMsg(null);
    setIsErrorMsg(false);
    try {
      const res = await fn();
      setActionMsg(res.message);
      setIsErrorMsg(false);
      await onRefresh();
    } catch (err) {
      setActionMsg((err as Error).message);
      setIsErrorMsg(true);
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  const handleSyncPositions = async () => {
    setSyncing(true);
    setActionMsg(null);
    setIsErrorMsg(false);
    try {
      const res = await botApi.syncPositions();
      setActionMsg(res.message);
      setIsErrorMsg(!res.ok);
      await onRefresh();
    } catch (err) {
      setActionMsg((err as Error).message);
      setIsErrorMsg(true);
      await onRefresh();
    } finally {
      setSyncing(false);
    }
  };

  const handleChangeTdMode = async (nextTdMode: MarginMode) => {
    if (nextTdMode === currentTdMode) return;
    await runAction(async () => {
      const res = await botApi.updateConfig({
        tdMode: nextTdMode,
      });
      onConfigApplied?.(res.config);
      return res;
    });
  };

  return (
    <div className="space-y-5 min-w-0">
      {/* Alerta Roja de Modo de Cuenta OKX "Simple" (GET /api/v5/account/config) */}
      {okxAcct?.isSimpleMode && (
        <div className="rounded-lg border-2 border-red-500 bg-red-950/50 p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-red-400 shrink-0 mt-0.5" />
            <div>
              <div className="text-sm font-bold text-red-300">
                ALERTA CRÍTICA: TU CUENTA DE OKX ESTÁ EN MODO &ldquo;SIMPLE&rdquo; (acctLv = 1)
              </div>
              <p className="mt-1 text-xs text-red-200 leading-relaxed">
                OKX no permite abrir posiciones de futuros perpetuos (SWAP) en modo Simple (Error 51010).
                Entra en tu cuenta de OKX (Configuración del modo de cuenta) y cámbiala a{' '}
                <strong>&ldquo;Margen de una sola moneda&rdquo; (Single-currency margin)</strong> o{' '}
                <strong>&ldquo;Margen de cartera&rdquo; (Portfolio margin)</strong> para operar futuros.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={syncing}
            onClick={handleSyncPositions}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-500 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            Verificar Cuenta OKX
          </button>
        </div>
      )}

      {/* Kill Switch / Cooldown Alert Banner */}
      {status.state === 'KILLED' && (
        <div className="rounded-lg border border-red-500/50 bg-red-950/30 p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div>
            <div className="text-sm font-semibold text-red-300">
              PARADA DE EMERGENCIA ACTIVA (ESTADO: KILLED)
            </div>
            <p className="mt-1 text-xs text-red-200">
              {status.killReason ||
                'Kill switch activado por condición de riesgo. Requiere reactivación manual explícita.'}
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => runAction(() => botApi.resetKill())}
            className="px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-500 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            RESET KILL
          </button>
        </div>
      )}

      {status.cooldownUntil && status.cooldownUntil > Date.now() && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/20 p-4 flex items-center justify-between gap-4">
          <div className="text-xs text-amber-200">
            <strong>COOLDOWN POR PÉRDIDAS CONSECUTIVAS ACTIVO:</strong> El bot está en PAUSED hasta{' '}
            <span className="font-mono">{new Date(status.cooldownUntil).toLocaleTimeString()}</span>.
          </div>
        </div>
      )}

      {/* 1. Estado del Bot, Botones de Control (Start/Stop/Pánico) y Acceso Rápido de Perfil de Riesgo */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-xs text-slate-400">
              Estrategia Activa:{' '}
              <span className="text-slate-200 font-mono">{config.activeStrategyId.toUpperCase()}</span>
              {' · '}Régimen:{' '}
              <span className="text-emerald-400 font-mono">{status.activeRegime}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-lg font-bold text-slate-100">
                Estado del Bot:{' '}
                <span
                  className={
                    status.state === 'RUNNING'
                      ? 'text-emerald-400'
                      : status.state === 'PAUSED'
                      ? 'text-amber-400'
                      : status.state === 'KILLED'
                      ? 'text-red-400'
                      : 'text-slate-400'
                  }
                >
                  {status.state}
                </span>
              </span>
              <span className="text-slate-600">·</span>
              <span className="text-xs text-slate-400 font-mono tabular-nums">
                WS OKX: {status.wsConnected ? 'CONECTADO' : `DESCONECTADO (${status.wsDisconnectedSeconds}s)`}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy || status.state === 'RUNNING' || status.state === 'KILLED'}
              onClick={() => runAction(() => botApi.startBot())}
              className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5" />
              START
            </button>

            <button
              type="button"
              disabled={busy || status.state !== 'RUNNING'}
              onClick={() => runAction(() => botApi.pauseBot())}
              className="px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Pause className="h-3.5 w-3.5" />
              PAUSE
            </button>

            <button
              type="button"
              disabled={busy || status.state === 'STOPPED' || status.state === 'KILLED'}
              onClick={() => runAction(() => botApi.stopBot())}
              className="px-4 py-2 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Square className="h-3.5 w-3.5" />
              STOP
            </button>

            {status.state === 'KILLED' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => runAction(() => botApi.resetKill())}
                className="px-4 py-2 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                RESET KILL
              </button>
            )}

            <button
              type="button"
              onClick={onOpenPanicModal}
              className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-500 rounded border border-red-400/40 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <AlertOctagon className="h-4 w-4" />
              PÁNICO (CERRAR TODO)
            </button>
          </div>
        </div>

        {/* Estado de la Cuenta OKX (GET /api/v5/account/config) */}
        <div className="pt-3 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="text-slate-400">
              Cuenta OKX:{' '}
              <span
                className={
                  okxAcct?.isSimpleMode
                    ? 'text-red-400 font-bold'
                    : okxAcct?.connected
                    ? 'text-emerald-400'
                    : 'text-amber-400'
                }
              >
                {okxAcct?.acctLvLabel || 'Verificando...'}
              </span>
            </span>
            <span className="text-slate-400">
              Modo Posición:{' '}
              <span className="text-slate-200">{okxAcct?.posModeLabel || 'Desconocido'}</span>
            </span>
            <span className="text-slate-400">
              Margen (tdMode):{' '}
              <span className="text-emerald-400 uppercase">{currentTdMode}</span>
            </span>
          </div>
          <div className="text-slate-400">
            Riesgo: <span className="text-slate-200">{config.riskPercent}%</span> · Max Pos:{' '}
            <span className="text-slate-200">{config.maxTotalOpenPositions}</span> · SL:{' '}
            <span className="text-rose-400">{config.stopLossPercent}%</span> · TP:{' '}
            <span className="text-emerald-400">{config.takeProfitPercent}%</span>
          </div>
        </div>

        {/* Quick Risk Profile Selector on Dashboard */}
        <div className="pt-3 border-t border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <RiskProfileSelector
            config={config}
            onRefresh={onRefresh}
            onConfigApplied={onConfigApplied}
            onFeedback={(msg) => {
              setIsErrorMsg(msg.startsWith('Error'));
              setActionMsg(msg);
            }}
            compact
            disabled={Boolean(config.autoAdjustRiskProfile)}
          />
        </div>

        {actionMsg && (
          <div
            className={`p-3 rounded border text-xs font-mono ${
              isErrorMsg
                ? 'border-red-500/60 bg-red-950/40 text-red-200'
                : 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
            }`}
          >
            {actionMsg}
          </div>
        )}
      </div>

      {/* 2. KPI Cards Minimalistas: Saldo Total, P&L del Día, P&L Histórico Acumulado y Posiciones Abiertas */}
      <div
        className={`grid grid-cols-1 sm:grid-cols-2 ${
          snapshot.cumulativeStats ? 'xl:grid-cols-4' : 'lg:grid-cols-3'
        } gap-4`}
      >
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5">
          <div className="text-xs text-slate-400">Saldo Total ({status.mode.toUpperCase()})</div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-100">
            {balance.totalEqUsdt.toLocaleString('en-US', { minimumFractionDigits: 2 })} USDT
          </div>
          <div className="mt-1 text-xs text-slate-400 font-mono tabular-nums">
            Disponible: {balance.availEqUsdt.toLocaleString('en-US', { minimumFractionDigits: 2 })} USDT
          </div>
          {balance.frozenUsdt > 0.01 && (
            <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
              En margen/órdenes: {balance.frozenUsdt.toLocaleString('en-US', { minimumFractionDigits: 2 })} USDT
            </div>
          )}
          {balance.usdtEqUsdt !== undefined && balance.totalEqUsdt - balance.usdtEqUsdt > 1 && (
            <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
              Otros activos (no USDT):{' '}
              {(balance.totalEqUsdt - balance.usdtEqUsdt).toLocaleString('en-US', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}{' '}
              USDT
            </div>
          )}
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5">
          <div className="text-xs text-slate-400">P&amp;L del Día</div>
          <div
            className={`mt-1.5 text-2xl font-bold font-mono tabular-nums ${
              balance.dailyRealizedPnlUsdt >= 0 ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {balance.dailyRealizedPnlUsdt >= 0 ? '+' : ''}
            {balance.dailyRealizedPnlUsdt.toFixed(2)} USDT ({balance.dailyRealizedPnlPercent.toFixed(2)}%)
          </div>
          <div className="mt-1 text-xs text-slate-400 font-mono tabular-nums">
            Flotante (UPL):{' '}
            <span className={balance.unrealizedPnlUsdt >= 0 ? 'text-emerald-400' : 'text-red-400'}>
              {balance.unrealizedPnlUsdt >= 0 ? '+' : ''}
              {balance.unrealizedPnlUsdt.toFixed(2)} USDT
            </span>
          </div>
        </div>

        {snapshot.cumulativeStats && (
          <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5">
            <div className="text-xs text-slate-400">P&amp;L Histórico Acumulado</div>
            <div
              className={`mt-1.5 text-2xl font-bold font-mono tabular-nums ${
                snapshot.cumulativeStats.pnlUsdt >= 0 ? 'text-emerald-400' : 'text-red-400'
              }`}
            >
              {snapshot.cumulativeStats.pnlUsdt >= 0 ? '+' : ''}
              {snapshot.cumulativeStats.pnlUsdt.toFixed(2)} USDT
            </div>
            <div className="mt-1 text-xs text-slate-400 font-mono tabular-nums">
              {snapshot.cumulativeStats.tradesCount} operaciones · {snapshot.cumulativeStats.winsCount} ganadas ·{' '}
              {snapshot.cumulativeStats.lossesCount} perdidas
            </div>
            <div className="mt-0.5 text-xs text-slate-400 font-mono tabular-nums">
              {snapshot.cumulativeStats.tradesCount > 0
                ? ((snapshot.cumulativeStats.winsCount / snapshot.cumulativeStats.tradesCount) * 100).toFixed(1)
                : '0.0'}
              % de efectividad
            </div>
          </div>
        )}

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5">
          <div className="text-xs text-slate-400">Posiciones Abiertas en OKX</div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-100">
            {openPositions.length} / {config.maxTotalOpenPositions}
          </div>
          <div className="mt-1 text-xs text-slate-400 font-mono tabular-nums">
            SL: -{config.stopLossPercent}% · TP: +{config.takeProfitPercent}%
          </div>
        </div>
      </div>

      {/* 3. Posiciones Abiertas (Con Reconciliación Real GET /api/v5/account/positions y Órdenes Market Confirmadas) */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-4 border-b border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Posiciones Abiertas ({openPositions.length})
            </h2>
            <p className="text-xs text-slate-400">
              Solo se muestran posiciones confirmadas con estado <code className="font-mono">filled</code> en OKX.
              Si OKX no tiene la posición, desaparece al sincronizar.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Botón Sincronizar con GET /api/v5/account/positions */}
            <button
              type="button"
              disabled={syncing || busy}
              onClick={handleSyncPositions}
              className="px-3 py-1.5 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
              title="Consulta GET /api/v5/account/positions en OKX y reconcilia las posiciones abiertas"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-emerald-400 ${syncing ? 'animate-spin' : ''}`} />
              {syncing ? 'Sincronizando...' : 'Sincronizar'}
            </button>

            {/* Selector de modo de margen tdMode (cross | isolated) */}
            <div className="flex items-center rounded border border-slate-700 bg-[#0B0F17] p-0.5 text-xs font-mono">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleChangeTdMode('cross')}
                className={`px-2 py-1 rounded transition-colors ${
                  currentTdMode === 'cross'
                    ? 'bg-slate-800 text-emerald-400 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title="Margen Cruzado (tdMode: cross)"
              >
                Cross
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleChangeTdMode('isolated')}
                className={`px-2 py-1 rounded transition-colors ${
                  currentTdMode === 'isolated'
                    ? 'bg-slate-800 text-emerald-400 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title="Margen Aislado (tdMode: isolated)"
              >
                Isolated
              </button>
            </div>

            <select
              value={selectedPair}
              onChange={(e) => setSelectedPair(e.target.value)}
              className="rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs font-mono text-slate-200"
            >
              {status.watchlist.map((inst) => (
                <option key={inst} value={inst}>
                  {inst}
                </option>
              ))}
            </select>

            <button
              type="button"
              disabled={busy || syncing}
              onClick={() => runAction(() => botApi.sendDemoOrder(selectedPair, 'long'))}
              className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 rounded transition-colors flex items-center gap-1 whitespace-nowrap shrink-0"
              title="Enviar orden Market LONG a OKX (requiere confirmación filled)"
            >
              <Send className="h-3 w-3" />
              LONG (Market)
            </button>

            <button
              type="button"
              disabled={busy || syncing}
              onClick={() => runAction(() => botApi.sendDemoOrder(selectedPair, 'short'))}
              className="px-3 py-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-500 disabled:opacity-40 rounded transition-colors flex items-center gap-1 whitespace-nowrap shrink-0"
              title="Enviar orden Market SHORT a OKX (requiere confirmación filled)"
            >
              <Send className="h-3 w-3" />
              SHORT (Market)
            </button>
          </div>
        </div>

        {openPositions.length === 0 ? (
          <div className="py-10 text-center">
            <p className="text-sm text-slate-400">
              No hay posiciones abiertas actualmente en OKX ({status.mode.toUpperCase()}).
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Usa el botón &ldquo;Sincronizar&rdquo; para consultar OKX en tiempo real o abre una orden a mercado con LONG / SHORT.
            </p>
          </div>
        ) : (
          <div className="mt-4 overflow-x-auto w-full">
            <table className="w-full min-w-[600px] text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-xs text-slate-400">
                  <th className="py-2.5 pr-3 font-medium">Instrumento</th>
                  <th className="py-2.5 px-3 font-medium">Lado</th>
                  <th className="py-2.5 px-3 font-medium text-right">Tamaño (lotSz)</th>
                  <th className="py-2.5 px-3 font-medium text-right">Entrada / Marca</th>
                  <th className="py-2.5 px-3 font-medium text-right">SL / TP</th>
                  <th className="py-2.5 px-3 font-medium text-right">P&amp;L Flotante</th>
                  <th className="py-2.5 pl-3 font-medium text-right">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-xs font-mono tabular-nums">
                {openPositions.map((pos) => (
                  <tr key={pos.posId} className="hover:bg-slate-800/30">
                    <td className="py-3 pr-3 font-semibold text-slate-100">{pos.instId}</td>
                    <td className="py-3 px-3">
                      <span
                        className={
                          pos.side === 'long'
                            ? 'text-emerald-400 font-semibold'
                            : 'text-rose-400 font-semibold'
                        }
                      >
                        {pos.side.toUpperCase()}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right text-slate-200">{pos.sz}</td>
                    <td className="py-3 px-3 text-right text-slate-300">
                      {pos.avgPx} / <span className="text-slate-100">{pos.markPx}</span>
                    </td>
                    <td className="py-3 px-3 text-right">
                      <span className="text-rose-400">{pos.stopLossPx}</span> /{' '}
                      <span className="text-emerald-400">{pos.takeProfitPx}</span>
                    </td>
                    <td
                      className={`py-3 px-3 text-right font-semibold ${
                        pos.upl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {pos.upl >= 0 ? '+' : ''}
                      {pos.upl.toFixed(2)} USDT ({pos.uplRatio >= 0 ? '+' : ''}
                      {pos.uplRatio.toFixed(2)}%)
                    </td>
                    <td className="py-3 pl-3 text-right">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => runAction(() => botApi.closePosition(pos.posId))}
                        className="px-2.5 py-1 text-xs font-sans font-medium text-rose-300 bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/30 rounded transition-colors inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        Cerrar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

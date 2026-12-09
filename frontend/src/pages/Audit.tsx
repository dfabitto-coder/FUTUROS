import React, { useEffect, useState, useCallback } from 'react';
import { ClipboardList, RefreshCw } from 'lucide-react';
import { AuditEntry } from '../types/index';
import { botApi } from '../api/client';

const AUDIT_ACTIONS = [
  'ALL',
  'AUTONOMOUS_STRATEGY_SWITCH',
  'STRATEGY_SWITCH_PROPOSED',
  'WEEKLY_WALK_FORWARD',
  'AUTO_CALIBRATION_APPLIED',
  'AUTO_CALIBRATION_ROLLBACK',
  'ADAPTIVE_BLOCK_TRIGGERED',
  'LOGIN',
  'LOGOUT',
  'BOT_START',
  'BOT_PAUSE',
  'BOT_STOP',
  'BOT_RESET_KILL',
  'PANIC_BUTTON',
  'MODE_SWITCH',
  'CREDENTIALS_UPDATE',
  'PROPOSAL_APPROVE',
  'PROPOSAL_REJECT',
  'WATCHLIST_UPDATE',
  'STRATEGY_CONFIG_UPDATE',
  'TELEGRAM_CONFIG_UPDATE',
  'MANUAL_POSITION_CLOSE',
  'SHUTDOWN',
];

export const AuditPage: React.FC = () => {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [actionFilter, setActionFilter] = useState('ALL');
  const [dateFilter, setDateFilter] = useState('');
  const [loading, setLoading] = useState(false);

  const loadAudit = useCallback(async () => {
    setLoading(true);
    try {
      const res = await botApi.getAuditLogs(actionFilter, dateFilter);
      setEntries(res.entries);
    } finally {
      setLoading(false);
    }
  }, [actionFilter, dateFilter]);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  return (
    <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4 min-w-0">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="text-base font-semibold text-slate-100 flex items-center gap-2">
            <ClipboardList className="h-4 w-4 text-emerald-400" />
            Registro de Auditoría Persistente (Upstash audit_log:&lt;userId&gt;)
          </h2>
          <p className="text-xs text-slate-400">
            Trazabilidad inmutable de cada acción del sistema y del operador con filtros por acción y fecha
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <select
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
            className="rounded border border-slate-700 bg-[#0B0F17] px-3 py-1.5 font-mono text-slate-100"
          >
            {AUDIT_ACTIONS.map((act) => (
              <option key={act} value={act}>
                {act === 'ALL' ? 'Todas las acciones' : act}
              </option>
            ))}
          </select>

          <input
            type="date"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            className="rounded border border-slate-700 bg-[#0B0F17] px-3 py-1.5 font-mono text-slate-100"
          />

          {dateFilter && (
            <button
              type="button"
              onClick={() => setDateFilter('')}
              className="text-slate-400 hover:text-slate-200 underline"
            >
              Limpiar fecha
            </button>
          )}

          <button
            type="button"
            onClick={loadAudit}
            className="px-3 py-1.5 font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 rounded transition-colors flex items-center gap-1.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refrescar
          </button>
        </div>
      </div>

      {entries.length === 0 ? (
        <div className="py-10 text-center text-xs text-slate-400">
          No hay registros de auditoría para los filtros seleccionados.
        </div>
      ) : (
        <div className="overflow-x-auto w-full">
          <table className="w-full min-w-[600px] text-left border-collapse text-xs font-mono tabular-nums">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 font-sans">
                <th className="py-2.5 pr-3">Fecha / Hora</th>
                <th className="py-2.5 px-3">Operador</th>
                <th className="py-2.5 px-3">Modo</th>
                <th className="py-2.5 px-3">Acción</th>
                <th className="py-2.5 pl-3">Detalles</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {entries.map((item) => (
                <tr key={item.id} className="hover:bg-slate-800/30">
                  <td className="py-3 pr-3 text-slate-400 whitespace-nowrap">
                    {new Date(item.ts).toLocaleString()}
                  </td>
                  <td className="py-3 px-3 text-slate-300 whitespace-nowrap">{item.userEmail}</td>
                  <td className="py-3 px-3 whitespace-nowrap">
                    <span
                      className={
                        item.mode === 'live'
                          ? 'text-red-400 font-semibold'
                          : 'text-emerald-400 font-semibold'
                      }
                    >
                      {item.mode.toUpperCase()}
                    </span>
                  </td>
                  <td className="py-3 px-3 text-sky-400 font-semibold whitespace-nowrap">
                    {item.action}
                  </td>
                  <td className="py-3 pl-3 text-slate-200 font-sans">{item.details}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

import React, { useState } from 'react';
import { LogEntry } from '../types/index.ts';

interface Props {
  logs: LogEntry[];
}

const LEVELS = ['ALL', 'INFO', 'SIGNAL', 'WARN', 'RISK', 'ERROR', 'KILL'] as const;

export const LogsPage: React.FC<Props> = ({ logs }) => {
  const [selectedLevel, setSelectedLevel] = useState<string>('ALL');
  const [search, setSearch] = useState('');

  const filtered = logs.filter((entry) => {
    if (selectedLevel !== 'ALL' && entry.level !== selectedLevel) return false;
    if (
      search.trim() &&
      !entry.message.toLowerCase().includes(search.toLowerCase()) &&
      !entry.component.toLowerCase().includes(search.toLowerCase())
    ) {
      return false;
    }
    return true;
  });

  return (
    <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4 min-w-0">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            Logs del Motor en Tiempo Real (Socket.io · Upstash logs_recientes)
          </h2>
          <p className="text-xs text-slate-400">
            Últimos 1000 eventos persistidos con TTL en Upstash Redis
          </p>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center gap-2 w-full md:w-auto">
          <div className="flex items-center gap-1 p-1 bg-[#0B0F17] rounded border border-slate-800 overflow-x-auto max-w-full">
            {LEVELS.map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setSelectedLevel(lvl)}
                className={`px-2.5 py-1 text-xs font-mono rounded transition-colors whitespace-nowrap shrink-0 ${
                  selectedLevel === lvl
                    ? 'bg-slate-800 text-slate-100 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {lvl}
              </button>
            ))}
          </div>

          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filtrar componente o mensaje..."
            className="w-full sm:w-56 rounded border border-slate-700 bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="py-10 text-center text-xs text-slate-400">
          No hay eventos registrados para el filtro seleccionado.
        </div>
      ) : (
        <div className="overflow-x-auto w-full">
          <table className="w-full min-w-[560px] text-left border-collapse text-xs font-mono tabular-nums">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 font-sans">
                <th className="py-2 pr-3">Timestamp</th>
                <th className="py-2 px-3">Nivel</th>
                <th className="py-2 px-3">Módulo</th>
                <th className="py-2 pl-3">Mensaje</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filtered.map((item) => (
                <tr key={item.id} className="hover:bg-slate-800/30">
                  <td className="py-2.5 pr-3 text-slate-400 whitespace-nowrap">
                    {new Date(item.ts).toLocaleTimeString()}
                  </td>
                  <td className="py-2.5 px-3 whitespace-nowrap font-semibold">
                    <span
                      className={
                        item.level === 'SIGNAL'
                          ? 'text-emerald-400'
                          : item.level === 'WARN' || item.level === 'RISK'
                          ? 'text-amber-400'
                          : item.level === 'ERROR' || item.level === 'KILL'
                          ? 'text-rose-400'
                          : 'text-sky-400'
                      }
                    >
                      {item.level}
                    </span>
                  </td>
                  <td className="py-2.5 px-3 text-slate-300 whitespace-nowrap">
                    {item.component}
                  </td>
                  <td className="py-2.5 pl-3 text-slate-200 font-sans">{item.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

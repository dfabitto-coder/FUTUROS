import React, { useState } from 'react';
import { AlertTriangle, ShieldAlert, X } from 'lucide-react';

interface PanicModalProps {
  open: boolean;
  openPositionsCount: number;
  onClose: () => void;
  onConfirmPanic: () => Promise<void>;
}

export const PanicConfirmationModal: React.FC<PanicModalProps> = ({
  open,
  openPositionsCount,
  onClose,
  onConfirmPanic,
}) => {
  const [submitting, setSubmitting] = useState(false);

  if (!open) return null;

  const handleConfirm = async () => {
    setSubmitting(true);
    try {
      await onConfirmPanic();
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
      <div className="w-full max-w-md rounded-lg border border-red-500/40 bg-[#111827] p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <AlertTriangle className="h-6 w-6 text-red-500 shrink-0" />
            <h3 className="text-lg font-semibold text-slate-100">
              Confirmar Botón de Pánico
            </h3>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 transition-colors"
            aria-label="Cerrar modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mt-4 text-sm text-slate-300 leading-relaxed">
          Esta acción ejecutará inmediatamente un cierre a mercado (<strong>Market Close</strong>) de{' '}
          <strong className="font-mono tabular-nums text-white">{openPositionsCount}</strong>{' '}
          posiciones abiertas en OKX y pondrá el motor en estado de emergencia{' '}
          <strong className="text-red-400">KILLED</strong>.
        </p>

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="px-4 py-2 text-xs font-medium text-slate-300 bg-slate-800 rounded hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={submitting}
            className="px-4 py-2 text-xs font-semibold text-white bg-red-600 rounded hover:bg-red-500 transition-colors whitespace-nowrap shrink-0"
          >
            {submitting ? 'Ejecutando Cierre...' : 'Ejecutar Parada de Emergencia'}
          </button>
        </div>
      </div>
    </div>
  );
};

interface LiveModeModalProps {
  open: boolean;
  onClose: () => void;
  onConfirmLive: (confirmationText: string) => Promise<void>;
}

export const LiveModeConfirmationModal: React.FC<LiveModeModalProps> = ({
  open,
  onClose,
  onConfirmLive,
}) => {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!open) return null;

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (text.trim() !== 'CONFIRMAR') {
      setError('Debes escribir exactamente CONFIRMAR en mayúsculas.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onConfirmLive(text.trim());
      setText('');
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
      <form
        onSubmit={handleConfirm}
        className="w-full max-w-md rounded-lg border border-amber-500/40 bg-[#111827] p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <ShieldAlert className="h-6 w-6 text-amber-400 shrink-0" />
            <h3 className="text-lg font-semibold text-slate-100">
              Activar Cuenta REAL en OKX
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mt-4 text-sm text-slate-300 leading-relaxed">
          Al activar el modo <strong className="text-red-400">REAL (LIVE)</strong>, el cliente OKX
          eliminará el header <code className="font-mono text-xs text-slate-200">x-simulated-trading</code> y
          conectará a <code className="font-mono text-xs text-slate-200">wss://ws.okx.com:8443</code> operando con
          fondos reales.
        </p>

        <div className="mt-4">
          <label className="block text-xs font-medium text-slate-400 mb-1.5">
            Escribe <strong className="text-slate-100 font-mono">CONFIRMAR</strong> para autorizar el cambio:
          </label>
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="CONFIRMAR"
            className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm font-mono text-slate-100 focus:border-amber-500 focus:outline-none"
          />
          {error && <p className="mt-2 text-xs text-red-400">{error}</p>}
        </div>

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-slate-300 bg-slate-800 rounded hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={submitting || text.trim() !== 'CONFIRMAR'}
            className="px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-400 rounded hover:bg-amber-300 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
          >
            {submitting ? 'Activando...' : 'Activar Modo REAL'}
          </button>
        </div>
      </form>
    </div>
  );
};

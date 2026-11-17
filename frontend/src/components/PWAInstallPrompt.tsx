import React, { useState } from 'react';
import { Download, X, Smartphone } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall.ts';

export const PWAInstallPrompt: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [dismissed, setDismissed] = useState(false);
  const [showGuideModal, setShowGuideModal] = useState(false);

  if (isInstalled) {
    return null;
  }

  const handleInstallClick = async () => {
    if (isInstallable) {
      await install();
    } else {
      setShowGuideModal(true);
    }
  };

  return (
    <>
      {/* Header / Compact Install Button */}
      <button
        type="button"
        onClick={handleInstallClick}
        className="px-3 py-1.5 text-xs font-semibold text-emerald-300 bg-emerald-950/60 hover:bg-emerald-900/70 border border-emerald-500/40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
      >
        <Download className="h-3.5 w-3.5 text-emerald-400" />
        <span>Instalar App</span>
      </button>

      {/* Floating Install Banner (bottom-right on desktop, above bottom nav on mobile) */}
      {!dismissed && (
        <div className="fixed bottom-20 md:bottom-5 right-4 left-4 md:left-auto md:w-80 z-40 rounded-lg border border-emerald-500/40 bg-[#0f172a]/95 backdrop-blur-md p-3.5 shadow-2xl flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-9 w-9 rounded-lg bg-emerald-600/20 border border-emerald-500/40 flex items-center justify-center shrink-0">
              <Smartphone className="h-4 w-4 text-emerald-400" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-100 truncate">Instalar BOT</div>
              <div className="text-[11px] text-slate-400 truncate">
                Acceso directo en pantalla de inicio
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleInstallClick}
              className="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white transition-colors whitespace-nowrap"
            >
              Instalar App
            </button>
            <button
              type="button"
              onClick={() => setDismissed(true)}
              aria-label="Cerrar aviso de instalación"
              className="p-1 text-slate-400 hover:text-slate-200 rounded"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Installation Instructions Modal (for iOS Safari or when native prompt is not yet triggered) */}
      {showGuideModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-sm rounded-lg border border-slate-700 bg-[#0f172a] p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                <Download className="h-4 w-4 text-emerald-400" />
                Instalar App BOT
              </h3>
              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                className="text-slate-400 hover:text-slate-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {isIOS ? (
              <div className="space-y-2 text-xs text-slate-300 leading-relaxed">
                <p>Para instalar <strong>BOT</strong> en tu iPhone o iPad:</p>
                <ol className="list-decimal list-inside space-y-1.5 text-slate-200">
                  <li>Pulsa el botón <strong>Compartir</strong> en la barra de Safari.</li>
                  <li>Selecciona <strong>Añadir a la pantalla de inicio</strong>.</li>
                  <li>Confirma pulsando <strong>Añadir</strong>.</li>
                </ol>
              </div>
            ) : (
              <div className="space-y-2 text-xs text-slate-300 leading-relaxed">
                <p>Para instalar <strong>BOT</strong> como aplicación nativa:</p>
                <ol className="list-decimal list-inside space-y-1.5 text-slate-200">
                  <li>
                    En Chrome / Edge (escritorio o Android), pulsa el icono de <strong>Instalar BOT</strong> en la barra de direcciones o en el menú del navegador (⋮).
                  </li>
                  <li>
                    Si estás en la vista previa dentro de un iframe, abre la URL de la aplicación en una pestaña nueva para habilitar la instalación directa.
                  </li>
                </ol>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowGuideModal(false)}
              className="w-full py-2 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition-colors"
            >
              Entendido
            </button>
          </div>
        </div>
      )}
    </>
  );
};

import React, { useEffect, useState } from 'react';
import {
  LayoutDashboard,
  LineChart,
  FlaskConical,
  ScrollText,
  ListOrdered,
  Bell,
  Settings,
  ClipboardList,
  LogOut,
  AlertOctagon,
} from 'lucide-react';
import { ActiveTab } from './types/index.ts';
import { botApi, getStoredSessionToken, setStoredSessionToken } from './api/client.ts';
import { useBotRealtime } from './hooks/useBotRealtime.ts';
import { LoginPage } from './pages/Login.tsx';
import { DashboardPage } from './pages/Dashboard.tsx';
import { StrategyPage } from './pages/Strategy.tsx';
import { LabPage } from './pages/Lab.tsx';
import { LogsPage } from './pages/Logs.tsx';
import { OrdersPage } from './pages/Orders.tsx';
import { NotificationsPage } from './pages/Notifications.tsx';
import { SettingsPage } from './pages/Settings.tsx';
import { AuditPage } from './pages/Audit.tsx';
import {
  LiveModeConfirmationModal,
  PanicConfirmationModal,
} from './components/Modals.tsx';

const NAV_ITEMS: Array<{
  id: ActiveTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'strategy', label: 'Estrategia', icon: LineChart },
  { id: 'lab', label: 'Laboratorio', icon: FlaskConical },
  { id: 'logs', label: 'Logs', icon: ScrollText },
  { id: 'orders', label: 'Órdenes', icon: ListOrdered },
  { id: 'notifications', label: 'Notificaciones', icon: Bell },
  { id: 'settings', label: 'Configuración', icon: Settings },
  { id: 'audit', label: 'Auditoría', icon: ClipboardList },
];

export default function App() {
  const [user, setUser] = useState<{ userId: string; email: string } | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [activeTab, setActiveTab] = useState<ActiveTab>('dashboard');
  const [panicModalOpen, setPanicModalOpen] = useState(false);
  const [liveModalOpen, setLiveModalOpen] = useState(false);

  useEffect(() => {
    const token = getStoredSessionToken();
    if (!token) {
      setAuthChecked(true);
      return;
    }
    botApi
      .me()
      .then((res) => {
        if (res.ok && res.user) {
          setUser(res.user);
        }
      })
      .catch(() => {
        setStoredSessionToken(null);
      })
      .finally(() => {
        setAuthChecked(true);
      });
  }, []);

  const { snapshot, socketConnected, refreshSnapshot } = useBotRealtime(Boolean(user));

  const handleLogout = async () => {
    try {
      await botApi.logout();
    } catch {
      // ignore
    }
    setStoredSessionToken(null);
    setUser(null);
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-[#0B0F17] text-slate-300 flex items-center justify-center text-sm font-mono">
        Verificando sesión en Upstash Redis...
      </div>
    );
  }

  if (!user) {
    return <LoginPage onLoginSuccess={(loggedInUser) => setUser(loggedInUser)} />;
  }

  if (!snapshot) {
    return (
      <div className="min-h-screen bg-[#0B0F17] text-slate-300 flex items-center justify-center text-sm font-mono">
        Cargando estado reconciliado del motor OKX...
      </div>
    );
  }

  const { status, openPositions, recentLogs, recentOrders, dailyStats } = snapshot;
  const activeNavLabel = NAV_ITEMS.find((n) => n.id === activeTab)?.label || 'Dashboard';

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col lg:flex-row">
      {/* Sidebar Workspace Navigation (260px desktop) */}
      <aside className="w-full lg:w-[260px] shrink-0 border-b lg:border-b-0 lg:border-r border-slate-800 bg-[#111827] flex flex-col justify-between">
        <div>
          <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
            <span className="text-base font-bold tracking-tight text-slate-100 whitespace-nowrap">
              BOT — OKX Quant
            </span>
            <span
              className={`px-2.5 py-0.5 text-xs font-mono font-bold rounded ${
                status.mode === 'live'
                  ? 'bg-red-600 text-white'
                  : 'bg-emerald-600 text-white'
              }`}
            >
              {status.mode === 'live' ? 'REAL' : 'DEMO'}
            </span>
          </div>

          {/* Prominent Mode Selector [ DEMO ] | [ REAL ] */}
          <div className="px-4 py-3 border-b border-slate-800">
            <div className="text-[11px] text-slate-400 mb-1.5">
              Selector de Entorno OKX
            </div>
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#0B0F17] rounded border border-slate-800">
              <button
                type="button"
                onClick={async () => {
                  if (status.mode !== 'demo') {
                    await botApi.switchMode('demo');
                    await refreshSnapshot();
                  }
                }}
                className={`py-1.5 px-2 text-xs font-mono font-bold rounded transition-colors whitespace-nowrap ${
                  status.mode === 'demo'
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                [ DEMO ]
              </button>
              <button
                type="button"
                onClick={() => {
                  if (status.mode !== 'live') {
                    setLiveModalOpen(true);
                  }
                }}
                className={`py-1.5 px-2 text-xs font-mono font-bold rounded transition-colors whitespace-nowrap ${
                  status.mode === 'live'
                    ? 'bg-red-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                [ REAL ]
              </button>
            </div>
          </div>

          <nav className="p-3 space-y-1 flex lg:flex-col overflow-x-auto">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`flex items-center gap-3 px-3.5 py-2.5 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'bg-slate-800 text-slate-100 font-semibold'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Operator Account Footer */}
        <div className="hidden lg:block p-4 border-t border-slate-800 space-y-3 text-xs">
          <div className="text-slate-400 truncate">
            Operador: <span className="text-slate-200 font-mono">{user.email}</span>
          </div>
          <div className="text-slate-500 font-mono tabular-nums">
            Socket.io: {socketConnected ? 'Tiempo Real Activo' : 'Reconectando'}
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="w-full py-2 px-3 rounded border border-slate-700 hover:bg-slate-800 text-slate-300 transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
          >
            <LogOut className="h-3.5 w-3.5" />
            Cerrar Sesión
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract */}
        <header className="flex items-center justify-between gap-8 px-6 py-3.5 border-b border-slate-800 bg-[#111827]">
          <div className="flex items-center gap-2 text-xs text-slate-400 whitespace-nowrap shrink-0">
            <span className="font-semibold text-slate-200">BOT OKX</span>
            <span>/</span>
            <span className="text-slate-100 font-medium">{activeNavLabel}</span>
            <span>·</span>
            <span
              className={`font-mono font-bold ${
                status.mode === 'live' ? 'text-red-400' : 'text-emerald-400'
              }`}
            >
              ENTORNO {status.mode === 'live' ? 'REAL (LIVE)' : 'DEMO (x-simulated-trading: 1)'}
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setPanicModalOpen(true)}
              className="px-3.5 py-1.5 text-xs font-bold text-white bg-red-600 hover:bg-red-500 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <AlertOctagon className="h-3.5 w-3.5" />
              Pánico ({openPositions.length})
            </button>
          </div>
        </header>

        {/* Page Viewport */}
        <main className="flex-1 p-6 max-w-[1440px] w-full mx-auto">
          {activeTab === 'dashboard' && (
            <DashboardPage
              snapshot={snapshot}
              onRefresh={refreshSnapshot}
              onOpenPanicModal={() => setPanicModalOpen(true)}
            />
          )}
          {activeTab === 'strategy' && (
            <StrategyPage snapshot={snapshot} onRefresh={refreshSnapshot} />
          )}
          {activeTab === 'lab' && (
            <LabPage snapshot={snapshot} onRefresh={refreshSnapshot} />
          )}
          {activeTab === 'logs' && <LogsPage logs={recentLogs} />}
          {activeTab === 'orders' && (
            <OrdersPage
              orders={recentOrders}
              openPositions={openPositions}
              dailyStats={dailyStats}
              onRefresh={refreshSnapshot}
            />
          )}
          {activeTab === 'notifications' && <NotificationsPage />}
          {activeTab === 'settings' && (
            <SettingsPage
              snapshot={snapshot}
              onRefresh={refreshSnapshot}
              onRequestLiveSwitch={() => setLiveModalOpen(true)}
            />
          )}
          {activeTab === 'audit' && <AuditPage />}
        </main>
      </div>

      {/* Modals */}
      <PanicConfirmationModal
        open={panicModalOpen}
        openPositionsCount={openPositions.length}
        onClose={() => setPanicModalOpen(false)}
        onConfirmPanic={async () => {
          await botApi.panicButton();
          await refreshSnapshot();
        }}
      />

      <LiveModeConfirmationModal
        open={liveModalOpen}
        onClose={() => setLiveModalOpen(false)}
        onConfirmLive={async (confirmationText) => {
          await botApi.switchMode('live', confirmationText);
          await refreshSnapshot();
        }}
      />
    </div>
  );
}

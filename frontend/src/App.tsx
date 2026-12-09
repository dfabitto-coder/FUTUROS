import React, { useEffect, useState } from 'react';
import {
  LayoutDashboard,
  LineChart,
  FlaskConical,
  History,
  Settings,
  ClipboardList,
  LogOut,
  AlertOctagon,
  AlertTriangle,
  Menu,
  X,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import { ActiveTab } from './types/index';
import {
  botApi,
  getStoredSessionToken,
  getStoredUser,
  setStoredSessionToken,
  setStoredUser,
} from './api/client';
import { useBotRealtime } from './hooks/useBotRealtime';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { HistoryPage } from './pages/History';
import { StrategyPage } from './pages/Strategy';
import { LabPage } from './pages/Lab';
import { SettingsPage } from './pages/Settings';
import { AuditPage } from './pages/Audit';
import { PanicConfirmationModal } from './components/Modals';
import { PWAInstallPrompt } from './components/PWAInstallPrompt';

const PRIMARY_NAV_ITEMS: Array<{
  id: ActiveTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'dashboard', label: 'Inicio', icon: LayoutDashboard },
  { id: 'history', label: 'Historial', icon: History },
  { id: 'settings', label: 'Ajustes', icon: Settings },
];

const ADVANCED_NAV_ITEMS: Array<{
  id: ActiveTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'lab', label: 'Laboratorio', icon: FlaskConical },
  { id: 'strategy', label: 'Estrategia', icon: LineChart },
  { id: 'audit', label: 'Auditoría', icon: ClipboardList },
];

const ALL_NAV_LABELS: Record<ActiveTab, string> = {
  dashboard: 'Inicio',
  history: 'Historial (Órdenes y Logs)',
  settings: 'Ajustes (OKX, Telegram y Perfil de Riesgo)',
  lab: 'Avanzado · Laboratorio',
  strategy: 'Avanzado · Estrategia',
  audit: 'Avanzado · Auditoría',
};

export default function App() {
  const [user, setUser] = useState<{ userId: string; email: string } | null>(() => {
    const token = getStoredSessionToken();
    if (!token) return null;
    return getStoredUser() || { userId: 'usr_admin_default', email: 'operator@bot-okx.io' };
  });
  const [authChecked, setAuthChecked] = useState(false);
  const [activeTab, setActiveTab] = useState<ActiveTab>('dashboard');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [panicModalOpen, setPanicModalOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem('app-theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  useEffect(() => {
    const applyThemeToDom = (activeTheme: 'dark' | 'light') => {
      if (activeTheme === 'light') {
        document.documentElement.classList.remove('dark');
        document.documentElement.classList.add('light-theme', 'light');
        document.body.classList.add('light-theme', 'light');
      } else {
        document.documentElement.classList.add('dark');
        document.documentElement.classList.remove('light-theme', 'light');
        document.body.classList.remove('light-theme', 'light');
      }
    };

    applyThemeToDom(theme);

    const handleThemeEvent = (e: Event) => {
      const custom = e as CustomEvent<'dark' | 'light'>;
      const next =
        custom.detail ||
        (localStorage.getItem('app-theme') === 'light' ? 'light' : 'dark');
      setTheme(next);
      applyThemeToDom(next);
    };

    const handleStorageEvent = (e: StorageEvent) => {
      if (e.key === 'app-theme') {
        const next = e.newValue === 'light' ? 'light' : 'dark';
        setTheme(next);
        applyThemeToDom(next);
      }
    };

    window.addEventListener('app-theme-change', handleThemeEvent);
    window.addEventListener('storage', handleStorageEvent);
    return () => {
      window.removeEventListener('app-theme-change', handleThemeEvent);
      window.removeEventListener('storage', handleStorageEvent);
    };
  }, [theme]);

  useEffect(() => {
    const token = getStoredSessionToken();
    if (!token) {
      setAuthChecked(true);
      return;
    }
    // Verify session and check persisted Upstash credential status immediately on app startup
    void botApi.getCredentialsStatus().catch(() => {});
    botApi
      .me()
      .then((res) => {
        if (res.ok && res.user) {
          setUser(res.user);
          setStoredUser(res.user);
        }
      })
      .catch(() => {
        // Keep active local session on reload so transient network/cold-start hiccups never log out the operator
        const cached = getStoredUser() || {
          userId: 'usr_admin_default',
          email: 'operator@bot-okx.io',
        };
        setUser(cached);
      })
      .finally(() => {
        setAuthChecked(true);
      });
  }, []);

  const { snapshot, socketConnected, refreshSnapshot, patchConfig } = useBotRealtime(Boolean(user));

  const handleLogout = async () => {
    try {
      await botApi.logout();
    } catch {
      // ignore
    }
    setStoredSessionToken(null);
    setStoredUser(null);
    setUser(null);
  };

  const handleModeSwitch = async (targetMode: 'demo' | 'live') => {
    setModeError(null);
    try {
      await botApi.switchMode(targetMode);
      await refreshSnapshot();
    } catch (err) {
      setModeError((err as Error).message);
    }
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-[#0B0F17] text-slate-300 flex items-center justify-center text-sm font-mono p-4 text-center">
        Verificando sesión en Upstash Redis...
      </div>
    );
  }

  if (!user) {
    return <LoginPage onLoginSuccess={(loggedInUser) => setUser(loggedInUser)} />;
  }

  if (!snapshot) {
    return (
      <div className="min-h-screen bg-[#0B0F17] text-slate-300 flex items-center justify-center text-sm font-mono p-4 text-center">
        Cargando estado reconciliado del motor OKX...
      </div>
    );
  }

  const { status, openPositions, recentLogs, recentOrders, dailyStats, cumulativeStats } = snapshot;
  const activeNavLabel = ALL_NAV_LABELS[activeTab] || 'Inicio';
  const isAdvancedActive = ADVANCED_NAV_ITEMS.some((item) => item.id === activeTab);

  return (
    <div
      className={`min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col md:flex-row overflow-x-hidden ${
        theme === 'light' ? 'light-theme light' : 'dark'
      }`}
    >
      {/* Desktop Sidebar Navigation (Hidden on mobile < 768px) */}
      <aside className="hidden md:flex md:w-[250px] shrink-0 border-r border-slate-800 bg-[#111827] flex-col justify-between">
        <div>
          <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
            <span className="text-base font-bold tracking-tight text-slate-100 whitespace-nowrap">
              BOT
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

          {/* Mode Selector [ DEMO ] | [ REAL ] */}
          <div className="px-4 py-3 border-b border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>Entorno OKX</span>
              <span className="text-emerald-400 font-mono font-semibold">AUTÓNOMO</span>
            </div>
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#0B0F17] rounded border border-slate-800">
              <button
                type="button"
                onClick={async () => {
                  if (status.mode !== 'demo') {
                    await handleModeSwitch('demo');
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
                onClick={async () => {
                  if (status.mode !== 'live') {
                    await handleModeSwitch('live');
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
            {status.mode === 'live' && (
              <div className="p-2 rounded border border-amber-500/40 bg-amber-950/30 text-[11px] text-amber-200 leading-snug">
                El modo autónomo en cuenta real operará con tu dinero sin pedir permiso. Asegúrate de haber probado en Demo
              </div>
            )}
            {modeError && (
              <div className="p-2 rounded border border-red-500/40 bg-red-950/30 text-[11px] text-red-300">
                {modeError}
              </div>
            )}
          </div>

          {/* 3 Main Tabs + Collapsible "Avanzado" Dropdown (Closed by default) */}
          <nav className="p-3 space-y-1 flex flex-col">
            {PRIMARY_NAV_ITEMS.map((item) => {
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

            {/* Secondary Collapsible Dropdown: "Avanzado" */}
            <div className="pt-2 mt-2 border-t border-slate-800/80">
              <button
                type="button"
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className={`w-full flex items-center justify-between px-3.5 py-2 rounded text-xs font-medium transition-colors ${
                  isAdvancedActive
                    ? 'text-emerald-400 font-semibold'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                }`}
              >
                <span>Avanzado</span>
                {advancedOpen ? (
                  <ChevronDown className="h-4 w-4 shrink-0" />
                ) : (
                  <ChevronRight className="h-4 w-4 shrink-0" />
                )}
              </button>

              {advancedOpen && (
                <div className="mt-1 pl-3 space-y-1 border-l border-slate-800 ml-3">
                  {ADVANCED_NAV_ITEMS.map((item) => {
                    const Icon = item.icon;
                    const isActive = activeTab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setActiveTab(item.id)}
                        className={`w-full flex items-center gap-2.5 px-3 py-2 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                          isActive
                            ? 'bg-slate-800 text-slate-100 font-semibold'
                            : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5 shrink-0" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </nav>
        </div>

        {/* Operator Account Footer */}
        <div className="p-4 border-t border-slate-800 space-y-3 text-xs">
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

      {/* Mobile Hamburger Slide-Over Menu (< 768px) */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-xs"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative w-72 max-w-[85vw] bg-[#111827] border-r border-slate-800 h-full flex flex-col justify-between z-10 overflow-y-auto">
            <div>
              <div className="px-4 py-4 border-b border-slate-800 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="text-base font-bold tracking-tight text-slate-100">BOT</span>
                  <span
                    className={`px-2 py-0.5 text-[11px] font-mono font-bold rounded ${
                      status.mode === 'live'
                        ? 'bg-red-600 text-white'
                        : 'bg-emerald-600 text-white'
                    }`}
                  >
                    {status.mode === 'live' ? 'REAL' : 'DEMO'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  aria-label="Cerrar menú"
                  className="p-1.5 text-slate-400 hover:text-slate-100 rounded"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>

              <div className="p-4 border-b border-slate-800 space-y-2">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>Entorno OKX</span>
                  <span className="text-emerald-400 font-mono font-semibold">AUTÓNOMO</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#0B0F17] rounded border border-slate-800">
                  <button
                    type="button"
                    onClick={async () => {
                      if (status.mode !== 'demo') {
                        await handleModeSwitch('demo');
                      }
                    }}
                    className={`py-1.5 px-2 text-xs font-mono font-bold rounded transition-colors ${
                      status.mode === 'demo'
                        ? 'bg-emerald-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    [ DEMO ]
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (status.mode !== 'live') {
                        await handleModeSwitch('live');
                      }
                    }}
                    className={`py-1.5 px-2 text-xs font-mono font-bold rounded transition-colors ${
                      status.mode === 'live'
                        ? 'bg-red-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    [ REAL ]
                  </button>
                </div>
              </div>

              <nav className="p-3 space-y-1">
                {PRIMARY_NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setActiveTab(item.id);
                        setMobileMenuOpen(false);
                      }}
                      className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded text-xs font-medium transition-colors ${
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

                {/* Mobile Collapsible "Avanzado" Dropdown (Closed by default) */}
                <div className="pt-2 mt-2 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                    className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded text-xs font-medium transition-colors ${
                      isAdvancedActive
                        ? 'text-emerald-400 font-semibold'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <span>Avanzado</span>
                    {advancedOpen ? (
                      <ChevronDown className="h-4 w-4 shrink-0" />
                    ) : (
                      <ChevronRight className="h-4 w-4 shrink-0" />
                    )}
                  </button>

                  {advancedOpen && (
                    <div className="mt-1 pl-3 space-y-1 border-l border-slate-800 ml-3">
                      {ADVANCED_NAV_ITEMS.map((item) => {
                        const Icon = item.icon;
                        const isActive = activeTab === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              setActiveTab(item.id);
                              setMobileMenuOpen(false);
                            }}
                            className={`w-full flex items-center gap-3 px-3 py-2 rounded text-xs font-medium transition-colors ${
                              isActive
                                ? 'bg-slate-800 text-slate-100 font-semibold'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            <Icon className="h-3.5 w-3.5 shrink-0" />
                            <span>{item.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </nav>
            </div>

            <div className="p-4 border-t border-slate-800 space-y-3 text-xs">
              <div className="text-slate-400 truncate">
                Operador: <span className="text-slate-200 font-mono">{user.email}</span>
              </div>
              <button
                type="button"
                onClick={handleLogout}
                className="w-full py-2 px-3 rounded border border-slate-700 hover:bg-slate-800 text-slate-300 transition-colors flex items-center justify-center gap-2"
              >
                <LogOut className="h-3.5 w-3.5" />
                Cerrar Sesión
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar */}
        <header className="flex items-center justify-between gap-2 sm:gap-4 px-3.5 sm:px-6 py-3 border-b border-slate-800 bg-[#111827]">
          <div className="flex items-center gap-2 text-xs text-slate-400 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Abrir menú"
              className="md:hidden p-1.5 -ml-1 rounded border border-slate-700 bg-[#0B0F17] text-slate-200 hover:bg-slate-800 shrink-0"
            >
              <Menu className="h-4 w-4" />
            </button>
            <span className="font-bold text-slate-100 shrink-0">BOT</span>
            <span className="text-slate-600 shrink-0">/</span>
            <span className="text-slate-100 font-medium truncate">{activeNavLabel}</span>
            <span className="hidden sm:inline text-slate-600">·</span>
            <span
              className={`hidden sm:inline font-mono font-bold truncate ${
                status.mode === 'live' ? 'text-red-400' : 'text-emerald-400'
              }`}
            >
              {status.mode === 'live' ? 'REAL' : 'DEMO'}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <PWAInstallPrompt />
            <button
              type="button"
              onClick={() => setPanicModalOpen(true)}
              className="px-2.5 sm:px-3.5 py-1.5 text-xs font-bold text-white bg-red-600 hover:bg-red-500 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <AlertOctagon className="h-3.5 w-3.5" />
              <span>Pánico ({openPositions.length})</span>
            </button>
          </div>
        </header>

        {/* Mandatory Red Alert if Telegram is NOT configured in Autonomous Mode */}
        {!status.telegramConfigured && (
          <div className="bg-red-950/90 border-b border-red-500/60 px-4 sm:px-6 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="flex items-start sm:items-center gap-2 text-xs text-red-100">
              <AlertTriangle className="h-4 w-4 text-red-400 shrink-0 mt-0.5 sm:mt-0" />
              <span>
                <strong className="font-bold text-red-300">ALERTA MODO AUTÓNOMO:</strong> No has configurado Telegram. No recibirás avisos de aperturas, cierres ni cambios de perfil o estrategia.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              className="px-3 py-1 text-xs font-semibold bg-red-600 hover:bg-red-500 text-white rounded transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
            >
              Configurar en Ajustes
            </button>
          </div>
        )}

        {/* Prominent Warning when operating in REAL mode */}
        {status.mode === 'live' && (
          <div className="bg-amber-950/80 border-b border-amber-500/50 px-4 sm:px-6 py-2 flex items-center gap-2 text-xs text-amber-200">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
            <span className="font-medium">
              El modo autónomo en cuenta real operará con tu dinero sin pedir permiso. Asegúrate de haber probado en Demo
            </span>
          </div>
        )}

        {/* Page Viewport */}
        <main className="flex-1 p-3.5 sm:p-6 pb-24 md:pb-6 max-w-[1440px] w-full mx-auto min-w-0">
          {activeTab === 'dashboard' && (
            <DashboardPage
              snapshot={snapshot}
              onRefresh={refreshSnapshot}
              onConfigApplied={patchConfig}
              onOpenPanicModal={() => setPanicModalOpen(true)}
            />
          )}
          {activeTab === 'history' && (
            <HistoryPage
              orders={recentOrders}
              logs={recentLogs}
              openPositions={openPositions}
              dailyStats={dailyStats}
              cumulativeStats={cumulativeStats}
              performanceBreakdown={snapshot.performanceBreakdown}
              onRefresh={refreshSnapshot}
            />
          )}
          {activeTab === 'settings' && (
            <SettingsPage
              snapshot={snapshot}
              onRefresh={refreshSnapshot}
              onConfigApplied={patchConfig}
              onRequestLiveSwitch={() => void handleModeSwitch('live')}
            />
          )}
          {activeTab === 'lab' && (
            <LabPage snapshot={snapshot} onRefresh={refreshSnapshot} />
          )}
          {activeTab === 'strategy' && (
            <StrategyPage snapshot={snapshot} onRefresh={refreshSnapshot} />
          )}
          {activeTab === 'audit' && <AuditPage />}
        </main>
      </div>

      {/* Mobile Bottom Navigation Bar (< 768px): 3 Main Tabs + Avanzado */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-[#111827]/95 backdrop-blur-md border-t border-slate-800 grid grid-cols-4 py-1.5 px-1">
        {PRIMARY_NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`flex flex-col items-center justify-center py-1 rounded text-[11px] font-medium transition-colors ${
                isActive ? 'text-emerald-400 font-semibold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="h-4 w-4 mb-0.5" />
              <span className="truncate max-w-full px-1">{item.label}</span>
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => {
            setAdvancedOpen(true);
            setMobileMenuOpen(true);
          }}
          className={`flex flex-col items-center justify-center py-1 rounded text-[11px] font-medium transition-colors ${
            isAdvancedActive ? 'text-emerald-400 font-semibold' : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <ChevronDown className="h-4 w-4 mb-0.5" />
          <span>Avanzado</span>
        </button>
      </nav>

      {/* Panic Modal */}
      <PanicConfirmationModal
        open={panicModalOpen}
        openPositionsCount={openPositions.length}
        onClose={() => setPanicModalOpen(false)}
        onConfirmPanic={async () => {
          await botApi.panicButton();
          await refreshSnapshot();
        }}
      />
    </div>
  );
}

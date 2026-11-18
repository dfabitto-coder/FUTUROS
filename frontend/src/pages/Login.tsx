import React, { useState } from 'react';
import { Lock, ShieldCheck, Terminal } from 'lucide-react';
import { botApi, setStoredSessionToken, setStoredUser } from '../api/client.ts';

interface Props {
  onLoginSuccess: (user: { userId: string; email: string }) => void;
}

export const LoginPage: React.FC<Props> = ({ onLoginSuccess }) => {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('operator@bot-okx.io');
  const [password, setPassword] = useState('QuantBot2026!');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res =
        mode === 'login'
          ? await botApi.login(email, password)
          : await botApi.register(email, password);
      setStoredSessionToken(res.sessionId);
      setStoredUser(res.user);
      onLoginSuccess(res.user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col justify-center items-center p-4 sm:p-6">
      <div className="w-full max-w-md border border-slate-800 bg-[#111827] rounded-lg p-5 sm:p-8">
        <div className="flex items-center justify-between border-b border-slate-800 pb-5">
          <div>
            <h1 className="text-xl font-bold tracking-tight text-slate-100">
              BOT
            </h1>
            <p className="mt-1 text-xs text-slate-400">
              Ejecución determinista · Persistencia Upstash Redis · AES-256-GCM
            </p>
          </div>
          <Terminal className="h-6 w-6 text-emerald-400 shrink-0" />
        </div>

        <div className="mt-5 flex items-center gap-1 p-1 bg-[#0B0F17] rounded border border-slate-800">
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setError(null);
            }}
            className={`flex-1 py-1.5 px-3 text-xs font-medium rounded transition-colors whitespace-nowrap ${
              mode === 'login'
                ? 'bg-slate-800 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Iniciar Sesión
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setError(null);
            }}
            className={`flex-1 py-1.5 px-3 text-xs font-medium rounded transition-colors whitespace-nowrap ${
              mode === 'register'
                ? 'bg-slate-800 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Crear Cuenta Operador
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              Correo Electrónico
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-emerald-500 focus:outline-none"
              placeholder="operator@bot-okx.io"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              Contraseña (Hash bcrypt)
            </label>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm font-mono text-slate-100 focus:border-emerald-500 focus:outline-none"
              placeholder="••••••••••••"
            />
          </div>

          {error && (
            <div className="rounded border border-red-500/40 bg-red-950/30 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 px-4 rounded bg-emerald-600 hover:bg-emerald-500 text-sm font-semibold text-white transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
          >
            <Lock className="h-4 w-4" />
            {loading
              ? 'Verificando sesión en Upstash...'
              : mode === 'login'
              ? 'Acceder al Panel de Control'
              : 'Registrar y Entrar'}
          </button>
        </form>

        <div className="mt-6 pt-5 border-t border-slate-800 space-y-2 text-xs text-slate-400">
          <div className="flex items-center justify-between">
            <span>Cuenta preconfigurada:</span>
            <button
              type="button"
              onClick={() => {
                setEmail('operator@bot-okx.io');
                setPassword('QuantBot2026!');
              }}
              className="text-emerald-400 hover:underline font-mono"
            >
              Rellenar operador por defecto
            </button>
          </div>
          <div className="flex items-center gap-2 text-slate-500">
            <ShieldCheck className="h-4 w-4 text-emerald-500 shrink-0" />
            <span>Sesiones persistidas en Upstash Redis (sesiones:&lt;sessionId&gt;)</span>
          </div>
        </div>
      </div>
    </div>
  );
};

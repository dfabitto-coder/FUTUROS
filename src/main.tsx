import {createRoot} from 'react-dom/client';
import App from './App';
import './index.css';

window.onerror = (message, source, _lineno, _colno, error) => {
  const text = `${String(message)} ${String(source)} ${String(error?.stack || '')}`;
  if (
    text.includes('MetaMask') ||
    text.includes('chrome-extension://') ||
    text.includes('inpage.js')
  ) {
    return true;
  }
  return false;
};

if ('serviceWorker' in navigator) {
  if (import.meta.env.DEV) {
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => regs.forEach((reg) => void reg.unregister()))
      .catch(() => undefined);
  } else {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      reloading = true;
      window.location.reload();
    });
  }
}

createRoot(document.getElementById('root')!).render(<App />);


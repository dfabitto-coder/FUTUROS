import {createRoot} from 'react-dom/client';
import App from './App.tsx';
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

createRoot(document.getElementById('root')!).render(<App />);


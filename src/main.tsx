import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { registerSW } from 'virtual:pwa-register';
import { ErrorBoundary } from './components/ErrorBoundary';

// Register Service Worker for PWA offline resilience and smartphone home screen installability
if (typeof window !== 'undefined') {
  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      // Automatically activate newly deployed builds instead of serving stale cached chunks
      updateSW(true).catch(() => {});
    },
    onOfflineReady() {
      console.log("MALA'BIRI PWA siap digunakan pada perangkat HP & desktop.");
    },
  });

  window.addEventListener('load', () => {
    try {
      sessionStorage.removeItem('malabbiri_sw_recovered_v1');
    } catch {
      // ignore
    }
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fallbackMessage="Terjadi kendala saat memuat halaman MALA'BIRI. Silakan klik Muat Ulang Halaman untuk menyegarkan tampilan.">
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import Zablokowany from './pages/Zablokowany.jsx';
import { ThemeProvider } from './context/ThemeContext.jsx';
// Fonty serwowane lokalnie (bez Google Fonts — brak wycieku IP użytkowników i zewnętrznych zależności w CSP)
import '@fontsource/syne/400.css';
import '@fontsource/syne/600.css';
import '@fontsource/syne/700.css';
import '@fontsource/syne/800.css';
import '@fontsource/dm-sans/300.css';
import '@fontsource/dm-sans/400.css';
import '@fontsource/dm-sans/500.css';
import '@fontsource/dm-mono/400.css';
import '@fontsource/dm-mono/500.css';
import './index.css';

async function init() {
  try {
    const res = await fetch('/api/check-ip');
    const data = await res.json();
    if (data.blocked) {
      ReactDOM.createRoot(document.getElementById('root')).render(
        <React.StrictMode>
          <ThemeProvider><Zablokowany /></ThemeProvider>
        </React.StrictMode>
      );
      return;
    }
  } catch {}

  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <ThemeProvider><App /></ThemeProvider>
    </React.StrictMode>
  );
}

init();

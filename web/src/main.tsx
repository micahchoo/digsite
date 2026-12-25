import './page-styles.ts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { apply, preferences } from './lib/preferences.ts';
import { preloadPage } from './pages/lazy-pages.ts';

// Before the first paint, so a reload never shows the other theme.
apply(preferences());
preloadPage(window.location.pathname);

const root = document.getElementById('root');
if (!root) throw new Error('#root missing from index.html');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { USE_MOCK } from './config';
import { applySavedTheme } from './components/ThemeToggle';
import { installMockApi } from './mock';
import './styles.css';

applySavedTheme();
if (USE_MOCK) installMockApi();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

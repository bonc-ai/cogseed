import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initializeAppearance } from './appearance';
import './styles.css';
import '../../renderer/composer-chrome.css';
import './bot-layout.css';
import './appearance.css';

initializeAppearance();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

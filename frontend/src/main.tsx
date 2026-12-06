import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

// L'application est une SPA pilotée par les paramètres d'URL (?page=...).
// Les hôtes statiques renvoient déjà index.html pour les chemins inconnus ;
// on normalise aussi l'URL afin qu'une route inexistante revienne à l'index.
const normalizedPath = window.location.pathname.replace(/\/+$/, '') || '/'
if (normalizedPath !== '/' && normalizedPath !== '/index.html') {
  window.history.replaceState(
    window.history.state,
    '',
    `/${window.location.search}${window.location.hash}`,
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

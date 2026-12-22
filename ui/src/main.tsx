import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { LocaleProvider } from './i18n'
import { OwnerAccessGate } from './components/OwnerAccessGate'
import { ConfirmHost } from './components/confirm-dialog'

const root = document.getElementById('root')
if (!root) throw new Error('Missing application root')

createRoot(root).render(
  <StrictMode>
    <LocaleProvider>
      <OwnerAccessGate>
        <App />
      </OwnerAccessGate>
      <ConfirmHost />
    </LocaleProvider>
  </StrictMode>,
)

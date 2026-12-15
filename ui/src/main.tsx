import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { LocaleProvider } from './i18n'
import { OwnerAccessGate } from './components/OwnerAccessGate'
import { ConfirmHost } from './components/confirm-dialog'
import { Theme } from '@astryxdesign/core/theme'
import { neutralTheme } from '@astryxdesign/theme-neutral/built'

const root = document.getElementById('root')
if (!root) throw new Error('Missing application root')

createRoot(root).render(
  <StrictMode>
    <Theme theme={neutralTheme}>
      <LocaleProvider>
        <OwnerAccessGate>
          <App />
        </OwnerAccessGate>
        <ConfirmHost />
      </LocaleProvider>
    </Theme>
  </StrictMode>,
)

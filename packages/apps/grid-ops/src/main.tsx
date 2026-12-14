import { EveFrontierProvider } from '@evefrontier/dapp-kit'
import { QueryClient } from '@tanstack/react-query'
import ReactDOM from 'react-dom/client'
import { ErrorBoundary } from 'react-error-boundary'
import App from './App'

import './styles.css'

const queryClient = new QueryClient()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <ErrorBoundary
    fallback={
      <p style={{ padding: 16 }}>Something broke. See the developer console.</p>
    }
  >
    <EveFrontierProvider autoConnect queryClient={queryClient}>
      <App />
    </EveFrontierProvider>
  </ErrorBoundary>,
)

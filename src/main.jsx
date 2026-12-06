import React from 'react'
import ReactDOM from 'react-dom/client'
import { analytics } from '@heycatch/sdk'
import App from './App.jsx'
import { isRecoveryLink } from './lib/supabase.js'

// HeyCatch analytics. Text and element attributes are masked because the app
// shows children's names, phone numbers and message text on screen.
if (!isRecoveryLink) {
  analytics.init({
    projectKey: 'hck_pk_ZzKUJUSLBhs6lLEyrB9WCHcDu0h-UjXQ',
    maskAllText: true,
    maskAllElementAttributes: true,
    install: { framework: 'vite-react', frameworkVersion: '18', agent: 'other' },
  })
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <App />
)

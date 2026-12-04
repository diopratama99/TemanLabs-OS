import { Component, type ReactNode } from 'react'
import { showStartupFailure } from '../lib/startupFailure'

/**
 * Around the whole page: if drawing the desktop crashes (outside a window, which has its own), the
 * page shows the error with Reload and a way to reset this browser's settings, instead of going blank.
 */
export class RootErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error) {
    console.error('TemanLabsOS crashed:', error)
    showStartupFailure(error, 'crash')
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

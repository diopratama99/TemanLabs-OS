import { moveIfOldPort, pickUpSettings } from './lib/movePort'
import { showStartupFailure } from './lib/startupFailure'

// Settings brought from the server's old port go back first: the desktop reads them as it loads.
// Opened at an old port, the page moves on to the new one while the desktop loads.
// If the desktop's script doesn't arrive, or fails as it starts, the page says so instead of
// staying an empty background.
void pickUpSettings().then(() => {
  import('./boot').catch((error: unknown) => {
    const notLoaded = /dynamically imported module|module script failed|Unable to preload|Failed to fetch/i.test(String(error))
    showStartupFailure(error, notLoaded ? 'load' : 'crash')
  })
  void moveIfOldPort()
})

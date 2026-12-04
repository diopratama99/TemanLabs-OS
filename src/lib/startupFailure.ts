// When the desktop can't start (its script didn't load, or it crashed while drawing), the page says
// so, with what went wrong, instead of staying an empty background. Plain DOM and no imports: it
// has to work when nothing else did.

const SETTINGS_KEY = 'temanlabs.settings'

function indonesian() {
  try {
    const lang = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}').language
    if (lang) return lang === 'id'
  } catch {
    // Unreadable settings: go by the browser.
  }
  return navigator.language.toLowerCase().startsWith('id')
}

export function showStartupFailure(error: unknown, kind: 'load' | 'crash') {
  if (document.getElementById('startup-failure')) return
  const id = indonesian()
  const t = {
    title: kind === 'load' ? (id ? 'TemanLabsOS tidak termuat' : 'TemanLabsOS didn’t load') : id ? 'TemanLabsOS gagal dibuka' : 'TemanLabsOS couldn’t open',
    note:
      kind === 'load'
        ? id
          ? 'Bagian halaman ini tidak sampai ke browser. Koneksinya mungkin terputus atau terlalu lambat; coba muat ulang.'
          : 'Part of the page didn’t reach this browser. The connection may have dropped or been too slow; try reloading.'
        : id
          ? 'Kalau muat ulang tidak membantu, setel ulang setelan di browser ini (tema, Dock, widget). Data di server tidak tersentuh.'
          : 'If reloading doesn’t help, reset this browser’s settings (theme, Dock, widgets). Nothing on the server is touched.',
    reload: id ? 'Muat Ulang' : 'Reload',
    reset: id ? 'Setel Ulang Setelan Browser Ini' : 'Reset This Browser’s Settings',
  }
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)

  const box = document.createElement('div')
  box.id = 'startup-failure'
  box.setAttribute('role', 'alert')
  box.style.cssText =
    'position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:24px;' +
    'background:#1a2350;color:#fff;font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:center'
  const title = document.createElement('strong')
  title.textContent = t.title
  title.style.fontSize = '19px'
  const note = document.createElement('p')
  note.textContent = t.note
  note.style.cssText = 'margin:0;max-width:420px;color:rgba(255,255,255,.78)'
  const code = document.createElement('code')
  code.textContent = message
  code.style.cssText =
    'max-width:min(560px,100%);max-height:30vh;overflow:auto;padding:10px 12px;border-radius:10px;background:rgba(0,0,0,.3);font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word;text-align:left'
  const buttons = document.createElement('div')
  buttons.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;justify-content:center'
  const button = (label: string, primary: boolean, onClick: () => void) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.style.cssText = `min-height:44px;padding:0 18px;border:0;border-radius:12px;font:inherit;font-weight:600;color:#fff;cursor:pointer;background:${primary ? '#0a84ff' : 'rgba(255,255,255,.16)'}`
    b.addEventListener('click', onClick)
    buttons.append(b)
  }
  button(t.reload, true, () => location.reload())
  if (kind === 'crash') {
    button(t.reset, false, () => {
      try {
        localStorage.clear()
        sessionStorage.clear()
      } catch {
        // Storage blocked: reloading is all there is.
      }
      location.reload()
    })
  }
  box.append(title, note, code, buttons)
  document.body.append(box)
}

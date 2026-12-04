import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowDownToLine,
  ArrowRightLeft,
  Box,
  CircleCheck,
  ExternalLink,
  FileCode,
  LoaderCircle,
  Minus,
  MoreHorizontal,
  Plus,
  ScrollText,
  TriangleAlert,
  Undo2,
  X,
} from 'lucide-react'
import { api } from '../api'
import type { ContainerInfo, Job, K8sMovedApp, K8sMoveNote, K8sMovePlan } from '../api/types'
import { useContextMenu } from '../lib/contextMenu'
import { tr } from '../lib/i18n'

const MOVE_JOB = 'k8s-move'
const POLL_MS = 3000
// Kubernetes' own namespace for apps moved from Docker (server/k8smove.go).
export const MOVED_NAMESPACE = 'apps'

const note = (n: K8sMoveNote) => tr(n.text, ...(n.args ?? []))

interface Props {
  /** A container to move, asked for from elsewhere (System Monitor's Containers). */
  request: string | null
  onRequestDone: () => void
  onScale: (name: string, replicas: number) => Promise<unknown>
  onView: (v: 'logs' | 'yaml', kind: string, name: string, ns: string) => Promise<void>
  onShowPods: () => void
  /** Moved apps, for the rest of the window (removing k3s waits until they're back). */
  onMoved: (list: K8sMovedApp[]) => void
}

/**
 * Apps: Docker containers moved to Kubernetes, and the containers that could be. A move copies the
 * image into k3s, makes a Deployment and a Service on the same port, and stops (keeps) the
 * Docker container, so it can move back.
 */
export function K8sApps({ request, onRequestDone, onScale, onView, onShowPods, onMoved }: Props) {
  const [moved, setMoved] = useState<K8sMovedApp[] | null>(null)
  const [containers, setContainers] = useState<ContainerInfo[] | null>(null)
  const [moving, setMoving] = useState<string | null>(null)
  const [job, setJob] = useState<Job | null>(null)
  const [jobOpen, setJobOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { show } = useContextMenu()
  const logRef = useRef<HTMLPreElement>(null)
  const jobRef = useRef<HTMLDivElement>(null)

  const refresh = useCallback(async () => {
    const [m, c] = await Promise.allSettled([api.k8sMoved(), api.listContainers()])
    if (m.status === 'fulfilled') {
      setMoved(m.value)
      onMoved(m.value)
    }
    if (c.status === 'fulfilled') setContainers(c.value)
  }, [onMoved])
  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), POLL_MS)
    return () => clearInterval(timer)
  }, [refresh])

  // A move, a move back or an update: one at a time, its log shown until dismissed.
  useEffect(() => {
    api.job(MOVE_JOB).then(j => {
      if (j.running) {
        setJob(j)
        setJobOpen(true)
      }
    }, () => {})
  }, [])
  useEffect(() => {
    if (!job?.running) return
    const timer = setInterval(async () => {
      const next = await api.job(MOVE_JOB).catch(() => null)
      if (!next) return
      setJob(next)
      if (!next.running) void refresh()
    }, 1000)
    return () => clearInterval(timer)
  }, [job?.running, refresh])
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [job?.log.length])
  // A move started from far down the list: its progress comes into view.
  useEffect(() => {
    if (jobOpen) jobRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [jobOpen, job?.started])

  useEffect(() => {
    if (request) {
      setMoving(request)
      onRequestDone()
    }
  }, [request, onRequestDone])

  const start = async (run: () => Promise<void>) => {
    setError(null)
    try {
      await run()
      setJob(await api.job(MOVE_JOB))
      setJobOpen(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const scale = async (a: K8sMovedApp, replicas: number) => {
    setBusy(a.name)
    try {
      await onScale(a.name, replicas)
      await refresh()
    } finally {
      setBusy(null)
    }
  }

  const showLogs = async (a: K8sMovedApp) => {
    const res = await api.k8sResources(MOVED_NAMESPACE).catch(() => null)
    const pod = res?.pods.find(p => p.name.startsWith(`${a.name}-`) && p.status === 'Running') ?? res?.pods.find(p => p.name.startsWith(`${a.name}-`))
    if (pod) await onView('logs', 'pod', pod.name, MOVED_NAMESPACE)
    else setError(tr('{0} has no copy running to show the logs of.', a.name))
  }

  const host = location.hostname
  const working = !!job?.running
  const movedNames = new Set((moved ?? []).map(m => m.container))
  const movable = (containers ?? [])
    .filter(c => !movedNames.has(c.name) && !c.name.startsWith('temanlabsos-'))
    .sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || a.name.localeCompare(b.name))

  return (
    <>
      {error && <p className="form-error k8s-error">{error}</p>}
      {job && jobOpen && (
        <div className="su-job k8s-move-job" ref={jobRef}>
          <div className="su-job-head">
            {job.running ? <LoaderCircle size={14} className="spin" /> : job.exit === 0 ? <CircleCheck size={14} className="is-ok" /> : <TriangleAlert size={14} className="is-bad" />}
            <strong>{jobTitle(job.title)}</strong>
            <small>{job.running ? tr('Working…') : job.exit === 0 ? tr('Done') : tr('Failed')}</small>
            {!job.running && (
              <button className="icon-btn" onClick={() => setJobOpen(false)} aria-label={tr('Close')} title={tr('Close')}>
                <X size={13} />
              </button>
            )}
          </div>
          <pre className="su-log" ref={logRef}>
            {job.log.join('\n') || '…'}
          </pre>
        </div>
      )}

      <h4 className="du-heading">{tr('On Kubernetes')}</h4>
      <div className="group k8s-list k8s-apps-list">
        {moved === null && <p className="sh-empty">{tr('Loading…')}</p>}
        {moved?.length === 0 && (
          <div className="k8s-moved-empty">
            <ArrowRightLeft size={22} />
            <p>
              {tr('Move a Docker container below to Kubernetes. It keeps its address and port, runs as several copies so one can fail without the app going down, takes new builds a copy at a time without stopping, and starts again by itself when it crashes. The Docker container is kept, to move back to.')}
            </p>
          </div>
        )}
        {moved?.map(a => {
          const port = a.ports[0]
          return (
            <div key={a.name} className="k8s-moved">
              <div className="k8s-row">
                <span className="k8s-kind is-deployment">K8S</span>
                <span className="k8s-main">
                  <strong>{a.name}</strong>
                  <small>
                    {a.image}
                    {a.ports.length > 0 && ` · ${tr('port')} ${a.ports.join(', ')}`}
                    {a.container !== a.name && ` · ${tr('from {0}', a.container)}`}
                  </small>
                </span>
                {port && (
                  <a className="pill-btn" href={`http://${host}:${port}`} target="_blank" rel="noreferrer" title={tr('Open')}>
                    <ExternalLink size={11} /> {host}:{port}
                  </a>
                )}
                <span className="k8s-ready" title={tr('{0} of {1} copies ready', a.ready, a.desired)}>
                  <i>
                    <em className={a.ready >= a.desired ? 'is-ok' : 'is-wait'} style={{ width: `${a.desired ? (a.ready / a.desired) * 100 : 0}%` }} />
                  </i>
                  {a.ready}/{a.desired}
                </span>
                <span className="k8s-stepper" title={a.stateful ? tr('It writes to a folder, so it runs as one copy.') : tr('Copies')}>
                  <button onClick={() => void scale(a, a.desired - 1)} disabled={a.stateful || busy === a.name || a.desired <= 1 || working} aria-label={tr('Fewer copies')}>
                    <Minus size={12} />
                  </button>
                  <b>{a.desired}</b>
                  <button onClick={() => void scale(a, a.desired + 1)} disabled={a.stateful || busy === a.name || a.desired >= 10 || working} aria-label={tr('More copies')}>
                    <Plus size={12} />
                  </button>
                </span>
                <button
                  className="icon-btn k8s-update-btn"
                  onClick={() => void start(() => api.k8sMoveUpdate(a.name))}
                  disabled={working}
                  title={tr('Update from Docker: take the new build of {0} and replace the copies one at a time', a.image)}
                  aria-label={tr('Update from Docker')}
                >
                  <ArrowDownToLine size={14} />
                </button>
                <button
                  className="icon-btn"
                  aria-label={tr('More')}
                  onClick={e => {
                    const r = e.currentTarget.getBoundingClientRect()
                    show({ x: r.right - 200, y: r.bottom + 4 }, [
                      { label: tr('Update from Docker'), icon: ArrowDownToLine, disabled: working, onSelect: () => void start(() => api.k8sMoveUpdate(a.name)) },
                      { label: tr('Show Logs'), icon: ScrollText, onSelect: () => void showLogs(a) },
                      { label: tr('Show Pods'), icon: Box, onSelect: onShowPods },
                      { label: tr('View YAML'), icon: FileCode, onSelect: () => void onView('yaml', 'deployment', a.name, MOVED_NAMESPACE) },
                      'separator',
                      {
                        label: tr('Move Back to Docker'),
                        icon: Undo2,
                        disabled: working || a.dockerState === 'missing',
                        confirm: tr('Click Again to Move Back'),
                        onSelect: () => void start(() => api.k8sMoveBack(a.name)),
                      },
                    ])
                  }}
                >
                  <MoreHorizontal size={14} />
                </button>
              </div>
              {a.dockerState === 'running' && (
                <p className="k8s-moved-warn">
                  <TriangleAlert size={12} /> {tr('The Docker container {0} is running again beside it (docker compose up?), and both want port {1}.', a.container, String(port ?? '—'))}{' '}
                  <button className="link-btn" onClick={() => void api.containerAction(a.container, 'stop').then(refresh)}>
                    {tr('Stop the Docker One')}
                  </button>
                </p>
              )}
              {a.dockerState === 'missing' && (
                <p className="k8s-moved-warn">
                  <TriangleAlert size={12} /> {tr('The Docker container {0} has been removed, so this app can’t move back to Docker.', a.container)}
                </p>
              )}
            </div>
          )
        })}
      </div>

      <h4 className="du-heading">{tr('Docker containers')}</h4>
      <div className="group k8s-list k8s-apps-list">
        {containers === null && <p className="sh-empty">{tr('Loading…')}</p>}
        {containers !== null && movable.length === 0 && <p className="sh-empty">{tr('No Docker containers to move.')}</p>}
        {movable.map(c => (
          <div key={c.id} className={`k8s-row ${c.state === 'running' ? '' : 'is-stopped'}`}>
            <span className="k8s-kind is-docker">Docker</span>
            <span className="k8s-main">
              <strong>{c.name}</strong>
              <small>
                {c.image}
                {c.ports.length > 0 && ` · ${tr('port')} ${[...new Set(c.ports.map(p => p.replace(/^.*:(\d+)→.*$/, '$1')))].join(', ')}`}
                {c.state !== 'running' && ` · ${c.status}`}
              </small>
            </span>
            <button className="btn" onClick={() => setMoving(c.name)} disabled={working} aria-label={tr('Move {0} to Kubernetes', c.name)}>
              <ArrowRightLeft size={13} /> <span className="k8s-move-label">{tr('Move…')}</span>
            </button>
          </div>
        ))}
      </div>

      {moving && (
        <MoveSheet
          container={moving}
          onClose={() => setMoving(null)}
          onMove={async replicas => {
            await api.k8sMove(moving, replicas)
            setMoving(null)
            setJob(await api.job(MOVE_JOB))
            setJobOpen(true)
          }}
        />
      )}
    </>
  )
}

// The job titles the server gives, in the window's language.
function jobTitle(title = '') {
  let m = /^Moving (.+) to Kubernetes$/.exec(title)
  if (m) return tr('Moving {0} to Kubernetes', m[1])
  m = /^Moving (.+) back to Docker$/.exec(title)
  if (m) return tr('Moving {0} back to Docker', m[1])
  m = /^Updating (.+) from Docker$/.exec(title)
  if (m) return tr('Updating {0} from Docker', m[1])
  return title
}

function MoveSheet({ container, onClose, onMove }: { container: string; onClose: () => void; onMove: (replicas: number) => Promise<void> }) {
  const [replicas, setReplicas] = useState(2)
  const [plan, setPlan] = useState<K8sMovePlan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    let alive = true
    api.k8sMovePlan(container, replicas).then(
      p => {
        if (!alive) return
        setPlan(p)
        setError(null)
      },
      (err: Error) => alive && setError(err.message),
    )
    return () => {
      alive = false
    }
  }, [container, replicas])

  const blocked = !!plan?.blockers.length
  const host = location.hostname
  return (
    <div className="sheet-backdrop" onPointerDown={e => e.target === e.currentTarget && !submitting && onClose()}>
      <form
        className="sheet sh-sheet ci k8s-move-sheet"
        onSubmit={e => {
          e.preventDefault()
          if (!plan || blocked) return
          setSubmitting(true)
          onMove(plan.replicas).catch((err: Error) => {
            setError(err.message)
            setSubmitting(false)
          })
        }}
      >
        <header className="ci-head">
          <strong>{tr('Move {0} to Kubernetes', container)}</strong>
        </header>
        <div className="ci-body">
          {!plan && !error && (
            <p className="sh-empty">
              <LoaderCircle size={13} className="spin" /> {tr('Reading the container…')}
            </p>
          )}
          {plan && blocked && (
            <div className="k8s-move-blocked">
              <TriangleAlert size={16} />
              <div>
                <strong>{tr('This container can’t be moved:')}</strong>
                <ul>
                  {plan.blockers.map((b, i) => (
                    <li key={i}>{note(b)}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          {plan && !blocked && (
            <>
              <dl className="k8s-move-facts">
                <dt>{tr('Image')}</dt>
                <dd>
                  <code>{plan.image}</code>
                  <small>{tr('copied from Docker into Kubernetes, nothing is downloaded')}</small>
                </dd>
                <dt>{tr('Address')}</dt>
                <dd>
                  {plan.ports.length === 0 ? (
                    <small>{tr('No published ports')}</small>
                  ) : (
                    <>
                      {plan.ports.map(p => (
                        <code key={`${p.host}/${p.protocol}`}>
                          {host}:{p.host}
                          {p.protocol !== 'TCP' && `/${p.protocol.toLowerCase()}`}
                        </code>
                      ))}
                      <small>{tr('stays the same')}</small>
                    </>
                  )}
                </dd>
                {plan.mounts.length > 0 && (
                  <>
                    <dt>{tr('Folders')}</dt>
                    <dd>
                      {plan.mounts.map(m => (
                        <code key={m.target}>
                          {m.kind === 'tmpfs' ? tr('memory') : m.source} → {m.target}
                          {m.readOnly && ` (${tr('read-only')})`}
                        </code>
                      ))}
                      <small>{tr('the same folders it uses now')}</small>
                    </dd>
                  </>
                )}
                {plan.env > 0 && (
                  <>
                    <dt>{tr('Settings')}</dt>
                    <dd>
                      <small>{tr('{0} environment variables, kept in a Kubernetes Secret', plan.env)}</small>
                    </dd>
                  </>
                )}
                <dt>{tr('Copies')}</dt>
                <dd>
                  <span className="k8s-stepper">
                    <button type="button" onClick={() => setReplicas(Math.max(1, plan.replicas - 1))} disabled={plan.stateful || plan.replicas <= 1} aria-label={tr('Fewer copies')}>
                      <Minus size={12} />
                    </button>
                    <b>{plan.replicas}</b>
                    <button type="button" onClick={() => setReplicas(Math.min(10, plan.replicas + 1))} disabled={plan.stateful || plan.replicas >= 10} aria-label={tr('More copies')}>
                      <Plus size={12} />
                    </button>
                  </span>
                  <small>
                    {plan.stateful
                      ? tr('It writes to a folder, so it runs as one copy: two would write over each other.')
                      : tr('Requests are spread over the copies, and one can stop without the app going down.')}
                  </small>
                </dd>
              </dl>
              {plan.warnings.length > 0 && (
                <ul className="k8s-move-warn">
                  {plan.warnings.map((w, i) => (
                    <li key={i}>
                      <TriangleAlert size={12} /> {note(w)}
                    </li>
                  ))}
                </ul>
              )}
              <p className="pane-note">
                {plan.running
                  ? tr('The Docker container is stopped, not removed: Move Back to Docker puts it back as it was. The app is away for a few seconds while Kubernetes takes over.')
                  : tr('The Docker container isn’t running; it starts on Kubernetes instead. Move Back to Docker puts it back as it was.')}
              </p>
              <details className="k8s-move-yaml">
                <summary>{tr('Show what Kubernetes gets (YAML)')}</summary>
                <pre>{plan.yaml}</pre>
              </details>
            </>
          )}
        </div>
        <footer className="ci-foot">
          <p className="form-error">{error}</p>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            {blocked ? tr('Close') : tr('Cancel')}
          </button>
          {!blocked && (
            <button className="btn btn-primary" disabled={!plan || submitting}>
              {submitting ? <LoaderCircle size={13} className="spin" /> : <ArrowRightLeft size={13} />} {tr('Move to Kubernetes')}
            </button>
          )}
        </footer>
      </form>
    </div>
  )
}

import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { Maximize2, Pause, Play, Volume2, VolumeX } from 'lucide-react'
import { formatTime } from '../lib/media'
import { tr } from '../lib/i18n'

// The controls fade out this long after the pointer stops moving over a playing video.
const HIDE_MS = 2200

interface Props {
  src: string
  poster?: string
  /** Opens the video in the Video Player (full controls, full screen, the folder as a playlist). */
  onOpen: () => void
}

/**
 * A video in a preview (Files' Gallery view), with TemanLabsOS's own controls rather than the
 * browser's: play, the position to drag, sound, and a way on to the Video Player. The controls sit
 * on the picture itself, sized to it, whatever its shape.
 */
export function PreviewVideo({ src, poster, onOpen }: Props) {
  const video = useRef<HTMLVideoElement>(null)
  const track = useRef<HTMLDivElement>(null)
  // Where the picture is drawn inside the stage, to lay the controls over it.
  const [box, setBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const [playing, setPlaying] = useState(false)
  const [started, setStarted] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [buffered, setBuffered] = useState(0)
  const [muted, setMuted] = useState(false)
  const [seeking, setSeeking] = useState(false)
  const [idle, setIdle] = useState(false)
  const [failed, setFailed] = useState(false)
  const idleTimer = useRef(0)

  const measure = useCallback(() => {
    const v = video.current
    if (v) setBox({ left: v.offsetLeft, top: v.offsetTop, width: v.offsetWidth, height: v.offsetHeight })
  }, [])
  useEffect(() => {
    const v = video.current
    if (!v) return
    const ro = new ResizeObserver(measure)
    ro.observe(v)
    if (v.parentElement) ro.observe(v.parentElement)
    return () => ro.disconnect()
  }, [measure])
  useEffect(() => () => clearTimeout(idleTimer.current), [])

  const wake = () => {
    setIdle(false)
    clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => setIdle(true), HIDE_MS)
  }
  const toggle = () => {
    const v = video.current
    if (!v) return
    if (v.paused) void v.play().catch(() => setFailed(true))
    else v.pause()
    wake()
  }

  const seekTo = (e: ReactPointerEvent) => {
    const v = video.current
    const r = track.current?.getBoundingClientRect()
    if (!v || !r || !duration) return
    const at = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * duration
    v.currentTime = at
    setTime(at)
  }

  const pct = (t: number) => `${duration ? Math.min(100, (t / duration) * 100) : 0}%`
  const shown = !playing || seeking || !idle

  return (
    <>
      <video
        ref={video}
        src={src}
        poster={poster}
        preload="metadata"
        playsInline
        onClick={toggle}
        onDoubleClick={onOpen}
        onPointerMove={wake}
        onLoadedMetadata={e => {
          setDuration(e.currentTarget.duration || 0)
          measure()
        }}
        onPlay={() => {
          setPlaying(true)
          setStarted(true)
          wake()
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={e => !seeking && setTime(e.currentTarget.currentTime)}
        onDurationChange={e => setDuration(e.currentTarget.duration || 0)}
        onProgress={e => {
          const b = e.currentTarget.buffered
          if (b.length) setBuffered(b.end(b.length - 1))
        }}
        onVolumeChange={e => setMuted(e.currentTarget.muted)}
        onError={() => setFailed(true)}
      />
      {box && failed && (
        <div className="pv is-failed" style={{ left: box.left, top: box.top, width: box.width, height: box.height } as CSSProperties}>
          <span>{tr('This browser can’t play this video.')}</span>
          <button className="pv-open" onClick={onOpen}>
            {tr('Open in Video Player')}
          </button>
        </div>
      )}
      {box && !failed && (
        <div
          className={`pv ${shown ? '' : 'is-idle'} ${box.width < 230 ? 'is-narrow' : ''}`}
          style={{ left: box.left, top: box.top, width: box.width, height: box.height } as CSSProperties}
          onPointerMove={wake}
        >
          {!playing && (
            <button className="pv-big" onClick={toggle} aria-label={tr('Play')} title={tr('Play')}>
              <Play size={22} fill="currentColor" />
            </button>
          )}
          {started && (
            <div className="pv-bar">
              <button className="pv-btn" onClick={toggle} aria-label={playing ? tr('Pause') : tr('Play')} title={playing ? tr('Pause') : tr('Play')}>
                {playing ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
              </button>
              <span className="pv-time">{formatTime(time)}</span>
              <div
                ref={track}
                className={`pv-track ${seeking ? 'is-seeking' : ''}`}
                role="slider"
                aria-label={tr('Playback position')}
                aria-valuemin={0}
                aria-valuemax={Math.round(duration)}
                aria-valuenow={Math.round(time)}
                aria-valuetext={`${formatTime(time)} / ${formatTime(duration)}`}
                onPointerDown={e => {
                  e.currentTarget.setPointerCapture(e.pointerId)
                  setSeeking(true)
                  seekTo(e)
                }}
                onPointerMove={e => seeking && seekTo(e)}
                onPointerUp={() => setSeeking(false)}
                onPointerCancel={() => setSeeking(false)}
              >
                <div className="pv-rail">
                  <div className="pv-buffered" style={{ width: pct(buffered) }} />
                  <div className="pv-played" style={{ width: pct(time) }} />
                </div>
                <div className="pv-thumb" style={{ left: pct(time) }} />
              </div>
              <span className="pv-time pv-total">{formatTime(duration)}</span>
              <button
                className="pv-btn"
                onClick={() => {
                  if (video.current) video.current.muted = !video.current.muted
                }}
                aria-label={muted ? tr('Unmute') : tr('Mute')}
                title={muted ? tr('Unmute') : tr('Mute')}
              >
                {muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
              </button>
              <button
                className="pv-btn"
                onClick={() => {
                  video.current?.pause()
                  onOpen()
                }}
                aria-label={tr('Open in Video Player')}
                title={tr('Open in Video Player')}
              >
                <Maximize2 size={13} />
              </button>
            </div>
          )}
        </div>
      )}
    </>
  )
}

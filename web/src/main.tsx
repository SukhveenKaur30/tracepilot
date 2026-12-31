import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

type Incident = {
  breachAt: number
  openedAt: number
  resolvedAt: number | null
  faultAt: number | null
  baselineMs: number | null
  openedMs: number
  peakMs: number
  recoveryMs: number | null
}
type Trace = {
  id: string
  url: string
  checkoutMs: number
  inventoryMs: number | null
  paymentsMs: number
}
type Dashboard = {
  incident: Incident | null
  p95Ms: number | null
  end: number
  window: number
  history: [number, number][]
  fault: { enabled: boolean; enabledAt: number | null } | null
  issues: string[]
  traces: Trace[]
  high: number
  low: number
  hold: number
}

const formatMs = (ms: number | null | undefined) => ms == null ? '—' : Math.round(ms) + ' ms'
const time = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString()

function LatencyChart({ data }: { data: Dashboard }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    function draw() {
      if (!canvas || !ctx) return
      const width = canvas.clientWidth
      const height = canvas.clientHeight
      if (width < 100 || height < 100) return
      const ratio = window.devicePixelRatio || 1
      canvas.width = width * ratio
      canvas.height = height * ratio
      ctx.scale(ratio, ratio)
      const left = 58
      const top = 13
      const right = width - 15
      const bottom = height - 30
      const start = data.end - data.window
      const max = Math.ceil(Math.max(data.high, ...data.history.map(([, ms]) => ms)) / 400) * 400
      const x = (at: number) => left + (at - start) / data.window * (right - left)
      const y = (ms: number) => bottom - ms / max * (bottom - top)
      ctx.font = '12px monospace'
      const incident = data.incident
      if (incident && (incident.resolvedAt ?? data.end) >= start) {
        const from = x(Math.max(incident.openedAt, start))
        const to = x(Math.min(data.end, incident.resolvedAt ?? data.end))
        ctx.fillStyle = 'rgba(255, 174, 105, 0.08)'
        ctx.fillRect(from, top, Math.max(0, to - from), bottom - top)
      }
      for (let i = 0; i <= 4; i++) {
        const ms = max * i / 4
        ctx.strokeStyle = '#2a353e'
        ctx.fillStyle = '#afbec9'
        ctx.beginPath()
        ctx.moveTo(left, y(ms))
        ctx.lineTo(right, y(ms))
        ctx.stroke()
        ctx.fillText(String(ms), 6, y(ms) + 4)
      }
      for (const [fraction, label] of [[0, '3 min ago'], [0.5, '90 sec ago'], [1, 'Now']] as const) {
        const xpos = left + fraction * (right - left)
        ctx.textAlign = fraction === 1 ? 'right' : fraction === 0 ? 'left' : 'center'
        ctx.fillText(label, xpos, height - 6)
      }
      ctx.strokeStyle = '#ffae69'
      ctx.setLineDash([5, 5])
      ctx.beginPath()
      ctx.moveTo(left, y(data.high))
      ctx.lineTo(right, y(data.high))
      ctx.stroke()
      ctx.setLineDash([])
      ctx.strokeStyle = '#78e1cf'
      ctx.lineWidth = 2
      ctx.beginPath()
      let previous: number | undefined
      for (const [at, ms] of data.history) {
        if (previous === undefined || at - previous > 3) ctx.moveTo(x(at), y(ms))
        else ctx.lineTo(x(at), y(ms))
        previous = at
      }
      ctx.stroke()
    }
    draw()
    const observer = new ResizeObserver(draw)
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [data])
  return <canvas ref={ref} role="img" aria-label={
    'Checkout p95 over the past three minutes. Current ' + formatMs(data.p95Ms) +
    '. Alert threshold ' + formatMs(data.high) + '.'
  } />
}

function App() {
  const [data, setData] = useState<Dashboard>()
  const [unavailable, setUnavailable] = useState(false)
  const [changing, setChanging] = useState(false)
  const [error, setError] = useState('')
  const [faultOverride, setFaultOverride] = useState<boolean>()
  const requestVersion = useRef(0)

  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      const version = requestVersion.current
      try {
        const response = await fetch('/api/dashboard', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
        if (!response.ok) throw new Error('Dashboard unavailable')
        const snapshot: Dashboard = await response.json()
        if (!stopped && version === requestVersion.current) {
          setData(snapshot)
          setUnavailable(false)
          setFaultOverride(undefined)
        }
      } catch {
        if (!stopped && version === requestVersion.current) setUnavailable(true)
      } finally {
        if (!stopped) timer = setTimeout(refresh, 2000)
      }
    }
    void refresh()
    return () => { stopped = true; clearTimeout(timer) }
  }, [])

  const fault = faultOverride ?? data?.fault?.enabled
  async function changeFault() {
    if (fault === undefined || changing) return
    requestVersion.current++
    setChanging(true)
    setError('')
    try {
      const response = await fetch('/api/fault', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !fault }),
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) throw new Error('Could not update Payments')
      const updated = await response.json() as { enabled: boolean }
      requestVersion.current++
      setFaultOverride(updated.enabled)
    } catch {
      setError('Could not change the Payments slowdown. Check the service and retry.')
    } finally {
      setChanging(false)
    }
  }

  const incident = data?.incident
  const status = unavailable || data?.p95Ms == null ? 'Telemetry unavailable'
    : incident && !incident.resolvedAt ? 'Incident active'
    : data.p95Ms > data.high ? 'Threshold exceeded'
    : incident ? 'Incident resolved' : 'Healthy'
  const detection = incident?.faultAt != null ? incident.openedAt - incident.faultAt : null

  return <main>
    <header>
      <div><h1>TracePilot</h1><p>Checkout incident investigation</p></div>
      <button onClick={() => void changeFault()} disabled={fault === undefined || changing || unavailable}>
        {changing ? 'Updating…' : fault ? 'Stop Payments slowdown' : 'Simulate Payments slowdown'}
      </button>
    </header>
    {unavailable && <p role="alert" className="notice">Dashboard unavailable. Showing the last received data if available.</p>}
    {error && <p role="alert" className="notice">{error}</p>}
    {data?.issues.map(issue => <p className="notice" key={issue}>{issue}</p>)}
    <section className="summary" aria-label="Current conditions">
      <div><span>Checkout p95</span><strong>{formatMs(data?.p95Ms)}</strong></div>
      <div><span>Monitoring</span><strong className={status === 'Incident active' ? 'warning' : ''}>{data || unavailable ? status : 'Connecting…'}</strong></div>
      <div><span>Payments slowdown</span><strong>{fault === undefined ? 'Unknown' : fault ? 'On' : 'Off'}</strong></div>
    </section>
    <section className="panel">
      <h2>Checkout latency</h2>
      {data && <>
        <p className="legend">p95 in milliseconds · Alert above {data.high} ms for {data.hold}s · Recovery below {data.low} ms for {data.hold}s</p>
        <LatencyChart data={data} />
      </>}
    </section>
    <div className="columns">
      <section className="panel">
        <h2>Incident timeline</h2>
        {incident ? <>
          <ol>
            {incident.faultAt != null && <li><time>{time(incident.faultAt)}</time> Payments slowdown enabled</li>}
            <li><time>{time(incident.breachAt)}</time> Alert threshold exceeded</li>
            <li><time>{time(incident.openedAt)}</time> Incident opened at {formatMs(incident.openedMs)}</li>
            {incident.resolvedAt && <li><time>{time(incident.resolvedAt)}</time> Recovered at {formatMs(incident.recoveryMs)}</li>}
          </ol>
          <dl>
            <div><dt>Baseline p95</dt><dd>{formatMs(incident.baselineMs)}</dd></div>
            <div><dt>Peak p95</dt><dd>{formatMs(incident.peakMs)}</dd></div>
            <div><dt>Time to detection</dt><dd>{detection === null ? '—' : detection + ' s'}</dd></div>
          </dl>
        </> : <p>No incident recorded yet.</p>}
      </section>
      <section className="panel">
        <h2>Slow checkout traces</h2>
        {data?.traces.length ? <ul className="traces">{data.traces.map(trace => <li key={trace.id}>
          <a href={trace.url} target="_blank" rel="noreferrer">Open trace {trace.id.slice(0, 8)} in Jaeger</a>
          <span>Checkout {formatMs(trace.checkoutMs)} · Inventory {formatMs(trace.inventoryMs)} · <b className={trace.paymentsMs >= 350 ? 'warning' : undefined}>Payments {formatMs(trace.paymentsMs)}</b></span>
        </li>)}</ul> : <p>{incident ? 'Waiting for matching traces in Jaeger.' : 'Traces appear when an incident is detected.'}</p>}
      </section>
    </div>
  </main>
}

createRoot(document.getElementById('root')!).render(<App />)

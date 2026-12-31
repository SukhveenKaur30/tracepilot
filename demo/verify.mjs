import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'

const base = process.env.TRACEPILOT_URL ?? 'http://localhost:8080'
const pause = 1500

async function request(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(url + ' returned HTTP ' + response.status)
  return response
}

async function toggle(enabled) {
  const response = await request(base + '/api/fault', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  return response.json()
}

async function waitFor(description, predicate) {
  const deadline = Date.now() + 90000
  let lastError
  do {
    try {
      const data = await (await request(base + '/api/dashboard')).json()
      if (predicate(data)) return data
    } catch (error) {
      lastError = error
    }
    await sleep(pause)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + description, { cause: lastError })
}

const page = await request(base)
const html = await page.text()
assert.match(html, /<title>TracePilot<\/title>/)
const script = html.match(/<script[^>]+src="([^"]+)"/)?.[1]
assert.ok(script, 'Dashboard HTML should reference the production JavaScript bundle')
const bundle = await request(new URL(script, base))
assert.match(bundle.headers.get('content-type') ?? '', /javascript/)
await toggle(false)
const baseline = await waitFor('a healthy baseline', d =>
  d.p95Ms != null && d.p95Ms < d.low && (!d.incident || d.incident.resolvedAt),
)
let active
let recovered
try {
  const fault = await toggle(true)
  assert.equal(fault.enabled, true)
  active = await waitFor('a new incident with trace evidence', d =>
    d.incident && d.incident.faultAt === fault.enabledAt &&
      !d.incident.resolvedAt && d.traces.some(t => t.paymentsMs >= 950),
  )
  assert.ok(active.history.some(([, ms]) => ms > active.high))
  const trace = active.traces.find(t => t.paymentsMs >= 950)
  await request(trace.url)
  const queryUrl = new URL('/api/traces/' + trace.id, trace.url)
  const evidence = await (await request(queryUrl)).json()
  assert.equal(evidence.data[0].traceID, trace.id)
  assert.ok(trace.inventoryMs != null && trace.paymentsMs > trace.inventoryMs)
} finally {
  await toggle(false)
}
recovered = await waitFor('incident recovery', d =>
  d.incident?.openedAt === active.incident.openedAt && d.incident.resolvedAt &&
  d.p95Ms != null && d.p95Ms < d.low,
)
console.log(JSON.stringify({
  baselineP95Ms: baseline.p95Ms,
  incidentP95Ms: active.incident.openedMs,
  peakP95Ms: recovered.incident.peakMs,
  detectionSeconds: active.incident.openedAt - active.incident.faultAt,
  recoveryP95Ms: recovered.incident.recoveryMs,
}, null, 2))

import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

const service = process.env.SERVICE
if (!['checkout', 'inventory', 'payments'].includes(service)) throw new Error('Invalid SERVICE')
const otlpUrl = process.env.OTLP_URL ?? 'http://localhost:4318/v1/traces'
const dependencies = {
  inventory: process.env.INVENTORY_URL ?? 'http://inventory:8080',
  payments: process.env.PAYMENTS_URL ?? 'http://payments:8080',
}
const endpoints = { checkout: '/checkout', inventory: '/reserve', payments: '/charge' }
const buckets = [0.025, 0.05, 0.1, 0.2, 0.35, 0.5, 0.75, 1, 1.5, 2, 4, Infinity]
const counts = buckets.map(() => 0)
let total = 0
let sum = 0
let enabled = false
let enabledAt = null
let exportsInFlight = 0

function metrics() {
  const name = 'checkout_duration_seconds'
  return [
    '# TYPE ' + name + ' histogram',
    ...buckets.map((limit, i) => name + '_bucket{le="' +
      (limit === Infinity ? '+Inf' : limit) + '"} ' + counts[i]),
    name + '_sum ' + sum,
    name + '_count ' + total,
  ].join('\n') + '\n'
}

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

function nanos() {
  return BigInt(Date.now()) * 1_000_000n
}

async function exportSpan(span) {
  // Keep a slow or unavailable collector from accumulating unbounded work.
  if (exportsInFlight >= 32) return
  exportsInFlight++
  try {
    const response = await fetch(otlpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(1500),
      body: JSON.stringify({
        resourceSpans: [{
          resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
          scopeSpans: [{ scope: { name: 'tracepilot.demo' }, spans: [span] }],
        }],
      }),
    })
    const result = await response.json()
    if (!response.ok || Number(result.partialSuccess?.rejectedSpans) > 0) {
      throw new Error('Collector rejected span (' + response.status + ')')
    }
  } catch (error) {
    console.error('Trace export failed:', error.message)
  } finally {
    exportsInFlight--
  }
}

async function callDependency(name, traceparent) {
  try {
    const response = await fetch(dependencies[name] + endpoints[name], {
      method: 'POST',
      headers: { traceparent },
      signal: AbortSignal.timeout(2500),
    })
    await response.arrayBuffer()
    if (!response.ok) throw new Error('HTTP ' + response.status)
  } catch (error) {
    throw new Error(name + ' request failed: ' + error.message)
  }
}

async function handle(req, res) {
  if (req.method === 'GET' && req.url === '/health') return reply(res, 200, { service })
  if (service === 'checkout' && req.method === 'GET' && req.url === '/metrics') {
    return res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' }).end(metrics())
  }
  if (service === 'payments' && req.url === '/fault' && req.method === 'GET') {
    return reply(res, 200, { enabled, enabledAt })
  }
  if (service === 'payments' && req.method === 'PUT' &&
      ['/fault/on', '/fault/off'].includes(req.url)) {
    const next = req.url === '/fault/on'
    if (next !== enabled) {
      enabled = next
      enabledAt = enabled ? Math.floor(Date.now() / 1000) : null
    }
    return reply(res, 200, { enabled, enabledAt })
  }
  if (req.method !== 'POST' || req.url !== endpoints[service]) {
    return reply(res, 404, { error: 'Route not found' })
  }

  const incoming = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(
    req.headers.traceparent ?? '',
  )
  const parent = incoming && !/^0+$/.test(incoming[1]) && !/^0+$/.test(incoming[2])
    ? incoming : null
  const traceId = parent?.[1] ?? randomBytes(16).toString('hex')
  const spanId = randomBytes(8).toString('hex')
  const start = nanos()
  const timer = performance.now()
  let status = 200
  let body = { service, traceId }
  try {
    if (service === 'checkout') {
      const traceparent = '00-' + traceId + '-' + spanId + '-01'
      await callDependency('inventory', traceparent)
      await callDependency('payments', traceparent)
    } else {
      await sleep(service === 'payments' && enabled ? 1000 : 20)
    }
  } catch (error) {
    status = 502
    body = { service, traceId, error: error.message }
  }
  const duration = (performance.now() - timer) / 1000
  if (service === 'checkout') {
    total++
    sum += duration
    buckets.forEach((limit, i) => { if (duration <= limit) counts[i]++ })
  }
  void exportSpan({
    traceId,
    spanId,
    ...(parent && { parentSpanId: parent[2] }),
    name: 'POST ' + req.url,
    kind: 2,
    startTimeUnixNano: start.toString(),
    endTimeUnixNano: (start + BigInt(Math.round(duration * 1e9))).toString(),
    attributes: [{ key: 'http.response.status_code', value: { intValue: String(status) } }],
    status: status >= 500 ? { code: 2, message: body.error } : { code: 0 },
  })
  reply(res, status, body)
}

const server = createServer((req, res) => {
  handle(req, res).catch(error => {
    console.error(error)
    if (!res.headersSent) reply(res, 500, { error: 'Internal service error' })
    else res.destroy()
  })
})
server.listen(Number(process.env.PORT ?? 8080), process.env.HOST ?? '0.0.0.0', () => {
  console.log(server.address().port)
})

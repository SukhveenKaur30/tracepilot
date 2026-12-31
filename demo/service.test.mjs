import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

async function startService(testContext, service, extra) {
  const child = spawn(process.execPath, ['service.mjs'], {
    cwd: import.meta.dirname,
    env: { ...process.env, ...extra, SERVICE: service, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  testContext.after(() => child.kill())
  const [chunk] = await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(([code]) => { throw new Error(service + ' exited: ' + code) }),
  ])
  const base = 'http://127.0.0.1:' + Number(String(chunk).trim())
  assert.ok((await fetch(base + '/health')).ok)
  return base
}

test('checkout propagates trace context, reports latency and recovers', { timeout: 15000 }, async t => {
  const spans = []
  const collector = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const [{ resource, scopeSpans }] = JSON.parse(Buffer.concat(chunks)).resourceSpans
    spans.push({ service: resource.attributes[0].value.stringValue, ...scopeSpans[0].spans[0] })
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
  })
  collector.listen(0, '127.0.0.1')
  t.after(() => collector.close())
  await once(collector, 'listening')
  const OTLP_URL = 'http://127.0.0.1:' + collector.address().port + '/v1/traces'
  const [inventory, payments] = await Promise.all([
    startService(t, 'inventory', { OTLP_URL }),
    startService(t, 'payments', { OTLP_URL }),
  ])
  const checkout = await startService(t, 'checkout', {
    OTLP_URL, INVENTORY_URL: inventory, PAYMENTS_URL: payments,
  })
  async function request() {
    const result = await fetch(checkout + '/checkout', { method: 'POST' })
    assert.equal(result.status, 200)
    return (await result.json()).traceId
  }
  async function toggle(mode) {
    const response = await fetch(payments + '/fault/' + mode, { method: 'PUT' })
    assert.equal(response.status, 200)
    return response.json()
  }

  const baseline = await request()
  const fault = await toggle('on')
  assert.equal(fault.enabled, true)
  assert.equal(typeof fault.enabledAt, 'number')
  assert.deepEqual(await toggle('on'), fault)
  const slowed = await request()
  assert.deepEqual(await toggle('off'), { enabled: false, enabledAt: null })
  const recovered = await request()

  for (let i = 0; spans.length < 9 && i < 50; i++) await sleep(50)
  function paymentDuration(traceId) {
    const trace = spans.filter(span => span.traceId === traceId)
    assert.deepEqual(trace.map(span => span.service).sort(), ['checkout', 'inventory', 'payments'])
    const root = trace.find(span => span.service === 'checkout')
    for (const child of trace.filter(span => span !== root)) {
      assert.equal(child.parentSpanId, root.spanId)
    }
    const payment = trace.find(span => span.service === 'payments')
    return Number(BigInt(payment.endTimeUnixNano) - BigInt(payment.startTimeUnixNano)) / 1e6
  }
  const durations = [baseline, slowed, recovered].map(paymentDuration)
  assert.ok(durations[1] >= 950)
  assert.ok(durations[0] < 350 && durations[2] < 350)
  const metrics = await (await fetch(checkout + '/metrics')).text()
  assert.match(metrics, /checkout_duration_seconds_count 3/)
  assert.match(metrics, /checkout_duration_seconds_bucket\{le="0.5"\} 2/)
  t.diagnostic('Payments span durations (ms), baseline / slowdown / recovery: ' +
    durations.map(value => value.toFixed(1)).join(' / '))
})

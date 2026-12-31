# TracePilot

TracePilot investigates a reproducible checkout slowdown. Prometheus detects a sustained rise in checkout latency. TracePilot links the incident to distributed traces so you can inspect how much time Checkout spent in Payments and verify recovery.

## Run locally

Start Docker Desktop with its Linux engine running, then run this command from the project folder.

```sh
docker compose up --build -d
```

Open [TracePilot](http://localhost:8080). [Jaeger](http://localhost:16686) is available on the same machine. No API keys are required. Stop the stack with `docker compose down`.

## Reproduce an incident

1. Wait for a healthy checkout p95. The traffic generator sends two synthetic checkouts per second.
2. Select **Simulate Payments slowdown**. Payments takes about one second per request while the fault is active.
3. Wait for **Incident active**. Open one of the slow checkout traces in Jaeger and compare the Payments and Inventory spans.
4. Select **Stop Payments slowdown** and watch the incident resolve. The trailing latency window needs time to clear.

TracePilot estimates checkout p95 from a Prometheus histogram over the trailing 12 seconds. The API samples every two seconds. An incident opens after p95 remains above 350 ms for eight seconds and resolves after p95 stays below 200 ms for eight seconds. Missing samples interrupt the hold window. The timeline reports the last healthy p95 before the breach, p95 at detection, peak p95, and p95 at recovery.

## Architecture

```text
Synthetic traffic → Checkout → Inventory
                             → Payments (slowdown toggle)
                        │
             /metrics   └── OpenTelemetry spans from all three services → Jaeger
                 ↓
             Prometheus ──→ Rust / Axum ←── Jaeger trace queries
                                 │     └── Payments fault control
                                 ↓
                         React / TypeScript
```

The three small Node.js services use W3C trace context and send OTLP JSON to Jaeger. The Axum app serves the compiled frontend and polls Prometheus independently of browser activity. The dashboard displays the latest detected incident. The incident state and Jaeger trace store are in memory and reset when their containers restart. The public ports are bound to loopback for this local synthetic demo.

## Verify

```sh
docker compose config --quiet
node --test demo/service.test.mjs
cargo test --locked
node demo/verify.mjs
```

The Docker image build runs the Rust tests and builds the typed React frontend. Run the last command against an idle, running stack. It checks the dashboard route, baseline, detection, Prometheus history, Jaeger trace retrieval, and recovery. It prints measured checkout p95 values and elapsed time from fault activation to detection.

## Observed results

The full-stack verifier passed on Windows using the native Axum, Prometheus, and Jaeger executables and the production React build. It retrieved an actual Jaeger trace from the active incident, verified that Payments took longer than Inventory, and confirmed that the same incident resolved.

| Full-stack measurement | Observed |
| --- | ---: |
| Checkout p95 before the fault | 97.5 ms |
| Checkout p95 at detection | 1,475 ms |
| Checkout p95 at recovery | 97.5 ms |
| Time from fault activation to detection | 13 s |

Both Rust tests, the three-service trace propagation test, the frontend build, and the Prometheus and Compose configuration checks passed. The Docker image build and container startup still need a machine with a running Docker Linux engine. The incident was exercised with native processes on this machine because WSL and the Docker Linux engine were unavailable.

## Resume bullet

Built TracePilot, a Rust and React incident investigation tool that correlated Prometheus latency breaches with OpenTelemetry traces to identify a downstream Payments bottleneck and track recovery.

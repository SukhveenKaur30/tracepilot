mod incident;

use axum::{
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    routing::{get, put},
    Json, Router,
};
use incident::{Incident, Monitor, HIGH, HOLD, LOW};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tower_http::services::ServeDir;

const QUERY: &str = r#"histogram_quantile(0.95, sum by (le) (rate(checkout_duration_seconds_bucket[12s]))) and on() (sum(up{job="checkout"}) == 1)"#;
const WINDOW: u64 = 180;

#[derive(Clone)]
struct App {
    http: reqwest::Client,
    prom: String,
    jaeger: String,
    jaeger_public: String,
    payments: String,
    monitor: Arc<Mutex<Monitor>>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn p95(pair: &Value) -> Option<f64> {
    let ms = pair[1].as_str()?.parse::<f64>().ok()? * 1000.0;
    (ms.is_finite() && ms >= 0.0).then_some(ms)
}

impl App {
    async fn get(&self, url: String, query: &[(&str, &str)]) -> reqwest::Result<Value> {
        self.http
            .get(url)
            .query(query)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await
    }

    async fn fault(&self) -> reqwest::Result<Value> {
        self.get(format!("{}/fault", self.payments), &[]).await
    }

    async fn history(&self, end: u64) -> reqwest::Result<Vec<(f64, f64)>> {
        let data = self
            .get(
                format!("{}/api/v1/query_range", self.prom),
                &[
                    ("query", QUERY),
                    ("start", &end.saturating_sub(WINDOW).to_string()),
                    ("end", &end.to_string()),
                    ("step", "2"),
                ],
            )
            .await?;
        Ok(data["data"]["result"][0]["values"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|pair| Some((pair[0].as_f64()?, p95(pair)?)))
            .collect())
    }

    async fn traces(&self, incident: Option<&Incident>, now: u64) -> reqwest::Result<Vec<Value>> {
        let Some(incident) = incident else {
            return Ok(Vec::new());
        };
        let results = self
            .get(
                format!("{}/api/traces", self.jaeger),
                &[
                    ("service", "checkout"),
                    ("minDuration", "350ms"),
                    (
                        "start",
                        &(incident.breach_at.saturating_sub(12) * 1_000_000).to_string(),
                    ),
                    (
                        "end",
                        &((incident.resolved_at.unwrap_or(now) + 1) * 1_000_000).to_string(),
                    ),
                    ("limit", "20"),
                ],
            )
            .await?;
        let mut traces: Vec<_> = results["data"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|trace| self.trace_summary(trace))
            .collect();
        traces.sort_by(|a, b| {
            b["checkoutMs"]
                .as_f64()
                .unwrap_or_default()
                .total_cmp(&a["checkoutMs"].as_f64().unwrap_or_default())
        });
        traces.truncate(5);
        Ok(traces)
    }

    fn trace_summary(&self, trace: &Value) -> Option<Value> {
        let id = trace["traceID"].as_str()?;
        if id.len() != 32 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let spans = trace["spans"].as_array()?;
        let duration = |service: &str| {
            let span = spans.iter().find(|span| {
                span["processID"]
                    .as_str()
                    .and_then(|id| trace["processes"][id]["serviceName"].as_str())
                    == Some(service)
            })?;
            Some(span["duration"].as_f64()? / 1000.0)
        };
        Some(json!({
            "id": id, "url": format!("{}/trace/{id}", self.jaeger_public),
            "checkoutMs": duration("checkout")?, "inventoryMs": duration("inventory"),
            "paymentsMs": duration("payments")?,
        }))
    }
}

async fn sample(app: &App) {
    let (metrics, fault) = tokio::join!(
        app.get(format!("{}/api/v1/query", app.prom), &[("query", QUERY)]),
        app.fault(),
    );
    let reading = match metrics {
        Ok(data) => p95(&data["data"]["result"][0]["value"]),
        Err(error) => {
            eprintln!("Prometheus: {error}");
            None
        }
    };
    let fault_at = fault.ok().and_then(|value| value["enabledAt"].as_u64());
    app.monitor
        .lock()
        .unwrap()
        .observe(now(), reading, fault_at);
}

async fn dashboard(State(app): State<App>) -> Json<Value> {
    let end = now();
    let (incident, current, observed) = {
        let monitor = app.monitor.lock().unwrap();
        (
            monitor.incident.clone(),
            monitor.current,
            monitor.sampled_at,
        )
    };
    let (history, fault, traces) = tokio::join!(
        app.history(end),
        app.fault(),
        app.traces(incident.as_ref(), end)
    );
    let mut issues = Vec::new();
    if current.is_none() {
        issues.push("Waiting for checkout telemetry");
    }
    if history.is_err() {
        issues.push("Latency history unavailable");
    }
    if fault.is_err() {
        issues.push("Payments fault control unavailable");
    }
    if traces.is_err() {
        issues.push("Jaeger traces unavailable");
    }
    Json(json!({
        "incident": incident, "p95Ms": current, "observedAt": observed,
        "end": end, "window": WINDOW, "history": history.unwrap_or_default(),
        "fault": fault.ok(), "traces": traces.unwrap_or_default(), "issues": issues,
        "high": HIGH, "low": LOW, "hold": HOLD,
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FaultChange {
    enabled: bool,
}

async fn change_fault(
    State(app): State<App>,
    Json(change): Json<FaultChange>,
) -> Result<Json<Value>, (StatusCode, &'static str)> {
    let mode = if change.enabled { "on" } else { "off" };
    let result: reqwest::Result<Value> = async {
        app.http
            .put(format!("{}/fault/{mode}", app.payments))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await
    }
    .await;
    result.map(Json).map_err(|error| {
        eprintln!("Payments: {error}");
        (
            StatusCode::BAD_GATEWAY,
            "Payments fault control unavailable",
        )
    })
}

fn endpoint(name: &str, default: &str) -> String {
    env::var(name)
        .unwrap_or_else(|_| default.into())
        .trim_end_matches('/')
        .to_owned()
}

#[tokio::main]
async fn main() {
    let app = App {
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap(),
        prom: endpoint("PROMETHEUS_URL", "http://localhost:9090"),
        jaeger: endpoint("JAEGER_URL", "http://localhost:16686"),
        jaeger_public: endpoint("JAEGER_PUBLIC_URL", "http://localhost:16686"),
        payments: endpoint("PAYMENTS_URL", "http://localhost:8082"),
        monitor: Arc::new(Mutex::new(Monitor::default())),
    };
    let monitor = app.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            sample(&monitor).await;
        }
    });
    let router = Router::new()
        .route("/api/dashboard", get(dashboard))
        .route("/api/fault", put(change_fault))
        .layer(DefaultBodyLimit::max(1024))
        .fallback_service(ServeDir::new(
            env::var("PUBLIC_DIR").unwrap_or_else(|_| "public".into()),
        ))
        .with_state(app);
    let bind = env::var("BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let listener = tokio::net::TcpListener::bind(&bind).await.unwrap();
    println!("TracePilot listening on {bind}");
    axum::serve(listener, router).await.unwrap();
}

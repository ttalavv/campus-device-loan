// Load test - evidence of scalability (serverless scale-out).
//
//   npm run loadtest -- https://<catalogue-app>.azurewebsites.net 60 100
//     arg1 = base URL, arg2 = duration in seconds, arg3 = concurrent connections
//
// While it runs, open Application Insights -> Live Metrics for the Function App:
// the "Servers" count grows as the consumption plan adds instances. Take a
// screenshot of Live Metrics + this script's output for the evidence pack.
import autocannon from "autocannon";

const [base, duration = "60", connections = "100"] = process.argv.slice(2);
if (!base) {
  console.error("Usage: npm run loadtest -- <catalogue base url> [seconds] [connections]");
  process.exit(2);
}

console.log(`Load testing ${base}/api/devices for ${duration}s with ${connections} connections...`);

const instance = autocannon(
  {
    url: `${base.replace(/\/$/, "")}/api/devices`,
    duration: Number(duration),
    connections: Number(connections),
    headers: { "x-correlation-id": `loadtest-${Date.now()}` },
  },
  (err, result) => {
    if (err) {
      console.error(err);
      process.exit(1);
    }
    const non2xx = result.non2xx + result.errors + result.timeouts;
    console.log("\n=== Load test summary ===");
    console.table({
      "Total requests": result.requests.total,
      "Requests/sec (avg)": result.requests.average,
      "Latency p50 (ms)": result.latency.p50,
      "Latency p97.5 (ms)": result.latency.p97_5,
      "Latency p99 (ms)": result.latency.p99,
      "2xx responses": result["2xx"],
      "Errors / non-2xx / timeouts": non2xx,
    });
    process.exit(0);
  },
);

autocannon.track(instance, { renderProgressBar: true });

// Post-deployment smoke tests (run by the pipeline after every deployment).
// Verifies the deployed services are up, ready, secured and running the new build.
//   CATALOGUE_URL=https://... LOANS_URL=https://... node scripts/smoke-test.mjs
const { CATALOGUE_URL, LOANS_URL, EXPECTED_VERSION } = process.env;
if (!CATALOGUE_URL || !LOANS_URL) {
  console.error("CATALOGUE_URL and LOANS_URL are required");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

async function check(name, fn) {
  // Consumption plans cold-start after a deploy - allow a few attempts.
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`PASS  ${name}`);
      return;
    } catch (err) {
      if (attempt === 6) {
        results.push({ name, ok: false });
        console.log(`FAIL  ${name}: ${err.message}`);
        return;
      }
      await sleep(10_000);
    }
  }
}

async function get(url, init) {
  const res = await fetch(url, { ...init, headers: { "x-correlation-id": `smoke-${Date.now()}`, ...init?.headers } });
  return { res, body: await res.json().catch(() => ({})) };
}

function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}

const shortSha = EXPECTED_VERSION?.slice(0, 7);

for (const [svc, base] of [["catalogue", CATALOGUE_URL], ["loans", LOANS_URL]]) {
  await check(`${svc}: /api/health is ok and runs the new build`, async () => {
    const { res, body } = await get(`${base}/api/health`);
    expect(res.status === 200, `status ${res.status}`);
    if (shortSha) expect(body.version === shortSha, `version ${body.version} != ${shortSha}`);
  });
  await check(`${svc}: /api/ready reports dependencies`, async () => {
    const { res } = await get(`${base}/api/ready`);
    expect(res.status === 200, `status ${res.status}`);
  });
}

await check("catalogue: public device list is available", async () => {
  const { res, body } = await get(`${CATALOGUE_URL}/api/devices`);
  expect(res.status === 200 && Array.isArray(body.items), `status ${res.status}`);
  expect(res.headers.get("x-correlation-id"), "missing correlation id header");
});

await check("catalogue: availability requires authentication (401)", async () => {
  const { res } = await get(`${CATALOGUE_URL}/api/devices/availability`);
  expect(res.status === 401, `status ${res.status}`);
});

await check("loans: reservation requires authentication (401)", async () => {
  const { res } = await get(`${LOANS_URL}/api/loans`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ modelId: "x" }),
  });
  expect(res.status === 401, `status ${res.status}`);
});

await check("catalogue: internal API rejects forged tokens (401)", async () => {
  const { res } = await get(`${CATALOGUE_URL}/api/internal/models/x/reservations`, {
    method: "POST",
    headers: { authorization: "Bearer forged.token.value", "content-type": "application/json" },
    body: JSON.stringify({ loanId: "smoke-test-01" }),
  });
  expect(res.status === 401, `status ${res.status}`);
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} smoke checks passed`);
process.exit(failed.length ? 1 : 0);

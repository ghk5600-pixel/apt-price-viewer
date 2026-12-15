import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { onRequestPost } from "../functions/api/admin/supply-maintenance.js";

test("공급면적 유지보수는 대상 선정, 단지별 재시도, Teams 발송을 분리한다", async (t) => {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const statements = [];
  const env = {
    SUPPLY_ADMIN_TOKEN: "test-token",
    SUPPLY_DB: {
      prepare(sql) {
        statements.push(sql);
        let parameters = {};
        const query = {
          bind(...values) {
            parameters = Object.fromEntries(values.map((value, index) => [`?${index + 1}`, value]));
            return query;
          },
          all: async () => ({ results: sqlite.prepare(sql).all(parameters) }),
          first: async () => sqlite.prepare(sql).get(parameters),
          run: async () => sqlite.prepare(sql).run(parameters),
        };
        return query;
      },
    },
  };
  function post(body, token = env.SUPPLY_ADMIN_TOKEN) {
    const request = new Request("https://example.test/api/admin/supply-maintenance", {
      method: "POST",
      headers: { "x-supply-admin-token": token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return onRequestPost({ request, env });
  }

  assert.equal((await post({ action: "list" }, "wrong-token")).status, 401);
  assert.equal(statements.length, 0);
  assert.deepEqual(await (await post({ action: "list" })).json(), { ok: true, complexKeys: [] });
  const insertCase = sqlite.prepare(`
    INSERT INTO supply_review_case
      (complex_key, status, record_json, first_detected_at, last_detected_at, updated_at)
    VALUES (?, ?, ?, '2026-12-01', '2026-12-01', '2026-12-01')
  `);
  const record = JSON.stringify({
    requestedSource: { sigunguCd: "11110", bjdongCd: "10100", bun: "0001", ji: "0000" },
    metadata: { complexName: "검토 단지" },
  });
  for (let index = 0; index < 10; index += 1) insertCase.run(`open-${index}`, "open", record);
  insertCase.run("manual", "manual-active", "{}");
  insertCase.run("resolved", "auto-active", "{}");

  const { complexKeys } = await (await post({ action: "list" })).json();
  assert.equal(complexKeys.length, 10);
  assert.ok(complexKeys.every((key) => key.startsWith("open-")));
  assert.deepEqual(await (await post({ action: "retry", complexKey: "resolved" })).json(), {
    ok: true, attempted: false,
  });

  // A calculation configuration error affects only the selected complex.
  const retry = await post({ action: "retry", complexKey: "open-0" });
  assert.equal(retry.status, 500);
  assert.deepEqual(await retry.json(), {
    ok: false, stage: "retry", code: "CALCULATION_ERROR", upstreamStatus: 500,
  });
  assert.deepEqual(
    sqlite.prepare("SELECT complex_key FROM supply_review_event").all().map((row) => row.complex_key),
    ["open-0"]
  );

  const notify = await (await post({ action: "notify", retryCount: 0 })).json();
  assert.equal(notify.sent, false);
  assert.equal(notify.digest.openCount, 10);
  assert.equal(notify.digest.manualCount, 1);
  assert.equal(notify.digest.sample.length, 8);
  assert.equal(notify.digest.sample[0], "검토 단지 · UNKNOWN");
  assert.equal((await post({ action: "notify", retryCount: 11 })).status, 400);

  env.TEAMS_WEBHOOK_URL = "https://example.test/private-webhook";
  t.mock.method(globalThis, "fetch", async () => new Response("Private upstream body", { status: 410 }));
  const failedNotify = await post({ action: "notify", retryCount: 0 });
  assert.equal(failedNotify.status, 500);
  assert.deepEqual(await failedNotify.json(), {
    ok: false, stage: "teams", code: "TEAMS_HTTP_ERROR", upstreamStatus: 410,
  });
});

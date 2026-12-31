import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { preflightResponse } from "./preflight";

const SITE = "https://transformchurch.app";
const preflight = (origin: string | null, method = "OPTIONS") => new Request("https://api.transformchurch.app/api/users/me", {
  method,
  headers: { "access-control-request-method": "PUT", "access-control-request-headers": "authorization,content-type", ...(origin ? { origin } : {}) },
});

test("the Worker's preflight answer matches the API's own", async () => {
  process.env.CORS_ALLOWED_ORIGINS = SITE;
  const { default: app } = await import("../app");
  const server = app.listen(0);
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const fromApi = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/users/me`, {
      method: "OPTIONS",
      headers: { origin: SITE, "access-control-request-method": "PUT" },
    });
    const fromWorker = preflightResponse(preflight(SITE), { CORS_ALLOWED_ORIGINS: SITE, CORS_ALLOW_CREDENTIALS: "false" })!;
    assert.equal(fromWorker.status, fromApi.status);
    for (const name of ["origin", "methods", "headers", "credentials"]) {
      const header = `access-control-allow-${name}`;
      assert.equal(fromWorker.headers.get(header), fromApi.headers.get(header), header);
    }
    assert.equal(fromWorker.headers.get("access-control-max-age"), fromApi.headers.get("access-control-max-age"));
  } finally {
    server.close();
  }
});

test("other origins and ordinary requests are passed through", () => {
  const env = { CORS_ALLOWED_ORIGINS: SITE };
  assert.equal(preflightResponse(preflight("https://evil.example"), env), null);
  assert.equal(preflightResponse(preflight(null), env), null);
  assert.equal(preflightResponse(preflight(SITE), {}), null);
  assert.equal(preflightResponse(preflight(SITE, "GET"), env), null);
});

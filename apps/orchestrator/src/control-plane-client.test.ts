import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { ControlPlaneClient } from "./control-plane-client.js";

async function serve(context: TestContext, listener: RequestListener): Promise<ControlPlaneClient> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  context.after(() => { server.closeAllConnections(); server.close(); });
  return new ControlPlaneClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t".repeat(32), 3);
}

const permit = { tenantId: "tenant", taskId: "task-1", leaseId: "7b0e0f4e-6a59-4b8f-9b43-0f6f3c1c9a11", executionGeneration: 1 };

test("rides out a short control-plane outage instead of losing the agents' work", async (context) => {
  let calls = 0;
  const client = await serve(context, (request, response) => {
    calls += 1;
    request.resume();
    if (calls === 1) { request.socket.destroy(); return; }
    response.writeHead(calls === 2 ? 503 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(calls === 2 ? { message: "starting" } : { allowed: true }));
  });
  assert.equal(await client.permitsExecution(permit), true);
  assert.equal(calls, 3);
});

test("reports a refusal at once, and never repeats a lease that may already have been given", async (context) => {
  let calls = 0;
  const client = await serve(context, (request, response) => {
    calls += 1;
    request.resume();
    response.writeHead(request.url?.endsWith("/lease") === true ? 503 : 403, { "content-type": "application/json" });
    response.end(JSON.stringify({ message: "not yours" }));
  });
  await assert.rejects(client.permitsExecution(permit), /not yours/u);
  assert.equal(calls, 1);
  await assert.rejects(client.lease("tenant"), /not yours/u);
  assert.equal(calls, 2);
});

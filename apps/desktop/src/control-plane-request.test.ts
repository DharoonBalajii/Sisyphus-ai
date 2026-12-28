import { describe, expect, it, vi } from "vitest";

import { requestControlPlane } from "./control-plane-request.js";

const connection = { origin: "http://127.0.0.1:7330", token: "test-token" };

describe("desktop control-plane requests", () => {
  it("declares JSON only when it sends a body", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}));

    await requestControlPlane({ ...connection, fetcher, method: "POST", path: "/start" });
    await requestControlPlane({ ...connection, body: {}, fetcher, method: "POST", path: "/backend" });

    expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({ authorization: "Bearer test-token" });
    expect(fetcher.mock.calls[1]?.[1]?.headers).toHaveProperty("content-type", "application/json");
  });

  it("reports the HTTP status when the answer is not JSON", async () => {
    const answer = (status: number) =>
      requestControlPlane({
        ...connection,
        fetcher: async () => new Response("<html></html>", { status }),
        path: "/v1/dashboard",
      });

    await expect(answer(502)).rejects.toThrow("Control plane returned HTTP 502.");
    await expect(answer(200)).rejects.toThrow("The control plane returned an unreadable response.");
  });
});

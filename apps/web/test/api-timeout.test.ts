import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiProblem,
  RequestTimeout,
  StaleResponse,
  createApiClient,
  isDefiniteRefusal,
} from "../src/api.js";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const cookie = () => "";
const LIMIT = 30_000;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("api client: a request that never answers (docs/lev-005/api-client-timeout.md)", () => {
  it.each(["GET", "POST"])(
    "%s whose fetch never settles times out at the limit, not before",
    async (method) => {
      let signal: AbortSignal | null | undefined;
      const api = createApiClient((_url, init) => {
        signal = init?.signal;
        return new Promise<Response>(() => undefined);
      }, cookie);
      let outcome: unknown = "pending";
      void api
        .request(method, "/v1/actions/1", method === "POST" ? {} : undefined)
        .catch((e: unknown) => {
          outcome = e;
        });
      await vi.advanceTimersByTimeAsync(LIMIT - 1);
      expect(outcome).toBe("pending");
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBeInstanceOf(RequestTimeout);
      expect(outcome).not.toBeInstanceOf(ApiProblem);
      expect(isDefiniteRefusal(outcome)).toBe(false);
      expect(signal?.aborted).toBe(true);
    },
  );

  it("a body that never ends times out too", async () => {
    const hanging = {
      ok: true,
      status: 200,
      text: () => new Promise<string>(() => undefined),
    } as unknown as Response;
    const api = createApiClient(() => Promise.resolve(hanging), cookie);
    const result = api.request("GET", "/v1/session").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(await result).toBeInstanceOf(RequestTimeout);
  });

  it("an answer in time is unchanged and leaves no timer behind", async () => {
    const api = createApiClient(() => Promise.resolve(json(200, { ok: true })), cookie);
    await expect(api.request("GET", "/v1/session")).resolves.toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    const refusing = createApiClient(
      () => Promise.resolve(json(409, { code: "too_late" })),
      cookie,
    );
    await expect(refusing.request("POST", "/v1/actions/1/cancel")).rejects.toMatchObject({
      problem: { status: 409, code: "too_late" },
    });
    expect(vi.getTimerCount()).toBe(0);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const scoped = createApiClient(async () => {
      await gate;
      return json(200, {});
    }, cookie);
    const pending = scoped.request("GET", "/v1/actions/1").catch((e: unknown) => e);
    scoped.resetScope();
    open();
    expect(await pending).toBeInstanceOf(StaleResponse);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a late answer after the timeout changes nothing", async () => {
    let answer: (r: Response) => void = () => undefined;
    const api = createApiClient(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
      cookie,
    );
    const result = api.request("POST", "/v1/api-keys", { kind: "human" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(await result).toBeInstanceOf(RequestTimeout);
    answer(json(201, { key: "lr_live_x" }));
    await vi.advanceTimersByTimeAsync(10);
    expect(await result).toBeInstanceOf(RequestTimeout);
  });

  it("the limit can be set by the caller", async () => {
    const api = createApiClient(() => new Promise<Response>(() => undefined), cookie, {
      timeoutMs: 50,
    });
    const result = api.request("GET", "/x").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toBeInstanceOf(RequestTimeout);
  });
});

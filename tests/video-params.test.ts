import { describe, expect, it, vi } from "vitest";
import { buildVideoParams, nonChatRunnerFor } from "../src/nonchat-upstream";

describe("buildVideoParams t2v", () => {
  it("uses integer duration for xAI Grok video (not Veo string 8s)", () => {
    const p = buildVideoParams("xai/grok-imagine-video", "a dog runs");
    expect(p).toEqual({
      prompt: "a dog runs",
      duration: 5,
      aspect_ratio: "16:9",
      resolution: "720p",
    });
    expect(p).not.toHaveProperty("generate_audio");
    expect(p).not.toHaveProperty("_operation");
    expect(p).not.toHaveProperty("output");
    expect(typeof p.duration).toBe("number");
  });

  it("uses CF-required seedance t2v fields", () => {
    const p = buildVideoParams("bytedance/seedance-2.0-mini", "waves");
    expect(p).toMatchObject({
      prompt: "waves",
      duration: 5,
      resolution: "720p",
      aspect_ratio: "16:9",
      fps: 24,
      camera_fixed: false,
      watermark: false,
    });
    expect(p).not.toHaveProperty("generate_audio");
  });

  it("uses Veo-style string duration for google/veo", () => {
    const p = buildVideoParams("google/veo-3.1-fast", "ocean");
    expect(p.duration).toBe("8s");
    expect(p.generate_audio).toBe(true);
  });

  it("honors durationSec for Grok max", () => {
    const p = buildVideoParams("xai/grok-imagine-video", "long", undefined, {
      durationSec: 15,
    });
    expect(p.duration).toBe(15);
  });
});

describe("buildVideoParams i2v", () => {
  it("wraps xAI image as { url }", () => {
    const p = buildVideoParams(
      "xai/grok-imagine-video",
      "motion",
      "https://example.com/frame.png",
    );
    expect(p.image).toEqual({ url: "https://example.com/frame.png" });
    expect(p.duration).toBe(5);
  });
});

import { nonChatUpstreamTimeoutMs, DEFAULT_NONCHAT_UPSTREAM_TIMEOUT_MS } from "../src/env";

describe("nonChatUpstreamTimeoutMs", () => {
  it("does not inherit UPSTREAM_TIMEOUT_MS (chat 60s must not clamp video)", () => {
    const env = {
      UPSTREAM_TIMEOUT_MS: "60000",
    } as import("../src/env").Env;
    expect(nonChatUpstreamTimeoutMs(env)).toBe(DEFAULT_NONCHAT_UPSTREAM_TIMEOUT_MS);
    expect(nonChatUpstreamTimeoutMs(env)).toBe(300_000);
  });

  it("honors NONCHAT_UPSTREAM_TIMEOUT_MS", () => {
    const env = {
      UPSTREAM_TIMEOUT_MS: "60000",
      NONCHAT_UPSTREAM_TIMEOUT_MS: "150000",
    } as import("../src/env").Env;
    expect(nonChatUpstreamTimeoutMs(env)).toBe(150_000);
  });

  it("caps nonchat timeout at 360s", () => {
    const env = {
      NONCHAT_UPSTREAM_TIMEOUT_MS: "999999",
    } as import("../src/env").Env;
    expect(nonChatUpstreamTimeoutMs(env)).toBe(360_000);
  });
});


it("sends video request and account correlation without collecting payloads", async () => {
  const run = vi.fn(async () => ({ state: "Completed" }));
  const runner = nonChatRunnerFor({
    ai: { run } as unknown as Ai,
    accountId: "cf-account",
    gatewayId: "prism-proxy",
    collectLog: true,
    timeoutMs: 1000,
  });
  const metadata = { request_id: "req-video", account_id: "acct-user" };
  await runner.run({
    upstreamModel: "bytedance/seedance-2.0-mini",
    modality: "video",
    billing: "unified-billing",
    params: { prompt: "waves" },
    metadata,
    auth: { tokenId: "shared", value: "fake-token" },
  });
  expect(run).toHaveBeenCalledWith("bytedance/seedance-2.0-mini", { prompt: "waves" }, {
    gateway: { id: "prism-proxy", metadata },
    extraHeaders: { "cf-aig-collect-log-payload": "false" },
  });
});

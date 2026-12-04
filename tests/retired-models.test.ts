import { describe, expect, it } from "vitest";
import { CATALOG, findModel } from "../src/catalog";

/**
 * Cloudflare retired these Workers AI ids on 2026-11-20 (HTTP 410, error 5028).
 * Mirrors skyphusion-labs/prism#250. If one reappears in the catalog, the plane would
 * advertise and bill a model that always fails.
 */
const RETIRED_2026_11_20 = [
  "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b",
  "@cf/nvidia/nemotron-3-120b-a12b",
  "@cf/qwen/qwq-32b",
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/moonshotai/kimi-k2.6",
  "@cf/moonshotai/kimi-k2.7-code",
  "@cf/zai-org/glm-5.2",
  "@cf/meta/llama-3.2-1b-instruct",
  "@cf/meta/llama-3.2-3b-instruct",
  "@cf/stabilityai/stable-diffusion-xl-base-1.0",
  "@cf/lykon/dreamshaper-8-lcm",
  "@cf/myshell-ai/melotts",
  "@cf/openai/whisper-tiny-en",
] as const;

describe("retired Workers AI models", () => {
  it("lists 13 distinct ids (the instrument has a denominator)", () => {
    expect(new Set(RETIRED_2026_11_20).size).toBe(13);
  });

  it.each(RETIRED_2026_11_20)("%s is absent from the catalog", (id) => {
    expect(findModel(id)).toBeUndefined();
    for (const e of CATALOG) {
      expect(e.id).not.toBe(id);
      expect(e.upstream).not.toBe(id);
    }
  });

  it("serves the replacements prism#250 chose", () => {
    for (const id of [
      "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
      "@cf/zai-org/glm-5.3",
      "@cf/qwen/qwen3.8-27b",
      "@cf/thinkingmachines/inkling-2-small",
      "@cf/google/gemma-4-26b-a4b-it",
      "@cf/deepgram/aura-2-en",
      "@cf/deepgram/nova-3",
      "@cf/black-forest-labs/flux-2-klein-9b",
    ]) {
      expect(findModel(id), id).toBeDefined();
    }
  });
});

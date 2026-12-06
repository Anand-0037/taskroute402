import assert from "node:assert/strict";
import { test } from "node:test";
import { jobSubject, jobTemplate } from "../lib/job-plan";
import { videoDurationSeconds } from "../server/job-plan";

test("recognises multi-agent jobs and leaves single tasks to their own routes", () => {
  for (const task of ["Create a UGC video ad for Nike running shoes", "Make a TikTok ad for my coffee shop",
    "I need a product video for our new headphones", "Make a short promo video about Hedera"]) {
    assert.equal(jobTemplate(task)?.id, "ugc-video", task);
  }
  assert.equal(jobTemplate("Build a product launch kit for our fitness app")?.id, "launch-kit");
  for (const task of ["Get a current BTC/USD market snapshot", "Write a haiku about blockchain", "Ask Rhizo: write a UGC video ad script",
    "Find x402 endpoints for LLM inference"]) {
    assert.equal(jobTemplate(task), null, task);
  }
});

test("extracts the brand or product the job is for", () => {
  assert.equal(jobSubject("Create a UGC video ad for Nike running shoes"), "Nike running shoes");
  assert.equal(jobSubject("Make a TikTok ad for my coffee shop on Hedera testnet"), "coffee shop");
  assert.equal(jobSubject("Make a UGC video"), "your product");
});

test("a video sourcing plan follows the requested ad duration instead of a fixed script length", () => {
  assert.equal(videoDurationSeconds("Create a 15-second UGC video ad for running shoes"), 15);
  assert.equal(videoDurationSeconds("Create a 30-second UGC video ad with a 3-second hook"), 30);
  assert.equal(videoDurationSeconds("Make a 5s video for my product"), 5);
  assert.equal(videoDurationSeconds("Make a UGC video for my product"), 15);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BLOCK_MESSAGE, DEFAULT_NOISE, DEFAULT_QUESTION, PLUGIN_ID, askDecision, createScreen, parseNotification, resolveConfig,
} from "../src/screen.ts";

// Made-up notifications in the shape OpenClaw forwards.
const posted = (pkg: string, body = "Order shipped - Your parcel is on the way") =>
  `Notification posted (node=n1 key=k1 package=${pkg}): ${body}\n\nRuntime: agent=main host=h`;
const removed = (pkg: string) => `Notification removed (node=n1 key=k1 package=${pkg})\n\nRuntime: x`;
const EVENT = { trigger: "event", sessionKey: "agent:main:main" };

function build(overrides: Record<string, unknown>, decide: (...a: any[]) => Promise<{ category: string; probability: number }>) {
  const lines: string[] = [];
  const screen = createScreen({ config: resolveConfig(overrides), decide: decide as any, log: (l) => lines.push(l) });
  return { screen, lines };
}
const as = (category: string, probability = 0.8) => async () => ({ category, probability });

test("parse: posted extracts package and text, drops runtime footer", () => {
  assert.deepEqual(parseNotification(posted("com.example.shop")), {
    kind: "posted", pkg: "com.example.shop", text: "Order shipped - Your parcel is on the way",
  });
});
test("parse: removed, and non-notification inputs are undefined", () => {
  assert.deepEqual(parseNotification(removed("com.example.maps")), { kind: "removed", pkg: "com.example.maps" });
  for (const v of ["hello", "", undefined, null, 42, {}, "Notification posted (node=" + "x".repeat(0)]) {
    if (v === "Notification posted (node=") continue;
    assert.equal(parseNotification(v), undefined);
  }
});
test("parse: malformed notification prompt still parses without throwing", () => {
  assert.deepEqual(parseNotification("Notification posted (node=n1"), { kind: "posted", pkg: "unknown", text: "" });
});

test("scope: out-of-scope turns pass synchronously (no promise)", () => {
  const { screen } = build({ mode: "live" }, as("promo"));
  const cases: [any, any][] = [
    [{ prompt: "hi there" }, EVENT],
    [{ prompt: posted("a.b") }, { trigger: "user", sessionKey: "agent:main:main" }],
    [{ prompt: posted("a.b") }, { trigger: "cron", sessionKey: "agent:main:main" }],
    [{ prompt: posted("a.b") }, { trigger: "event", sessionKey: "agent:other:main" }],
    [{ prompt: "Restarted" }, EVENT],
    [undefined, undefined],
    [{ prompt: 5 }, EVENT],
  ];
  for (const [e, c] of cases) {
    const r = screen.beforeAgentRun(e, c);
    assert.ok(!(r instanceof Promise));
    assert.deepEqual(r, { outcome: "pass" });
  }
  assert.equal(screen.counts.handled, 0);
});

test("live: a noise category blocks with the plugin message", async () => {
  const { screen, lines } = build({ mode: "live" }, as("system", 0.9));
  const r = await screen.beforeAgentRun({ prompt: posted("com.example.vpn", "Connected - tap to disconnect") }, EVENT);
  assert.equal((r as any).outcome, "block");
  assert.equal((r as any).message, BLOCK_MESSAGE);
  assert.deepEqual(screen.counts, { handled: 1, declined: 1, errors: 0 });
  assert.match(lines[0]!, /package=com\.example\.vpn verdict=no category=system p=0\.900/);
});
test("live: kept categories pass, schedule and delivery included", async () => {
  for (const c of ["message", "money", "security", "schedule", "delivery"]) {
    const { screen } = build({ mode: "live" }, as(c));
    assert.deepEqual(await screen.beforeAgentRun({ prompt: posted("a.b") }, EVENT), { outcome: "pass" }, c);
    assert.deepEqual(screen.counts, { handled: 1, declined: 0, errors: 0 });
  }
});
test("live: noiseCategories decides what is screened", async () => {
  const { screen } = build({ mode: "live", noiseCategories: ["delivery"] }, as("delivery"));
  assert.equal(((await screen.beforeAgentRun({ prompt: posted("a.b") }, EVENT)) as any).outcome, "block");
  const promo = build({ mode: "live", noiseCategories: ["delivery"] }, as("promo"));
  assert.deepEqual(await promo.screen.beforeAgentRun({ prompt: posted("a.b") }, EVENT), { outcome: "pass" });
});
test("live: removal blocks without asking the model", () => {
  let asked = 0;
  const { screen } = build({ mode: "live" }, async () => { asked++; return { category: "message", probability: 1 }; });
  const r = screen.beforeAgentRun({ prompt: removed("a.b") }, EVENT);
  assert.equal((r as any).outcome, "block");
  assert.equal(asked, 0);
});
test("shadow (default): always passes but counts and logs the would-be verdict", async () => {
  const { screen, lines } = build({}, as("promo"));
  assert.deepEqual(await screen.beforeAgentRun({ prompt: posted("a.b") }, EVENT), { outcome: "pass" });
  assert.deepEqual(screen.beforeAgentRun({ prompt: removed("a.b") }, EVENT), { outcome: "pass" });
  assert.deepEqual(screen.counts, { handled: 2, declined: 2, errors: 0 });
  assert.match(lines[0]!, /verdict=no .*mode=shadow/);
});

test("fail open: decide rejects, throws synchronously, or returns junk", async () => {
  for (const decide of [
    async () => { throw new Error("boom"); },
    () => { throw new Error("sync boom"); },
    async () => ({ category: 5 }),
  ]) {
    const { screen } = build({ mode: "live" }, decide as any);
    assert.deepEqual(await screen.beforeAgentRun({ prompt: posted("a.b") }, EVENT), { outcome: "pass" });
  }
  const { screen } = build({ mode: "live" }, async () => { throw new Error("boom"); });
  await screen.beforeAgentRun({ prompt: posted("a.b") }, EVENT);
  assert.equal(screen.counts.errors, 1);
});
test("fail open: a decision slower than decisionTimeoutMs passes and aborts the call", async () => {
  let aborted = false;
  const { screen } = build({ mode: "live", decisionTimeoutMs: 100 }, (_n: any, signal: AbortSignal) => {
    signal.addEventListener("abort", () => { aborted = true; });
    return new Promise(() => {});
  });
  const t0 = Date.now();
  const r = await screen.beforeAgentRun({ prompt: posted("a.b") }, EVENT);
  assert.deepEqual(r, { outcome: "pass" });
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(aborted);
  assert.equal(screen.counts.errors, 1);
});

test("logs never carry title or text", async () => {
  const { screen, lines } = build({ mode: "live" }, as("social"));
  await screen.beforeAgentRun({ prompt: posted("a.b", "Alice - secret meeting at 5pm") }, EVENT);
  assert.ok(lines.length > 0);
  for (const l of lines) assert.doesNotMatch(l, /Alice|secret|meeting/);
  assert.ok(!screen.dailyLine().includes("Alice"));
});
test("daily line format and reset", async () => {
  const { screen } = build({ mode: "live" }, as("social"));
  await screen.beforeAgentRun({ prompt: posted("a.b") }, EVENT);
  assert.equal(screen.dailyLine(), "notification-screen: handled=1 declined=1 errors=0");
  assert.equal(screen.dailyLine(), "notification-screen: handled=0 declined=0 errors=0");
});

test("message_sending cancels only the plugin's own notice on the session", () => {
  const { screen } = build({}, as("message"));
  const own = `Your message could not be sent: ${BLOCK_MESSAGE} (blocked by ${PLUGIN_ID})`;
  assert.deepEqual(screen.messageSending({ content: own }, { sessionKey: "agent:main:main" }), {
    cancel: true, cancelReason: "notification screen block notice",
  });
  for (const [e, c] of [
    [{ content: own }, { sessionKey: "agent:other:main" }],
    [{ content: "Your message could not be sent: x (blocked by before_agent_run)" }, { sessionKey: "agent:main:main" }],
    [{ content: "Your message could not be sent: x (blocked by other-plugin)" }, { sessionKey: "agent:main:main" }],
    [{ content: "normal reply" }, { sessionKey: "agent:main:main" }],
    [{ content: 5 }, { sessionKey: "agent:main:main" }],
    [undefined, undefined],
  ] as any[]) {
    assert.equal(screen.messageSending(e, c), undefined);
  }
});

test("config: invalid values fall back to defaults", () => {
  assert.deepEqual(resolveConfig({ mode: "bogus", decisionTimeoutMs: -1, noiseCategories: "x", sessionKey: "" }), resolveConfig(undefined));
  assert.equal(resolveConfig({ mode: "live" }).mode, "live");
});

const ok = (choice: string, p = 0.7) => ({
  status: "ok", result: { answers: { kind: { type: "choice", choice, probabilities: { [choice]: p } } } },
});
test("askDecision: builds one choice question over the categories; returns the choice", async () => {
  let seen: any;
  const v = await askDecision(async (req, opts) => { seen = { req, opts }; return ok("promo", 0.8); },
    { pkg: "a.b", text: "t" }, { timeoutMs: 1234 });
  assert.deepEqual(v, { category: "promo", probability: 0.8 });
  assert.deepEqual(seen.req.questions.kind, {
    type: "choice", instructions: DEFAULT_QUESTION.instructions, criteria: DEFAULT_QUESTION.categories,
  });
  assert.equal(seen.req.state, "app: a.b\ntext: t");
  assert.equal(seen.opts.timeoutMs, 1234);
  assert.equal(seen.opts.purpose, "notification.screen");
});
test("askDecision: unavailable, missing, malformed and unknown choices throw", async () => {
  for (const out of [
    { status: "unavailable" }, undefined, { status: "ok", result: { answers: {} } },
    { status: "ok", result: { answers: { kind: { type: "boolean", probabilityTrue: 1 } } } },
    ok("not-a-category"), ok("toString"), ok("constructor"),
  ]) {
    await assert.rejects(askDecision(async () => out as any, { pkg: "a", text: "b" }, { timeoutMs: 1 }));
  }
});
test("default question: the bake-off categories, navigation kept, noise as tested", () => {
  assert.deepEqual(Object.keys(DEFAULT_QUESTION.categories),
    ["message", "money", "security", "schedule", "delivery", "promo", "social", "media", "system", "news"]);
  assert.deepEqual([...DEFAULT_NOISE], ["promo", "social", "media", "system", "news"]);
  // A trip in progress tells the assistant the owner is moving: it must sit in a kept category.
  assert.match(DEFAULT_QUESTION.categories.schedule!, /navigation/);
  for (const n of DEFAULT_NOISE) assert.doesNotMatch(DEFAULT_QUESTION.categories[n]!, /navigation/);
  assert.deepEqual(resolveConfig({}).question, DEFAULT_QUESTION);
});
test("config: custom categories and noise are used and sent to the model", async () => {
  const q = { instructions: "Kind?", categories: { needed: "the owner needs it", chatter: "anything else" } };
  const c = resolveConfig({ question: q, noiseCategories: ["chatter", "promo"] });
  assert.deepEqual(c.question, q);
  assert.deepEqual(c.noiseCategories, ["chatter"]);
  let sent: any;
  await askDecision(async (req) => { sent = req; return ok("needed"); }, { pkg: "a", text: "b" }, { timeoutMs: 1, question: q });
  assert.deepEqual(sent.questions.kind.criteria, q.categories);
});
test("config: invalid question parts and noise fall back", () => {
  for (const categories of [{ only: "one" }, { Bad: "x", ok: "y" }, { a: "x", b: 5 }, ["a", "b"], "nonsense"]) {
    assert.deepEqual(resolveConfig({ question: { categories } }).question.categories, DEFAULT_QUESTION.categories);
  }
  assert.equal(resolveConfig({ question: { instructions: "" } }).question.instructions, DEFAULT_QUESTION.instructions);
  assert.deepEqual(resolveConfig({ noiseCategories: ["nope", "constructor"] }).noiseCategories, [...DEFAULT_NOISE]);
  // Custom categories with no default noise name in them screen nothing rather than guess.
  assert.deepEqual(resolveConfig({ question: { categories: { a: "x", b: "y" } } }).noiseCategories, []);
});

// The stage 0 bake-off answers of gliner2.5-base-v1 (made-up notifications, gold label and the
// model's choice). The plugin's mapping must reproduce the result that passed the gate.
test("bake-off replay: the mapping reproduces gliner2.5-base-v1's gate result", async () => {
  const { readFileSync } = await import("node:fs");
  const rows = readFileSync(new URL("./fixtures/bakeoff-gliner2.5-base-v1.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l) as { gold: string; pred: string });
  const noise = new Set(resolveConfig({}).noiseCategories);
  const critical = rows.filter((r) => ["message", "money", "security"].includes(r.gold));
  const noisy = rows.filter((r) => noise.has(r.gold));
  const wrong = critical.filter((r) => noise.has(r.pred)).length;
  const screened = noisy.filter((r) => noise.has(r.pred)).length;
  assert.deepEqual([wrong, critical.length, screened, noisy.length], [2, 322, 173, 285]);
  assert.ok(wrong / critical.length <= 0.01, "at most 1 in 100 critical screened");
  assert.ok(screened / noisy.length >= 0.5, "at least half the noise screened");
});

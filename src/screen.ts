// Core logic. No OpenClaw imports, so it runs under plain `node --test`.

export const PLUGIN_ID = "notification-screen";
export const BLOCK_MESSAGE = "Phone notification screened";

export type Mode = "shadow" | "live";

export interface Question {
  instructions: string;
  /** Category name -> one-line description. The decision model picks one. */
  categories: Record<string, string>;
}

/**
 * The 10-category question from the stage 0 bake-off (nebuchadnezzar#1400), with one change:
 * navigation moved from `system` to `schedule`, because a trip in progress tells the assistant
 * the owner is moving and must not be screened.
 */
export const DEFAULT_QUESTION: Question = {
  instructions: "Which kind of phone notification is this, for the phone's owner?",
  categories: {
    message: "a real person writing or calling the owner directly: chat, SMS, direct message, email from a person, missed call, voicemail",
    money: "the owner's own money moved or is due: payment, deposit, bill, refund, card declined, invoice, investment executed, tax, insurance renewal",
    security: "a code, sign-in, password or account change, fraud or breach alert, scam, home alarm, door camera, smoke or leak, emergency warning, tracker",
    schedule: "calendar event, reminder, appointment, flight, ride arriving, navigation or a trip in progress",
    delivery: "parcel or order on the way, delivered or ready to collect",
    promo: "marketing, offer, sale, upsell, coupon, rate-us prompt, app nag",
    social: "likes, follows, feeds, group or channel chatter not addressed to the owner, someone else's birthday, trending",
    media: "now playing, new episode, download finished, game, photo memories",
    system: "phone or app status: battery, update, sync, VPN, connected, timer, appliance finished",
    news: "headlines, scores, newsletter, digest, weather forecast",
  },
};

/** A notification whose chosen category is one of these is noise. */
export const DEFAULT_NOISE: readonly string[] = ["promo", "social", "media", "system", "news"];

export interface ScreenConfig {
  mode: Mode;
  question: Question;
  noiseCategories: string[];
  decisionTimeoutMs: number;
  sessionKey: string;
}

export const DEFAULT_CONFIG: ScreenConfig = {
  mode: "shadow",
  question: DEFAULT_QUESTION,
  noiseCategories: [...DEFAULT_NOISE],
  decisionTimeoutMs: 4000,
  sessionKey: "agent:main:main",
};

const text = (v: unknown, d: string) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= 1000 ? v : d;

const CATEGORY_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** Custom categories replace the defaults only as a whole valid set of 2 to 20. */
function resolveCategories(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_QUESTION.categories;
  const entries = Object.entries(raw as Record<string, unknown>);
  const ok =
    entries.length >= 2 &&
    entries.length <= 20 &&
    entries.every(([k, v]) => CATEGORY_NAME.test(k) && text(v, "") !== "");
  return ok ? Object.fromEntries(entries as [string, string][]) : DEFAULT_QUESTION.categories;
}

function resolveQuestion(raw: unknown): Question {
  const r = raw && typeof raw === "object" ? (raw as Record<string, any>) : {};
  return {
    instructions: text(r.instructions, DEFAULT_QUESTION.instructions),
    categories: resolveCategories(r.categories),
  };
}

/** Noise names that are not categories are dropped; nothing valid falls back to the defaults. */
function resolveNoise(raw: unknown, categories: Record<string, string>): string[] {
  const known = (list: readonly unknown[]) =>
    [...new Set(list.filter((n): n is string => typeof n === "string" && Object.hasOwn(categories, n)))];
  const given = Array.isArray(raw) ? known(raw) : [];
  return given.length > 0 ? given : known(DEFAULT_NOISE);
}

/** Invalid or missing values fall back to the defaults, never throw. */
export function resolveConfig(raw: unknown): ScreenConfig {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const num = (v: unknown, lo: number, hi: number, d: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : d;
  const question = resolveQuestion(r.question);
  return {
    mode: r.mode === "live" ? "live" : "shadow",
    question,
    noiseCategories: resolveNoise(r.noiseCategories, question.categories),
    decisionTimeoutMs: num(r.decisionTimeoutMs, 100, 10000, DEFAULT_CONFIG.decisionTimeoutMs),
    sessionKey:
      typeof r.sessionKey === "string" && r.sessionKey ? r.sessionKey : DEFAULT_CONFIG.sessionKey,
  };
}

export type ParsedNotification =
  | { kind: "posted"; pkg: string; text: string }
  | { kind: "removed"; pkg: string };

const POSTED = "Notification posted (node=";
const REMOVED = "Notification removed (node=";

/** Returns undefined for anything that is not a forwarded notification prompt. */
export function parseNotification(prompt: unknown): ParsedNotification | undefined {
  if (typeof prompt !== "string") return undefined;
  const posted = prompt.startsWith(POSTED);
  if (!posted && !prompt.startsWith(REMOVED)) return undefined;
  const headEnd = prompt.indexOf("):");
  const head = headEnd === -1 ? prompt.split("\n", 1)[0]! : prompt.slice(0, headEnd);
  const pkg = /\bpackage=([^\s)]+)/.exec(head)?.[1] ?? "unknown";
  if (!posted) return { kind: "removed", pkg };
  let text = headEnd === -1 ? "" : prompt.slice(headEnd + 2).trim();
  const runtime = text.indexOf("\n\nRuntime:");
  if (runtime !== -1) text = text.slice(0, runtime).trim();
  return { kind: "posted", pkg, text };
}

export interface Verdict {
  category: string;
  /** The model's probability for the chosen category. */
  probability: number;
}

export type Evaluate = (
  request: unknown,
  options: Record<string, unknown>,
) => Promise<{ status: string; result?: { answers?: Record<string, any> } } | undefined>;

/** Ask the decision model one choice question. Throws on anything but an ok, known choice. */
export async function askDecision(
  evaluate: Evaluate,
  note: { pkg: string; text: string },
  opts: { agentId?: string; timeoutMs: number; signal?: AbortSignal; question?: Question },
): Promise<Verdict> {
  const question = opts.question ?? DEFAULT_QUESTION;
  const outcome = await evaluate(
    {
      state: `app: ${note.pkg}\ntext: ${note.text}`,
      questions: {
        kind: { type: "choice", instructions: question.instructions, criteria: question.categories },
      },
    },
    {
      agentId: opts.agentId,
      purpose: "notification.screen",
      rubricVersion: "2",
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    },
  );
  if (!outcome || outcome.status !== "ok") {
    throw new Error(`decision ${outcome?.status ?? "missing"}`);
  }
  const answer = outcome.result?.answers?.kind;
  const category = answer?.choice;
  if (answer?.type !== "choice" || typeof category !== "string" || !Object.hasOwn(question.categories, category)) {
    throw new Error("decision answer malformed");
  }
  const p = answer.probabilities?.[category];
  return { category, probability: typeof p === "number" && Number.isFinite(p) ? p : Number.NaN };
}

export interface Counts {
  handled: number;
  declined: number;
  errors: number;
}

export interface Deps {
  config: ScreenConfig;
  decide: (note: { pkg: string; text: string }, signal: AbortSignal) => Promise<Verdict>;
  log: (line: string) => void;
}

type RunDecision = { outcome: "pass" } | { outcome: "block"; reason: string; message: string };

export function createScreen(deps: Deps) {
  const { config, decide, log } = deps;
  const counts: Counts = { handled: 0, declined: 0, errors: 0 };
  const pass: RunDecision = { outcome: "pass" };
  const block: RunDecision = {
    outcome: "block",
    reason: "notification screened by local decision model",
    message: BLOCK_MESSAGE,
  };
  const notice = `${BLOCK_MESSAGE} (blocked by ${PLUGIN_ID})`;

  async function screenPosted(note: { pkg: string; text: string }): Promise<RunDecision> {
    const started = Date.now();
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          ctl.abort();
          rej(new Error("decision timeout"));
        }, config.decisionTimeoutMs);
      });
      const verdict = await Promise.race([decide(note, ctl.signal), timeout]);
      const noise = config.noiseCategories.includes(verdict.category);
      const ms = Date.now() - started;
      counts.handled++;
      if (noise) counts.declined++;
      log(
        `notification-screen: package=${note.pkg} verdict=${noise ? "no" : "yes"} ` +
          `category=${verdict.category} p=${verdict.probability.toFixed(3)} ms=${ms} mode=${config.mode}`,
      );
      return noise && config.mode === "live" ? block : pass;
    } catch (e) {
      counts.errors++;
      log(
        `notification-screen: package=${note.pkg} verdict=error ms=${Date.now() - started} ` +
          `reason=${e instanceof Error ? e.message.slice(0, 80) : "unknown"}`,
      );
      return pass;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * The gate fails closed in OpenClaw, so this returns a plain object, synchronously,
   * for every turn out of scope, and never rejects.
   */
  function beforeAgentRun(
    event: { prompt?: unknown } | undefined,
    ctx: { trigger?: unknown; sessionKey?: unknown } | undefined,
  ): RunDecision | Promise<RunDecision> {
    try {
      if (ctx?.trigger !== "event" || ctx?.sessionKey !== config.sessionKey) return pass;
      const note = parseNotification(event?.prompt);
      if (!note) return pass;
      if (note.kind === "removed") {
        counts.handled++;
        counts.declined++;
        log(`notification-screen: package=${note.pkg} verdict=removal mode=${config.mode}`);
        return config.mode === "live" ? block : pass;
      }
      return screenPosted(note).catch(() => pass);
    } catch {
      return pass;
    }
  }

  /** Cancels exactly this plugin's own block notice on the configured session. */
  function messageSending(
    event: { content?: unknown; text?: unknown } | undefined,
    ctx: { sessionKey?: unknown } | undefined,
  ): { cancel: true; cancelReason: string } | undefined {
    try {
      if (ctx?.sessionKey !== config.sessionKey) return undefined;
      const text = event?.content ?? event?.text;
      if (typeof text === "string" && text.includes(notice)) {
        return { cancel: true, cancelReason: "notification screen block notice" };
      }
    } catch {
      /* fall through: send the message */
    }
    return undefined;
  }

  function dailyLine(): string {
    const line = `notification-screen: handled=${counts.handled} declined=${counts.declined} errors=${counts.errors}`;
    counts.handled = counts.declined = counts.errors = 0;
    return line;
  }

  return { beforeAgentRun, messageSending, dailyLine, counts };
}

// src/utils/jobs.ts
//
// In-process registry for the long-running media tools (blockrun_video,
// blockrun_music), so a tool call can return a job handle instead of holding
// the connection for minutes.
//
// WHY. Video polls for up to 9 min (Base) / 15 min (Solana) and music for
// ~4-6 min, and many MCP clients give up on a tool call after ~60s (the MCP TS
// SDK client's default request timeout). When they did, the handler kept
// running in this process and the job usually completed — on Base the
// completing poll SETTLES the payment — but the result went to a request the
// client had already abandoned. Money paid, nothing delivered, and the natural
// next move (run it again) paid a second time.
//
// HOW. The tool's existing handler body runs, unchanged, as a background task
// owned by this registry. Every money decision stays inside that body: the
// reservation and its release in `finally`, the in-flight tracker, the
// deadlines clamped to the signed authorization, booking at the moment
// settlement is observed, the catch's classification. The registry adds no
// network call, no signature and no booking of its own; it only decides WHEN
// THE TOOL CALL RETURNS:
//
//   - The body calls `job.begin()` once it is past the free validation, the
//     budget gate and the BLOCKRUN_CONFIRM_SPEND dialog — the start of the
//     paid phase. A body that returns before that (bad input, budget refusal,
//     a declined confirm) is answered directly and nothing is registered.
//   - The call returns within `wait_seconds` (default 50, under the ~60s
//     client timeout) of its OWN START — validation, DNS checks and the
//     confirm dialog all count, because the client's timeout counts them. A
//     window already spent by begin() answers "pending" at once: the job is
//     registered by then, so the handle exists. Finished inside the window:
//     the result is returned unchanged. Not finished: a non-error "pending"
//     result with the handle, and the task keeps running on its own
//     deadlines. Nothing is ever aborted because the window ended.
//   - blockrun_jobs reads the task: the stored result once it finishes, or
//     another bounded wait. Reading never polls the gateway, signs or books.
//
// Jobs live in memory, so a restarted server forgets them. Running jobs are
// never evicted. Beyond MAX_FINISHED_JOBS finished jobs, the ones whose
// result was already collected go first, oldest finish first; a finished job
// nobody has collected (possibly a paid one) is evicted only past the hard
// ceiling MAX_FINISHED_JOBS_HARD, so memory stays bounded.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AsyncJobProgress } from "./poll.js";

export type JobRail = "base" | "arc" | "solana" | "account";
export type JobTool = "blockrun_video" | "blockrun_music";

/** What a media tool answers when its request was cancelled before the paid phase began. */
export const CANCELLED_BEFORE_PAYMENT: CallToolResult = {
  content: [{ type: "text", text: "The request was cancelled before payment started — nothing was signed, sent or charged, and no job was started." }],
};

/** How long a media tool call (and a blockrun_jobs read) waits by default before answering "pending". */
export const DEFAULT_JOB_WAIT_SECONDS = 50;
/** Ceiling for blockrun_jobs' wait: the longest job budget any media tool has (Solana video, 15 min). */
export const MAX_JOB_WAIT_SECONDS = 900;
/** Finished jobs kept for retrieval; running jobs are never evicted. */
export const MAX_FINISHED_JOBS = 50;
/** Hard ceiling on finished jobs, uncollected ones included. */
export const MAX_FINISHED_JOBS_HARD = 200;

/** What the handler body tells the registry. Observation only — see the module comment. */
export interface JobControl {
  /**
   * The paid phase starts here: after validation, the budget gate and the
   * spend-confirm dialog. Registers the job, so a pending answer has a handle.
   * Idempotent. Returns false — and registers nothing — when the request was
   * already cancelled (its abort signal fired during validation or the
   * dialog): the body must then return without signing or sending anything.
   */
  begin(info: { model: string; rail: JobRail; estimateUsd: number }): boolean;
  /** Gateway job id, last gateway status, whether the gateway billed at submit. */
  progress(progress: AsyncJobProgress): void;
  /** An amount the body has just booked against the budget ledger. */
  booked(usd: number): void;
}

export interface JobSnapshot {
  id: string;
  tool: JobTool;
  model: string;
  rail: JobRail;
  estimateUsd: number;
  startedAt: number;
  finishedAt?: number;
  state: "running" | "done";
  gatewayJobId?: string;
  gatewayStatus?: string;
  chargedAtSubmit?: boolean;
  /** Sum of what the body booked; null until it books anything. */
  bookedUsd: number | null;
  /**
   * True once the final result was returned to a caller (the tool call or
   * blockrun_jobs) whose request was still live — not one the client had
   * already abandoned (its abort signal fired).
   */
  delivered: boolean;
  result?: CallToolResult;
}

interface JobRecord extends JobSnapshot {
  /** Resolves with the final result. Never rejects. */
  done: Promise<CallToolResult>;
  /** Order in which jobs finished (monotonic; the eviction order). */
  finishSeq?: number;
}

const TOOL_NOUN: Record<JobTool, { what: string; noun: string }> = {
  blockrun_video: { what: "Video generation", noun: "video" },
  blockrun_music: { what: "Music generation", noun: "track" },
};

const RAIL_LABEL: Record<JobRail, string> = {
  base: "Base wallet",
  arc: "Arc wallet",
  solana: "Solana wallet",
  account: "BlockRun account (API key)",
};

function clampWaitSeconds(raw: unknown, max: number): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : DEFAULT_JOB_WAIT_SECONDS;
  return Math.min(Math.max(0, n), max);
}

/** `promise`'s value if it settles within `ms`, else null. Never leaves a timer behind. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/**
 * Where the money stands while the job runs, per rail, from what the code and
 * the gateway have actually established. Never claims a charge that was not
 * observed, and never says "no charge" while a paid request may be in flight —
 * on the wallet rails a paid poll can be outstanding at any moment, so the
 * most this can say is that no charge has been OBSERVED.
 */
export function pendingMoneyStatement(job: Pick<JobSnapshot, "tool" | "rail" | "gatewayJobId" | "chargedAtSubmit" | "estimateUsd" | "bookedUsd">): string {
  const { noun } = TOOL_NOUN[job.tool];
  // The body books the moment it observes settlement, which can be a beat
  // before it finishes reading the result. An observed charge is stated as one.
  if (job.bookedUsd !== null) {
    return `$${job.bookedUsd.toFixed(4)} has been booked against your budget as charged for this job; the result is being finalised.`;
  }
  const reserved = ` ~$${job.estimateUsd.toFixed(4)} stays reserved against your budget until the job ends.`;
  const named = job.gatewayJobId ? ` (gateway job ${job.gatewayJobId})` : "";
  // Not "a failed job is not charged" flat: a paid poll (Base/Arc) or a
  // signed Solana delivery payment can be in flight at any moment, and the
  // final result is what classifies it.
  const failedJob = "A failed job is not charged unless a paid request was already in flight; the final result will say which.";
  switch (job.rail) {
    case "base":
    case "arc": {
      const chain = job.rail === "arc" ? "Arc" : "Base";
      const inline = job.tool === "blockrun_music" ? ", or answers its paid submit with the finished track inline" : "";
      return `No charge has been observed yet. On ${chain} the payment settles only when the gateway answers one of this background job's polls with the finished ${noun}${inline}. ${failedJob}${reserved}`;
    }
    case "solana":
      if (job.chargedAtSubmit === true) {
        return `The Solana gateway settled the payment when it accepted the job${named} (payment_status settled_optimistic), so the charge stands whether or not the ${noun} finishes. It is booked against your budget when the job ends.`;
      }
      if (job.chargedAtSubmit === false || job.tool === "blockrun_video") {
        // Video is payment-on-completion on Solana (utils/solana-402.ts): the
        // submit only verifies and enqueues; the one payment is signed when
        // the gateway reports the clip finished, and settles on that poll.
        return `No charge has been observed yet. On Solana the payment for this job settles only when the gateway reports the finished ${noun} and this background job pays for it. ${failedJob}${reserved}`;
      }
      return `The Solana music route settles the payment when the gateway accepts the job, and the gateway's answer to the paid submit has not been observed yet — treat the job as possibly charged already.${reserved}`;
    case "account":
      if (job.chargedAtSubmit === true) {
        return `The job was billed to your BlockRun account when the gateway accepted it${named}, so the charge stands whether or not the ${noun} finishes. It is booked against your budget when the job ends.`;
      }
      return `The account rail bills when the gateway accepts the job, and the gateway's answer to the submit has not been observed yet — treat the job as possibly billed already.${reserved}`;
  }
}

/** The non-error answer for a job that is still running. */
export function pendingResult(job: JobSnapshot, now: number = Date.now()): CallToolResult {
  const { what } = TOOL_NOUN[job.tool];
  const elapsed = formatElapsed(now - job.startedAt);
  const gateway = job.gatewayJobId
    ? `Gateway job: ${job.gatewayJobId}${job.gatewayStatus ? ` (last status: ${job.gatewayStatus})` : ""}`
    : `Gateway job: not yet assigned${job.gatewayStatus ? ` (last status: ${job.gatewayStatus})` : ""}`;
  const money = pendingMoneyStatement(job);
  const lines = [
    `⏳ ${what} is still running in the background (job_id: ${job.id}).`,
    `Do NOT call ${job.tool} again — that starts and charges a new job. Call blockrun_jobs with job_id "${job.id}" to get the result; each call waits up to wait_seconds (default ${DEFAULT_JOB_WAIT_SECONDS}) for it.`,
    `Model: ${job.model}`,
    `Payment: ${RAIL_LABEL[job.rail]}`,
    `Elapsed: ${elapsed}`,
    gateway,
    `Money: ${money}`,
  ];
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      status: "pending",
      job_id: job.id,
      tool: job.tool,
      model: job.model,
      rail: job.rail,
      elapsed_seconds: Math.max(0, Math.round((now - job.startedAt) / 1000)),
      ...(job.gatewayJobId ? { gateway_job_id: job.gatewayJobId } : {}),
      ...(job.gatewayStatus ? { gateway_status: job.gatewayStatus } : {}),
      ...(job.chargedAtSubmit !== undefined ? { charged_at_submit: job.chargedAtSubmit } : {}),
      money,
      next: { tool: "blockrun_jobs", arguments: { job_id: job.id } },
    },
  };
}

/**
 * The result for a background task that threw out of its own catch — which
 * the media handlers are written never to do (their catch returns a result for
 * every path). Captured rather than left as an unhandled rejection, which can
 * take the stdio server down with every other job in it. Nothing about the
 * money can be read off an escape, so it says so and points at the ledger.
 */
function escapedFailureResult(tool: JobTool, err: unknown): CallToolResult {
  const { what } = TOOL_NOUN[tool];
  const msg = err instanceof Error ? err.message : String(err);
  return {
    content: [{
      type: "text",
      text: `${what} failed inside this server's background job, and whether a payment was taken could not be determined here. Check blockrun_wallet action:"report" and the wallet's recent transactions before running ${tool} again.\nError: ${msg}`,
    }],
    isError: true,
  };
}

export class JobRegistry {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly maxFinished: number;
  private readonly hardMaxFinished: number;
  private finishCount = 0;

  constructor(opts: { maxFinished?: number; hardMaxFinished?: number } = {}) {
    this.maxFinished = opts.maxFinished ?? MAX_FINISHED_JOBS;
    this.hardMaxFinished = Math.max(this.maxFinished, opts.hardMaxFinished ?? MAX_FINISHED_JOBS_HARD);
  }

  private newId(): string {
    let id: string;
    do {
      id = `job_${Math.random().toString(36).slice(2, 10).padEnd(8, "0")}`;
    } while (this.jobs.has(id));
    return id;
  }

  /**
   * By FINISH order, not start order: a long job that finishes after fifty
   * newer short ones is the newest result, not the oldest. Collected results
   * go first; an uncollected one — possibly paid for and not yet seen — only
   * past the hard ceiling.
   */
  private evict(): void {
    const finished = [...this.jobs.values()]
      .filter((j) => j.state === "done")
      .sort((a, b) => (a.finishSeq ?? 0) - (b.finishSeq ?? 0));
    let count = finished.length;
    for (const job of finished) {
      if (count <= this.maxFinished) break;
      if (!job.delivered) continue;
      this.jobs.delete(job.id);
      count--;
    }
    for (const job of finished) {
      if (count <= this.hardMaxFinished) break;
      if (!this.jobs.has(job.id)) continue;
      this.jobs.delete(job.id);
      count--;
    }
  }

  /** Mark a result collected only if the request it is returned on is still live. */
  private deliver(job: JobRecord, signal: AbortSignal | undefined): void {
    if (signal?.aborted) return;
    job.delivered = true;
    this.evict();
  }

  /**
   * Run one media tool call. `body` is the tool's handler body; it calls
   * `job.begin()` when the paid phase starts. Returns what the tool call
   * should answer: the body's own result if it finished first (or never
   * began), else a pending result. The body is never aborted.
   */
  async run(
    tool: JobTool,
    waitSeconds: unknown,
    maxWaitSeconds: number,
    body: (job: JobControl) => Promise<CallToolResult>,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    // The window is measured from HERE, the start of the tool call: the
    // client's timeout counts validation, DNS checks and the confirm dialog,
    // so the window has to as well. performance.now(), not Date.now(): a
    // wall-clock step must not stretch or cut it.
    const callStartedAt = performance.now();
    let record: JobRecord | undefined;
    let markBegun!: () => void;
    const begun = new Promise<void>((resolve) => {
      markBegun = resolve;
    });
    let resolveDone!: (result: CallToolResult) => void;
    const done = new Promise<CallToolResult>((resolve) => {
      resolveDone = resolve;
    });

    const control: JobControl = {
      begin: (info) => {
        if (record) return true;
        if (signal?.aborted) return false;
        record = {
          id: this.newId(),
          tool,
          model: info.model,
          rail: info.rail,
          estimateUsd: info.estimateUsd,
          startedAt: Date.now(),
          state: "running",
          bookedUsd: null,
          delivered: false,
          done,
        };
        this.jobs.set(record.id, record);
        markBegun();
        return true;
      },
      progress: (p) => {
        if (!record) return;
        if (p.jobId) record.gatewayJobId = p.jobId;
        if (p.status) record.gatewayStatus = p.status;
        if (p.chargedAtSubmit !== undefined) record.chargedAtSubmit = p.chargedAtSubmit;
      },
      booked: (usd) => {
        if (!record || !Number.isFinite(usd)) return;
        record.bookedUsd = (record.bookedUsd ?? 0) + usd;
      },
    };

    // The background task. `.catch` first, so nothing that escapes the body
    // can become an unhandled rejection; the result is then stored once.
    const task: Promise<CallToolResult> = Promise.resolve()
      .then(() => body(control))
      .catch((err: unknown) => escapedFailureResult(tool, err))
      .then((result) => {
        if (record) {
          record.state = "done";
          record.finishedAt = Date.now();
          record.finishSeq = ++this.finishCount;
          record.result = result;
          this.evict();
        }
        resolveDone(result);
        return result;
      });

    // Phase 1: free validation, the budget gate and the confirm dialog. On
    // the clock: the client is waiting through it too.
    const first = await Promise.race([
      task.then((result) => ({ result })),
      begun.then(() => null),
    ]);
    if (first && !record) return first.result;

    // Phase 2: the paid job, against the wait window.
    const job = record!;
    const windowMs = clampWaitSeconds(waitSeconds, maxWaitSeconds) * 1000;
    const remainingMs = Math.max(0, windowMs - (performance.now() - callStartedAt));
    const result = await within(done, remainingMs);
    if (result) {
      this.deliver(job, signal);
      return result;
    }
    return pendingResult(job);
  }

  /**
   * Observe a job for up to `waitSeconds`: its final result once it has one
   * (exactly as the tool would have returned it), else a pending result.
   * Safe to call concurrently — every reader awaits the same promise.
   */
  async read(id: string, waitSeconds: unknown, signal?: AbortSignal): Promise<CallToolResult | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.state === "done" && job.result) {
      this.deliver(job, signal);
      return job.result;
    }
    const result = await within(job.done, clampWaitSeconds(waitSeconds, MAX_JOB_WAIT_SECONDS) * 1000);
    if (result) {
      this.deliver(job, signal);
      return result;
    }
    return pendingResult(job);
  }

  /** Snapshot of every job this process still holds, oldest first. */
  list(): JobSnapshot[] {
    return [...this.jobs.values()].map(({ done: _done, finishSeq: _seq, ...snapshot }) => ({ ...snapshot }));
  }

  get(id: string): JobSnapshot | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    const { done: _done, finishSeq: _seq, ...snapshot } = job;
    return { ...snapshot };
  }
}

/**
 * One registry per server process. initializeMcpServer creates its own and
 * hands it to the media tools and blockrun_jobs; this default exists for
 * callers (and tests) that register a single tool without one.
 */
export const defaultJobRegistry = new JobRegistry();

/**
 * Wrap a media tool's handler body for registerTool. The body is the handler
 * exactly as it was, plus a `job` it reports to; `wait_seconds` is read here
 * and never reaches it.
 */
export function jobHandler<A extends { wait_seconds?: number }>(
  registry: JobRegistry,
  tool: JobTool,
  maxWaitSeconds: number,
  body: (args: A, job: JobControl) => Promise<CallToolResult>,
): (args: A, extra?: { signal?: AbortSignal }) => Promise<CallToolResult> {
  // extra.signal is the SDK's per-request abort: it fires when the client
  // cancels or times the call out, and a result returned after that reached
  // nobody, so it must not count as collected.
  return (args, extra) => registry.run(tool, args.wait_seconds, maxWaitSeconds, (job) => body(args, job), extra?.signal);
}

// src/tools/jobs.ts
//
// blockrun_jobs: collect a media job that blockrun_video / blockrun_music
// handed back as "pending" (utils/jobs.ts). Reading a job only OBSERVES the
// background task that owns it — it never polls the gateway, signs, books or
// releases anything, so any number of reads (concurrent or repeated) leave the
// ledger exactly where the job itself puts it.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import {
  DEFAULT_JOB_WAIT_SECONDS,
  MAX_JOB_WAIT_SECONDS,
  defaultJobRegistry,
  type JobRegistry,
  type JobSnapshot,
} from "../utils/jobs.js";

function elapsedSeconds(job: JobSnapshot, now: number): number {
  return Math.max(0, Math.round(((job.finishedAt ?? now) - job.startedAt) / 1000));
}

function outcome(job: JobSnapshot): string {
  if (job.state === "running") return "running";
  return job.result?.isError ? "finished (error)" : "finished";
}

export function registerJobsTool(server: McpServer, jobs: JobRegistry = defaultJobRegistry): void {
  server.registerTool(
    "blockrun_jobs",
    {
      description: `Collect the result of a blockrun_video or blockrun_music job that answered status "pending" (it keeps running in the background of this server).

With job_id: returns the finished result exactly as the original tool would have (including errors), or waits up to wait_seconds (default ${DEFAULT_JOB_WAIT_SECONDS}) and answers "pending" again — then call this again, never the original tool (that starts and charges a new job). Without job_id: lists this server session's media jobs, so a call that timed out on the client can still be found. Reading a job never charges anything. Jobs live in this server process's memory and are forgotten on restart.`,
      annotations: TOOL_ANNOTATIONS.readOnly,
      inputSchema: {
        job_id: z.string().max(64).optional().describe('The job_id from a "pending" blockrun_video / blockrun_music answer. Omit to list this session\'s jobs.'),
        wait_seconds: z.number().int().min(0).max(MAX_JOB_WAIT_SECONDS).optional().describe(`How long to wait for a running job before answering "pending" again (default ${DEFAULT_JOB_WAIT_SECONDS}).`),
      },
    },
    async ({ job_id, wait_seconds }, extra): Promise<CallToolResult> => {
      if (job_id !== undefined) {
        const id = job_id.trim();
        // The request's abort signal: a result handed to a call the client
        // already abandoned is not "collected" (the listing keeps saying so).
        const result = await jobs.read(id, wait_seconds, extra?.signal);
        if (result) return result;
        return {
          content: [{
            type: "text",
            text:
              `Unknown job_id "${id}": this server process has no record of it. Jobs live in memory — a restarted server forgets them, and only a bounded number of finished jobs are kept. ` +
              `Call blockrun_jobs without job_id to list the jobs this process holds. ` +
              `If an earlier answer named a gateway job id, that finished job stays claimable on the gateway for ~48h (that answer says how to collect it); do not re-run blockrun_video / blockrun_music for it — that starts and charges a new job.`,
          }],
          isError: true,
        };
      }

      const now = Date.now();
      const list = jobs.list();
      if (list.length === 0) {
        return {
          content: [{ type: "text", text: "No media jobs in this server session. (Jobs live in this process's memory; a restarted server forgets them.)" }],
          structuredContent: { jobs: [] },
        };
      }
      const lines = list.map((job) => {
        const parts = [
          job.id,
          job.tool,
          job.model,
          outcome(job),
          `${elapsedSeconds(job, now)}s`,
          ...(job.gatewayJobId ? [`gateway job ${job.gatewayJobId}${job.gatewayStatus ? ` (${job.gatewayStatus})` : ""}`] : []),
          // The ledger's view only: a running job's money status is in its own
          // pending answer (Solana music and the account rail are billed at
          // submit and booked when the job ends).
          ...(job.bookedUsd !== null ? [`booked $${job.bookedUsd.toFixed(4)}`] : job.state === "done" ? ["nothing booked"] : []),
          ...(job.state === "done" && !job.delivered ? ["result not yet collected"] : []),
        ];
        return `- ${parts.join(" · ")}`;
      });
      return {
        content: [{
          type: "text",
          text: `Media jobs in this server session (oldest first):\n${lines.join("\n")}\n\nCall blockrun_jobs with a job_id to get its result.`,
        }],
        structuredContent: {
          jobs: list.map((job) => ({
            job_id: job.id,
            tool: job.tool,
            model: job.model,
            rail: job.rail,
            status: job.state === "running" ? "running" : job.result?.isError ? "error" : "completed",
            elapsed_seconds: elapsedSeconds(job, now),
            ...(job.gatewayJobId ? { gateway_job_id: job.gatewayJobId } : {}),
            ...(job.gatewayStatus ? { gateway_status: job.gatewayStatus } : {}),
            booked_usd: job.bookedUsd,
            result_collected: job.delivered,
          })),
        },
      };
    },
  );
}

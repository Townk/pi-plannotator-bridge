/**
 * pi-plannotator-bridge — extension entry point.
 *
 * Wraps plannotator's shared event API (action `plan-review`) as the
 * agent-callable tool `plannotator_request_review`, so the LLM can ask
 * the human to review a markdown plan via plannotator's browser UI
 * without the session needing to be in plan mode.
 *
 * @module
 */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "@sinclair/typebox";

/** Plannotator's published request channel. */
const PLANNOTATOR_REQUEST_CHANNEL = "plannotator:request";

/** Plannotator's published async-result channel for plan reviews. */
const PLANNOTATOR_REVIEW_RESULT_CHANNEL = "plannotator:review-result";

/**
 * Matches plannotator's own `PLANNOTATOR_TIMEOUT_MS` — the budget for
 * plannotator to acknowledge the request (NOT the human review window).
 * If plannotator never responds, the extension is probably not loaded.
 */
const ACK_TIMEOUT_MS = 5_000;

/** Tool input — just the plan file path. */
const PlanReviewParamsSchema = Type.Object({
	plan_path: Type.String({
		description:
			"Absolute or cwd-relative path to the markdown plan file to submit for review.",
	}),
});

type PlanReviewParams = Static<typeof PlanReviewParamsSchema>;

/** Immediate ack envelope plannotator sends back via `respond`. */
interface PlannotatorAckResponse {
	status: "handled" | "unavailable" | "error";
	result?: { status: "pending"; reviewId: string };
	error?: string;
}

/** Async result event emitted on PLANNOTATOR_REVIEW_RESULT_CHANNEL. */
interface PlannotatorReviewResultEvent {
	reviewId: string;
	approved: boolean;
	feedback?: string;
	savedPath?: string;
	agentSwitch?: string;
	permissionMode?: string;
}

/** Tool result `details` payload — preserves everything plannotator told us. */
interface PlanReviewResult {
	plan_path: string;
	reviewId?: string;
	approved?: boolean;
	feedback?: string;
	savedPath?: string;
	agentSwitch?: string;
	permissionMode?: string;
	error?: string;
}

/**
 * Extension activation. Registers the single tool and returns. There's
 * no per-session state, no lifecycle hooks — every tool call is a
 * fresh round-trip through the event bus.
 */
export default function (pi: ExtensionAPI): void {
	pi.registerTool({
		name: "plannotator_request_review",
		label: "Request Plan Review",
		description:
			"Submit a markdown plan file for human review via plannotator. " +
			"Opens plannotator's browser review UI with the plan content, lets " +
			'the user approve / deny with annotations / "approve with notes", ' +
			"then returns the decision plus any feedback. " +
			"Use this after a planning agent has written a plan to disk. The " +
			"path you pass must be a markdown file with the plan's content. " +
			"On denial with feedback, re-dispatch the planning agent with the " +
			"feedback verbatim and the SAME path — plannotator's Plan Diff " +
			"highlights changes across revisions only when the file is " +
			"rewritten in place. " +
			"Requires plannotator's pi extension to be loaded in this session; " +
			'returns an "unavailable" error otherwise.',
		parameters: PlanReviewParamsSchema,

		async execute(_toolCallId, params: PlanReviewParams, signal, _onUpdate, ctx) {
			const path = isAbsolute(params.plan_path)
				? params.plan_path
				: resolve(ctx.cwd, params.plan_path);

			// 1. Read the plan content. Plannotator's plan-review payload
			//    wants the content, not just a path — the path is for the
			//    "save back to disk" flow inside the browser.
			let planContent: string;
			try {
				planContent = await readFile(path, "utf-8");
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return errorResult(path, `could not read plan file: ${message}`);
			}

			if (signal?.aborted) {
				return errorResult(path, "aborted before plannotator request");
			}

			// 2. Fire the request and capture the synchronous ack via the
			//    `respond` callback. Race against a 5 s timeout — if
			//    plannotator isn't loaded, no listener picks up the event
			//    and `respond` is never called.
			const requestId = randomUUID();
			const ack = await raceAck(pi, requestId, planContent, path);

			if (ack.status !== "handled" || !ack.result?.reviewId) {
				return errorResult(
					path,
					ack.error ?? `plannotator returned status "${ack.status}"`,
				);
			}

			const reviewId = ack.result.reviewId;

			// 3. Wait for the matching `plannotator:review-result` event.
			//    No timeout — human reviews can take as long as needed.
			//    AbortSignal cancels the wait if the agent host gives up.
			let decision: PlannotatorReviewResultEvent;
			try {
				decision = await waitForDecision(pi, reviewId, signal);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return errorResult(path, message, reviewId);
			}

			// 4. Format the result for the LLM. Approve/deny + feedback are
			//    the load-bearing fields; the rest are passed through
			//    plannotator's envelope for the agent to inspect if needed.
			const summary = decision.approved
				? `Plan approved by user${decision.feedback ? " (with notes)" : ""}.`
				: "Plan denied; feedback follows.";
			const feedbackBlock = decision.feedback
				? `\n\nFeedback:\n${decision.feedback}`
				: "";

			return {
				content: [{ type: "text", text: summary + feedbackBlock }],
				details: {
					plan_path: path,
					reviewId,
					approved: decision.approved,
					feedback: decision.feedback,
					savedPath: decision.savedPath,
					agentSwitch: decision.agentSwitch,
					permissionMode: decision.permissionMode,
				} satisfies PlanReviewResult,
			};
		},
	});
}

/**
 * Emit `plannotator:request` and race the synchronous `respond`
 * callback against a hard 5 s ack timeout. The timeout exists for the
 * "plannotator not installed / not listening" case — without it, the
 * tool would hang forever.
 */
function raceAck(
	pi: ExtensionAPI,
	requestId: string,
	planContent: string,
	planFilePath: string,
): Promise<PlannotatorAckResponse> {
	const ack = new Promise<PlannotatorAckResponse>((resolveAck) => {
		pi.events.emit(PLANNOTATOR_REQUEST_CHANNEL, {
			requestId,
			action: "plan-review",
			payload: { planContent, planFilePath },
			respond: (response: PlannotatorAckResponse) => {
				resolveAck(response);
			},
		});
	});
	const timeout = new Promise<PlannotatorAckResponse>((resolveAck) => {
		setTimeout(() => {
			resolveAck({
				status: "unavailable",
				error:
					"plannotator did not acknowledge within " +
					`${ACK_TIMEOUT_MS / 1000}s; is its extension installed and ` +
					"loaded in this session?",
			});
		}, ACK_TIMEOUT_MS);
	});
	return Promise.race([ack, timeout]);
}

/**
 * Wait for a `plannotator:review-result` event whose `reviewId`
 * matches. Resolves with the event payload on match, rejects if the
 * abort signal fires first.
 */
function waitForDecision(
	pi: ExtensionAPI,
	reviewId: string,
	signal: AbortSignal | undefined,
): Promise<PlannotatorReviewResultEvent> {
	return new Promise((resolveDecision, reject) => {
		const unsub = pi.events.on(PLANNOTATOR_REVIEW_RESULT_CHANNEL, (data) => {
			const event = data as PlannotatorReviewResultEvent | null;
			if (!event || event.reviewId !== reviewId) return;
			cleanup();
			resolveDecision(event);
		});

		const onAbort = () => {
			cleanup();
			reject(new Error("aborted while waiting for plannotator review result"));
		};

		const cleanup = () => {
			unsub();
			signal?.removeEventListener("abort", onAbort);
		};

		if (signal) {
			if (signal.aborted) {
				cleanup();
				reject(new Error("aborted before plannotator review result"));
				return;
			}
			signal.addEventListener("abort", onAbort);
		}
	});
}

/** Build a tool-error result. The LLM still sees the path for context. */
function errorResult(plan_path: string, message: string, reviewId?: string) {
	return {
		content: [{ type: "text" as const, text: `Error: ${message}` }],
		details: { plan_path, reviewId, error: message } satisfies PlanReviewResult,
	};
}

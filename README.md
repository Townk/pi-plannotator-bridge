# pi-plannotator-bridge

A [pi coding agent](https://github.com/earendil-works/pi-coding-agent)
extension that exposes [plannotator](https://github.com/backnotprop/plannotator)'s
plan-review event API as an agent-callable tool.

It lets the main agent autonomously open a markdown plan in plannotator's
browser review UI and await the user's approve/deny + feedback
decision — **without requiring the session to be in plan mode**.

## Why this exists

Plannotator's built-in `plannotator_submit_plan` tool is only available
when the pi session is in plan mode (toggled by the user via
`pi --plan`, `/plannotator`, or `Ctrl+Alt+P`). That tool can't be
called from sub-agents, and the main agent can't reliably enter plan
mode itself.

Plannotator does, however, expose a shared event API
(`plannotator:request` with action `plan-review`) that any extension
can fire — regardless of session phase. This extension wraps that
event channel as a regular pi tool so the LLM can request a plan
review the same way it calls any other tool.

The complement: the agent decides *when* to request review based on
task scope and complexity; plannotator handles *how* (browser UI,
Plan Diff between revisions, structured feedback).

## Install

```bash
pi install git:github.com/Townk/pi-plannotator-bridge
```

Or for local development:

```bash
pi -e ./src/index.ts
```

Requires:

- `pi-coding-agent` ≥ 0.74.0
- [plannotator](https://github.com/backnotprop/plannotator) pi
  extension installed and loaded in the same session
  (`npm:@plannotator/pi-extension`)

## Usage

Once loaded, the LLM has access to one tool:

### `plannotator_request_review`

| Parameter   | Type   | Description                                                                  |
| ----------- | ------ | ---------------------------------------------------------------------------- |
| `plan_path` | string | Absolute or cwd-relative path to a markdown plan file to submit for review. |

The tool reads the file, fires `plannotator:request` with action
`plan-review`, blocks until plannotator emits
`plannotator:review-result` for the matching `reviewId`, and returns:

```jsonc
{
  "plan_path": "docs/plans/2026-05-19-csrf-protection.md",
  "reviewId": "...",
  "approved": true,
  "feedback": "Looks good — only nit is the token TTL.",
  "savedPath": "...",          // optional, from plannotator
  "agentSwitch": "...",        // optional
  "permissionMode": "..."      // optional
}
```

On error (plannotator missing or did not acknowledge within 5 s), the
tool returns a text-content `Error: ...` and the agent can fall back
to `/plannotator-annotate <path>` or another flow.

## How the agent decides to call it

The companion `Architect` agent (see your project's
`~/.pi/agent/agents/Architect.md`) drafts plans to a known path. After
the Architect returns, the **main** agent calls
`plannotator_request_review(plan_path)` to surface the plan to the
human.

On denial with feedback, the main agent re-dispatches the Architect
with `resume: <agent_id>` and the same path — the Architect rewrites
the file in place so plannotator's Plan Diff highlights the changes.

See your `dot_pi/agent/AGENTS.md` Sub-agents section for the full
choreography.

## Implementation notes

- The bridge does **not** itself trigger plan mode. It uses
  plannotator's shared event API (`plannotator:request` →
  `plannotator:review-result`), which bypasses plan-mode state.
- The ack-timeout is 5 s (matches plannotator's
  `PLANNOTATOR_TIMEOUT_MS`). If plannotator doesn't respond in that
  window, the tool returns an "unavailable" error so the agent can
  fall back gracefully.
- The decision wait has **no timeout** — human reviews can take as
  long as the user needs. The tool honors the agent's `AbortSignal`
  so a cancel from the host stops the wait.
- The bridge depends on plannotator's pi extension being loaded in
  the same session. Without it, every call returns "unavailable".

## License

MIT — Thiago Rapini Alves

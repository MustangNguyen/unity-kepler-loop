# Unity kepler loop

Local task state and report collection for workflows executed in Kepler. Requires Git and Node.js 22.13 or later.

Build and register the CLI once from the `kepler-loop` repository:

```bash
npm install
npm run build
npm link
```

Start the Controller bootstrap from the **root of the target project's checkout already assigned to the Task**. It can be a regular repository folder or an existing Kepler worktree.

```bash
kepler-loop controller --ticket ./ticket.md
kepler-loop status TASK_ID
```

The launcher uses the current checkout for agent work and keeps state and locks under the linked `kepler-loop` installation. For a different state location, pass `--controller-root PATH`. Add `--ui` for Figma work or `--workspace-owner user` for a user-managed checkout. Owner and checkout mode are audit fields. To run without registering a command, invoke `/path/to/kepler-loop/bin/kepler-loop.js` with the same arguments.

Attach the current checkout and the files listed in `task_resources` to the Kepler Task. Paste the generated `controller_prompt` as the first message and press **Start**. The Controller must be able to start sessions on that exact existing checkout without asking Kepler to create another. See [Kepler Tasks and Resources](https://help.gitkraken.com/kepler/tasks-and-resources/).

All sessions use the same path and branch. Unity kepler loop reads Git metadata and records status, HEAD and scoped tracked diffs; it leaves branch and worktree management to Kepler or the user. An unexpected path or branch change blocks the task with `WORKSPACE_CHANGED`. `status TASK_ID` shows the saved contract and reason. A blocked workspace is not rebound automatically.

Readers can share a checkout. Writes and Unity are exclusive on that checkout; the Unity lock is also shared across checkouts using the same controller database. Testers reserve Unity by default. Other roles must pass `--unity` if they will use Editor or Unity MCP. Locks are cooperative and held in SQLite until the agent releases its token after it finishes. If a session ends unexpectedly, confirm it is idle before releasing its token; a restart does not clear leases.

- `--adapter manual` (default): prepares dispatch files. The batch stays in `DISPATCHING` until the Controller records Kepler session IDs.
- `--adapter mock`: simulates sessions for local tests.
- `--adapter kepler`: directs the user to the in-session Controller. Direct launch from the shell needs a supported external interface.

Task resources and workspace evidence live under `resources/tasks/TASK_ID/` in the controller root. State and locks live in `state/loop.db`. After review, the Controller prepares repair rounds until the batch passes or reaches a terminal failure, then starts an Integrator on the same checkout. The Integrator executes the approved validation commands and reports the results and evidence. `verify` checks the frozen contract, scoped checkout fingerprint, report, and evidence before writing `final/integration-report.json` and `final/evidence-manifest.json`. Read `status TASK_ID` for terminal status and any failure reason.

Each execution, repair and integration round starts fresh agent sessions. Agents share the checkout and use only the task contract and relevant reports or evidence for handoff. The CLI rejects a session ID already assigned to another round of the task. The Controller session itself persists across rounds and only performs orchestration.

## BA and Figma resource gates

Controller bootstrap creates `intake/raw-ticket.md`, `clarification-log.json`, `requirement-contract.json`, `figma-resource-manifest.json`, and `task-contract.json`. BA owns clarification and requirements; it records user answers and may return `READY` before Figma resolution. Resource Resolver owns only the manifest and uses exact file/frame/node matches.

Resolve a required Figma resource from an approved deterministic catalog:

```bash
kepler-loop resource-resolve TASK_ID --controller-root CONTROLLER_ROOT \
  --catalog ./figma-catalog.json --mcp-server figma --access-scope project-approved-files
```

The manifest returns `RESOLVED`, `AMBIGUOUS`, `BLOCKED`, `PENDING`, or `NOT_REQUIRED`. `validate-task` and dispatch reject unresolved required resources. `RESOURCE_BLOCKED`, `AMBIGUOUS`, and `NEEDS_CLARIFICATION` remain distinct task reasons.

Controller recovery reads persisted phase and session IDs for the current round. Use those IDs to reconcile in Kepler; it does not mark sessions stale solely because the process restarted, release live locks, or start replacement sessions on its own.

The full CLI workflow is covered by local tests with simulated Kepler session receipts. Try [the sample ticket](examples/sample-ticket.md) from an existing checkout in Kepler. A live run starting real sessions is still required to accept MVP-3; the one manual Start in Kepler remains necessary.

## Figma asset resolver

Build the per-repository Unity asset index before UI work:

```bash
kepler-loop asset-index build --project PROJECT_PATH --controller-root CONTROLLER_ROOT
kepler-loop asset-index status --project PROJECT_PATH --controller-root CONTROLLER_ROOT
```

Resolve a Figma file response before importing it. `MATCH` reuses the indexed Unity asset. `NOT_FOUND` permits a new import. `AMBIGUOUS` and `ERROR` block the task:

```bash
kepler-loop asset-resolve --task TASK_ID --project PROJECT_PATH \
  --controller-root CONTROLLER_ROOT --file ./figma-node.png \
  --node 12:34 --file-key FILE_KEY --revision REVISION
kepler-loop asset-audit --project PROJECT_PATH --controller-root CONTROLLER_ROOT
```

The index uses byte SHA-256, normalized RGBA/SVG fingerprints, deterministic pixel comparison at `0.9995`, candidate keys, incremental mtime/size caching, and atomic registry writes under `state/projects/<repo-id>/`.

## Visual QA gate

UI contracts with `design_reference.required: true` must define `visual_qa.cases` (or `visual_qa_cases`). The vendored tool lives under `tools/visual_qa/`; runtime never reads another Unity checkout.

```bash
kepler-loop visual-qa preflight --task TASK_ID
kepler-loop visual-qa compare --task TASK_ID --case CASE_ID --round 1
kepler-loop visual-qa batch --task TASK_ID --round 1
kepler-loop visual-qa status --task TASK_ID
```

Each compare writes normalized `report.json`, `report.md`, diff and heatmap under `resources/tasks/TASK_ID/evidence/round-N/visual-qa/CASE_ID/`. Collection and integration block until every required case has a passing report.

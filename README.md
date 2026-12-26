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

The launcher uses the current checkout for agent work and keeps state and locks under that checkout by default. For a shared or different state location, pass `--controller-root PATH`. Add `--ui` for Figma work or `--workspace-owner user` for a user-managed checkout. Owner and checkout mode are audit fields. To run without registering a command, invoke `/path/to/kepler-loop/bin/kepler-loop.js` with the same arguments.

Attach the current checkout and the files listed in `task_resources` to the Kepler Task. Paste the generated `controller_prompt` as the first message and press **Start**. The Controller must be able to start sessions on that exact existing checkout without asking Kepler to create another. See [Kepler Tasks and Resources](https://help.gitkraken.com/kepler/tasks-and-resources/).

All sessions use the same path and branch. Unity kepler loop reads Git metadata and records status, HEAD and scoped tracked diffs; it leaves branch and worktree management to Kepler or the user. An unexpected path or branch change blocks the task with `WORKSPACE_CHANGED`. `status TASK_ID` shows the saved contract and reason. A blocked workspace is not rebound automatically.

Readers can share a checkout. Writes and Unity are exclusive on that checkout; the Unity lock is also shared across checkouts using the same controller database. Testers reserve Unity by default. Other roles must pass `--unity` if they will use Editor or Unity MCP. Locks are cooperative and held in SQLite until the agent releases its token after it finishes. If a session ends unexpectedly, confirm it is idle before releasing its token; a restart does not clear leases.

- `--adapter manual` (default): prepares dispatch files. The Controller records the native Kepler session IDs after launch.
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

## UI plan and self-check handoff

See the [proposed Figma-to-UGUI workflow](UI_FIGMA_WORKFLOW_SPEC.md) for design intake, export decisions, hierarchy checks, and existing-scene repair.

Validate the UGUI intake artifacts with `kepler-loop ugui-validate TASK_ID --controller-root CONTROLLER_ROOT`. Run `validate-task` separately for contract readiness and Figma resolution. A Planner can set `ugui_path` to a round-local UGUI plan for PLAN handoff validation, including declared hierarchy, references, bindings and Sliced borders.

Run `kepler-loop ugui-audit TASK_ID --controller-root CONTROLLER_ROOT --project UNITY_PROJECT --ugui-spec PATH` with an audit input declaring `scene` or `prefab`. It checks declared RectTransform anchors and pivot, mask kind and properties, sprite border and Image PPU when import metadata exposes them, serialized reference fileIDs, and prefab instance override records. Runtime-authored nodes require a registered `runtime-ugui.json` artifact pinned to the accepted plan digest and checkout fingerprint. The IMPLEMENT handoff rejects missing, stale or failing UGUI evidence before QA. See the [current audit coverage and format boundaries](UI_FIGMA_WORKFLOW_SPEC.md#0-phạm-vi-đã-tích-hợp).

New tasks bootstrapped with `controller --ui` use staged execution. When `retry-blocked` retries a legacy round with a blocked Implementer, the next round starts with a fresh Planner handoff. The CLI returns the new launchable slots and the commands to record sessions and advance the handoff.

1. **Planner:** record the UI entry point, implementation steps, behavior to preserve, design and asset references, and a checklist. Save the plan in the round’s report directory and link it from the Planner report.
2. **Implementer:** read the plan linked from the prompt, run its required self-checks on the affected UI, fix any issues within scope, then report the results and evidence before releasing the workspace lock.
3. **Tester and Reviewer:** start after the handoff passes. They still verify the implementation independently. Self-check evidence does not replace the required Visual QA reports.

The generated Controller prompt walks through the commands. In a staged round, update `session-receipt-round-N.json` with the real slot-to-session ID mappings and call `record-sessions TASK_ID --round N` after each launch. A receipt may contain only the newly launched slots. After Planner or Implementer submits its report and releases its lock, run:

```bash
kepler-loop handoff-check TASK_ID --round N --adapter manual
```

`READY` permits the returned stage. Use its manifest and the CLI’s `launchable` slot list, then run `workspace-check` before each launch. `WAITING` means the current handoff is not yet available. On `REWORK` or `BLOCKED`, resolve the named issue in the current slot and resubmit the report with a higher revision. `recover TASK_ID` helps reconcile existing sessions after a Controller restart. See the [implementation spec](IMPLEMENTATION_HANDOFF_SPEC.md) for the full handoff rules.

New staged Kepler rounds and their Integrator use Controller-owned locks. The generated manifest marks these actions with `lock_owner=controller`. The agent reports `LEASE_READY` with its checkout, branch, and a fresh request UUID. The Controller uses the native inbox sender ID and the recorded session receipt to grant a lock with `controller-lock`, then sends the grant to that session. After the agent saves its report and stops work, the Controller handles its `LEASE_DONE` with `controller-unlock`. Follow the `lease_instructions` returned by dispatch, handoff, retry, or integrate. Agent sessions still need read access to the approved inputs and write access to their reports and evidence.

For `CONTROLLER_STORAGE_READONLY`, run `kepler-loop storage-check TASK_ID --controller-root CONTROLLER_ROOT` from the session that writes SQLite. This is the Controller for managed locks, or the agent for legacy locks. The probe checks journal creation with a rolled-back write.

## Figma asset resolver

For UI tasks, declare required exports in `design_reference.assets` with `asset_id`, `figma_node_id` and `expected_usage` entries containing `state`, `field_path` and a prefab or scene. Manifest v2 keeps QA frames in `references` and approved implementation exports in `assets`. Local paths are relative to the task resources directory and require SHA-256.

The Controller validates sources, downloads approved HTTPS exports, refreshes the Unity index and resolves each file before launching the Implementer. For a resource ID without a URL, supply the approved catalog with the matching file key, revision, node and resource ID. Repeat the handoff check after correcting a blocked source.

```sh
kepler-loop source-preflight TASK_ID --controller-root CONTROLLER_ROOT --catalog ./figma-catalog.json
kepler-loop handoff-check TASK_ID --controller-root CONTROLLER_ROOT --round 1
kepler-loop source-audit TASK_ID --controller-root CONTROLLER_ROOT --round 1
```

Run `source-audit` after binding. It checks the serialized Unity fields and actual GUIDs from `.meta` files. Register its returned evidence paths in the Implementer report. The source records live in `intake/asset-source-preflight.json` and `intake/asset-source-provenance.json`. The index snapshot and resolution logs are under `evidence/round-001/asset-sources/`.

To build or inspect the Unity index separately:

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

Catalog exports use `id`, `kind`, `node_id` and either a local `path` with SHA-256 or an approved HTTPS `url`. Mark screenshots with `frame_name` or `usage_policy: REFERENCE_ONLY` for Visual QA.

The index uses byte SHA-256, normalized RGBA/SVG fingerprints, deterministic pixel comparison at `0.9995`, candidate keys, incremental mtime/size caching, and atomic registry writes under `state/projects/<repo-id>/`.

## Visual QA gate

UI contracts with `design_reference.required: true` must define `visual_qa.cases` (or `visual_qa_cases`). The vendored tool lives under `tools/visual_qa/`; runtime never reads another Unity checkout.

```bash
kepler-loop visual-qa preflight --task TASK_ID
kepler-loop visual-qa compare --task TASK_ID --case CASE_ID --round 1
kepler-loop visual-qa batch --task TASK_ID --round 1
kepler-loop visual-qa status --task TASK_ID --round 1
```

The Tester owns the Visual QA commands for tasks that require them. The Planner records cases and capture steps, and the Implementer hands off reproduction steps. The Tester captures the current candidate and runs `compare --implementation SCREENSHOT` for each required case. The Reviewer reads the current round's reports, screenshots and diffs. The Integrator reads the accepted reports. Paths passed to `--implementation` can be absolute or relative to the task resources.

Successful comparisons write `report.json`, `report.md`, the annotated diff and the heatmap under `resources/tasks/TASK_ID/evidence/round-N/visual-qa/CASE_ID/`. Collection and integration require passing evidence for every required case in the reviewed round.

## UI binding audit

UI task contracts and asset usage manifests may declare `work_mode` as `NEW_UI` or `MODIFY_EXISTING_UI`. Existing UI changes may also declare `baseline_round`, `change_scope`, and a state binding matrix. The audit records the serialized field path, GameObject hierarchy path, component, GUID, fileID, resolved asset path and sprite sub-asset name.

Build a field-level inventory from Unity YAML files:

```bash
kepler-loop asset-usage inventory --project PROJECT --output inventory.json
```

Create a modification baseline before editing:

```bash
kepler-loop asset-usage baseline --task TASK_ID --project PROJECT --file expectations.json --output resources/tasks/TASK_ID/evidence/round-003/baseline
```

Normalize a runtime binding capture and compare before and after binding graphs:

```bash
kepler-loop asset-usage snapshot --file runtime-capture.json --output runtime-bindings.json
kepler-loop asset-usage diff --before baseline/asset-bindings.json --after asset-bindings.json --change-scope change-scope.json --work-mode MODIFY_EXISTING_UI --output binding-diff.json
```

Required assets with no field-level row are reported as `MISSING_BINDING` and the gate returns `BLOCKED`. Changes outside `change_scope` are reported as `UNEXPECTED_BINDING_CHANGE`.

### Report and evidence protocol pilot

Enable the protocol when creating a new task with `kepler-loop controller --ticket ./ticket.md --ui --report-protocol`. Existing tasks keep their original contract. The pilot uses the manual adapter and a separate set of lease message schemas.

After acquiring the workspace lock, run the report commands from the task checkout with the same `--controller-root` as the Controller.

```sh
kepler-loop report-init TASK_ID --round N --agent AGENT_ID --role ROLE
kepler-loop evidence-add TASK_ID --round N --agent AGENT_ID --type log --path evidence/check.log --description "Validation output"
kepler-loop report-check TASK_ID --round N --agent AGENT_ID
kepler-loop report-finalize TASK_ID --round N --agent AGENT_ID
```

Use an absolute evidence path or one relative to task Resources. Fill in the report template before checking and use registered paths for command logs and result references. Finalization records the report digest and workspace snapshot. Controller-owned leases require the Controller to pass the complete inbox JSON with `--message` when granting or releasing a lease. Send the finalized report path and digest in `LEASE_DONE`.

If a command returns `FIX_REPORT_IN_CURRENT_SESSION`, fix the indicated field or file and finalize again before requesting release. Register changed evidence again and increase the report revision if the previous submission was finalized.

### Figma-to-Unity bindings

Run `kepler-loop binding-checklist TASK` after Intake approval. Planner maps each required `usage_id` in a sibling `*.bindings.json`, sets `binding_map_path` in the plan and registers both files as log evidence. Bindings can share a prefab and locator across multiple checklist occurrences. Intake must identify repeated occurrences with distinct IDs when their legacy metadata is identical.

The Controller pins the mapping and checklist on PLAN approval. If a revised mapping supersedes an issued Implementer assignment, stop the old native session, release its lease and run `kepler-loop requeue-binding-writer TASK --round ROUND --session SESSION`. Run `handoff-check` to generate the replacement dispatch.

Implementer runs `kepler-loop source-audit TASK --round ROUND` during the lease and registers its evidence. `source-audit --diagnose` is read-only. For runtime receivers, use the [approved Play Mode runner protocol](tools/unity/README.md) before auditing. Nested prefabs and variants that cannot be resolved from local YAML block serialized verification. The Integrator verifies the reviewed candidate. Changes to a mapped candidate's checkout require fresh verification and QA.

Partitioned Visual QA cases go in the approved contract. Static regions use declared masks. Dynamic regions can use a Controller-registered fixture capture or report their diff without gating the case. Whole-image scoring still runs, and legacy cases keep their original threshold.

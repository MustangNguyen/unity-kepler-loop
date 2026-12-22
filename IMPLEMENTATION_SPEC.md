# MienCuong Kepler Task Loop Controller

## Mục tiêu

Xây dựng framework điều phối task đa agent, dùng Kepler làm runtime cho Task, Session, Action, Resource và Worktree. Framework nhận raw ticket, chạy BA gate, điều phối batch 3–6 agent, gom report, retry/repair, integrate, verify và giữ evidence.

Kepler là execution runtime. MienCuong là orchestration layer. Không xây lại session runtime, worktree manager hoặc transcript.

## Project và stack

Project: `/home/mustang/MienCuong/kepler-loop`.

Trước khi sửa, đọc `README.md`, `src/`, `workflows/`, `roles/`, `schemas/`; giữ file hiện có và không đụng project khác.

Stack:

- Node.js 22+
- TypeScript strict
- SQLite persistent state
- YAML workflow
- Zod hoặc JSON Schema
- Git worktree
- CLI bằng Commander hoặc tương đương
- JSON structured logging
- Node test runner hoặc Vitest

Dependencies được phép thêm: `better-sqlite3`, `yaml`, `zod`, `commander`, `nanoid`, `pino`.

Không dùng microservices, Kubernetes, message broker hoặc database server cho MVP.

## Kiến trúc

```text
Raw Ticket -> BA Agent -> Task Contract -> Readiness Gate
                                     |
                         BLOCKED <---+---> READY
                                               |
                    Batch Scheduler (3–6 agents)
                                               |
                    Report Collector -> Verdict Engine
                         | PASS             | FAIL
                         v                  v
                    Integrator        Repair Round
                         |
                    Final Verify -> DONE
```

Mỗi agent sửa code dùng worktree riêng. Tester/reviewer mặc định chỉ đọc. Integrator là agent duy nhất được merge hoặc hợp nhất thay đổi.

## State machine

States:

```text
CREATED, INTAKE, BA_ANALYZING, BLOCKED, READY, DISPATCHING,
EXECUTING, COLLECTING, REVIEWING, REPAIRING, INTEGRATING,
VERIFYING, DONE, FAILED, CANCELLED
```

Transitions hợp lệ:

```text
CREATED -> INTAKE -> BA_ANALYZING
BA_ANALYZING -> BLOCKED | READY
BLOCKED -> BA_ANALYZING
READY -> DISPATCHING -> EXECUTING -> COLLECTING -> REVIEWING
REVIEWING -> REPAIRING | INTEGRATING
REPAIRING -> DISPATCHING
INTEGRATING -> VERIFYING
VERIFYING -> DONE | FAILED
```

Mọi transition ghi event với `task_id`, `from`, `to`, `reason`, `actor`, `timestamp`.

## BA gate và Task Contract

BA Agent đọc raw ticket và tạo `resources/intake/task-contract.json`.

Contract phải có:

```json
{
  "task_id": "string",
  "title": "string",
  "objective": "string",
  "priority": "low|medium|high|critical",
  "deadline": "string|null",
  "repository": {
    "path": "string",
    "base_branch": "string",
    "target_paths": ["string"]
  },
  "figma": {
    "url": "string|null",
    "frames": [{"name": "string", "node_id": "string", "viewport": "string|null"}]
  },
  "scope": ["string"],
  "out_of_scope": ["string"],
  "acceptance_criteria": [{"id": "AC-001", "description": "string", "verification": "string", "required": true}],
  "validation_commands": [{"name": "string", "command": "string", "timeout_seconds": 300}],
  "required_evidence": ["string"],
  "assumptions": ["string"],
  "blocking_questions": ["string"],
  "readiness": "READY|BLOCKED"
}
```

BA phải trả `BLOCKED` nếu thiếu repository, target path, target Figma frame cho task UI, acceptance criteria, validation command hoặc required evidence. Không tự đoán input bắt buộc.

## Resources

```text
resources/
  intake/raw-ticket.md
  intake/task-contract.json
  intake/assumptions.md
  intake/open-questions.md
  intake/readiness.json
  workflow/workflow.yaml
  workflow/agent-roster.json
  reports/round-001/agent-001.json
  evidence/round-001/test.log
  evidence/round-001/screenshots/
  final/integration-report.json
  final/evidence-manifest.json
```

`loop-state.json` chỉ controller được sửa. Mỗi agent ghi report riêng. Không lưu secret trong Resources.

## Agent roles

- **BA:** chuẩn hóa ticket, scope, acceptance, validation; không sửa code.
- **Planner:** đọc contract/repo, lập kế hoạch và chia scope; không sửa code.
- **Implementer:** sửa phần được giao trong worktree riêng, chạy validation, ghi report.
- **Tester:** chạy test/build/lint/Unity validation/screenshot; không sửa production code.
- **Reviewer:** review diff độc lập, acceptance, scope và regression; không sửa code.
- **Integrator:** đọc reports, merge, resolve conflict, final validation và evidence manifest.

## Agent report

Mọi agent phải ghi JSON có các field:

```json
{
  "task_id": "task-001",
  "round": 1,
  "agent_id": "agent-004",
  "role": "tester",
  "status": "PASS|FAIL|BLOCKED",
  "summary": "string",
  "findings": [{
    "id": "F-001",
    "severity": "critical|high|medium|low|info",
    "category": "code|test|visual|scope|environment|input",
    "file": "string|null",
    "line": "number|null",
    "message": "string",
    "suggested_action": "string"
  }],
  "commands": [{"command": "string", "exit_code": 0, "duration_ms": 1000, "log_path": "string"}],
  "evidence": [{"type": "log|screenshot|diff|commit|build|test", "path": "string", "description": "string"}],
  "changed_files": ["string"],
  "commit": "string|null",
  "next_action": "DONE|REPAIR|BLOCKED|INTEGRATE",
  "created_at": "ISO-8601"
}
```

Reject report nếu thiếu status, status không hợp lệ, evidence path không tồn tại, sai task/round hoặc duplicate report không có revision.

## Verdict

`PASS` chỉ khi acceptance criteria đã kiểm tra, reports đầy đủ, không có finding `critical`/`high`, validation pass, evidence manifest hợp lệ và integrator xác nhận.

`FAIL` khi có test/build failure, visual mismatch vượt threshold, missing behavior, scope violation hoặc high/critical finding.

`BLOCKED` khi thiếu frame, repo/path, asset/font, permission, credential hoặc môi trường không chạy được.

## Workflow YAML

```yaml
name: ui-figma-batch-v1
version: 1
intake:
  role: ba
  blocking_on_missing_input: true
execution:
  max_agents: 6
  roles: [planner, implementer, tester, reviewer]
  worktree_policy: isolated
integration:
  role: integrator
  requires: [all_required_reports, valid_evidence, no_high_findings]
repair:
  enabled: true
  max_rounds: 2
  strategy: affected_agents_only
recovery:
  resume_stopped_sessions: true
  preserve_reports: true
  idempotent_dispatch: true
```

Default: `max_agents: 6`, `max_repair_rounds: 2`, `max_retries_per_agent: 2`, timeout 1800 seconds.

## SQLite

Database: `state/loop.db`.

Tạo các bảng `tasks`, `rounds`, `agent_runs`, `findings`, `evidence`, `events`.

`tasks`: `id`, `title`, `status`, `current_round`, `created_at`, `updated_at`.

`rounds`: `id`, `task_id`, `number`, `status`, `created_at`, `finished_at`, unique `(task_id, number)`.

`agent_runs`: `id`, `task_id`, `round_id`, `agent_id`, `role`, `status`, `session_id`, `worktree_path`, `report_path`, `retry_count`, timestamps, unique `(round_id, agent_id)`.

`findings`: finding identity, task/round/run, severity, category, file, line, message, status.

`evidence`: task/round, type, path, sha256, description, timestamp.

`events`: autoincrement id, task id, event type, JSON payload, timestamp.

Mọi write phải nằm trong transaction.

## Scheduler

Scheduler phải:

- hỗ trợ 3–6 agent mỗi round;
- không vượt concurrency limit;
- không dispatch khi task chưa `READY`;
- lưu `run_id` trước khi start;
- không tạo duplicate run;
- resume được run dở;
- repair chỉ agent liên quan finding.

`dispatch` idempotent theo `(task_id, round, agent_id)`.

## Kepler Adapter

Không giả định public Kepler API khi chưa xác nhận. Tạo interface:

```ts
interface KeplerAdapter {
  createTask(input: CreateTaskInput): Promise<KeplerTask>;
  attachResource(taskId: string, resource: ResourceInput): Promise<void>;
  startAction(input: StartActionInput): Promise<KeplerSession>;
  sendPrompt(sessionId: string, prompt: string): Promise<void>;
  getSession(sessionId: string): Promise<KeplerSession>;
  stopSession(sessionId: string): Promise<void>;
  resumeSession(sessionId: string): Promise<void>;
  restartSession(sessionId: string): Promise<void>;
}
```

Implement `ManualKeplerAdapter`, `FilesystemKeplerAdapter`, `MockKeplerAdapter`.

Manual adapter sinh prompt, Custom Action instructions, worktree assignment và `kepler-dispatch.json`; không giả vờ gọi API.

Mock adapter mô phỏng create, running, stopped, resumed, failed, report arrival và restart recovery để test state machine.

Kepler-native MVP:

1. Tạo Task.
2. Attach ticket, workflow và repo.
3. Chạy BA Custom Action.
4. Xác nhận `READY`.
5. Chạy Custom Actions cho 3–6 role.
6. Agent ghi report vào Resources.
7. Controller gom report.
8. Gửi repair prompt vào session liên quan.
9. Chạy Integrator Action.
10. Lưu final evidence.

## Prompt contract

Mỗi agent prompt phải nêu rõ role, task id, round, agent id, input cần đọc, scope được phép sửa, hành động bị cấm, report path, schema path và điều kiện hoàn tất.

Agent không được sửa `loop-state.json`, ngoài scope hoặc khai báo PASS khi thiếu evidence.

## CLI

```bash
npm run dev -- init
npm run dev -- intake --ticket ./ticket.md
npm run dev -- validate-task task-001
npm run dev -- dispatch task-001 --round 1
npm run dev -- status task-001
npm run dev -- collect task-001 --round 1
npm run dev -- verdict task-001 --round 1
npm run dev -- repair task-001 --round 1
npm run dev -- integrate task-001
npm run dev -- verify task-001
npm run dev -- recover task-001
npm run dev -- export-evidence task-001
```

Mọi command phải idempotent.

## Recovery

Khi controller start:

1. mở SQLite;
2. đọc task chưa terminal;
3. đọc active runs;
4. kiểm tra reports/evidence;
5. đánh dấu stale runs;
6. resume hoặc retry theo policy;
7. không duplicate dispatch;
8. ghi recovery event.

Terminal states: `DONE`, `FAILED`, `CANCELLED`.

## Tests bắt buộc

Unit tests:

- valid/invalid state transition;
- report schema;
- readiness gate;
- verdict calculation;
- retry count;
- idempotent dispatch;
- evidence existence;
- transaction rollback.

Integration tests:

1. Ticket thiếu Figma frame -> `BLOCKED`.
2. Ticket đủ dữ liệu -> `READY`.
3. Dispatch 3 và 6 agents -> đúng số run.
4. Duplicate dispatch -> không tạo run thứ hai.
5. Agent FAIL -> repair đúng agent liên quan.
6. Tất cả PASS -> `INTEGRATING`.
7. Integrator FAIL -> `FAILED`.
8. Controller restart -> state khôi phục.
9. STOPPED session -> resume đúng run.
10. Missing evidence -> không `DONE`.
11. Invalid report -> collect thất bại.

## Definition of Done

- `npm run build` pass.
- Unit và integration tests pass.
- SQLite state tồn tại sau restart.
- BA gate hoạt động.
- Batch 3–6 agent chạy qua MockKeplerAdapter.
- ManualKeplerAdapter sinh dispatch instructions.
- Repair round hoạt động.
- Evidence manifest được tạo.
- Không duplicate dispatch.
- README có hướng dẫn chạy.
- Có sample ticket và sample workflow.

## Non-goals của MVP

- Kepler UI automation.
- Kepler plugin.
- API integration chưa được xác nhận.
- Distributed workers.
- Cloud deployment.
- Multi-user permissions.
- Billing/cost optimizer.
- Tự động merge production branch.
- Tự quyết định khi requirement mơ hồ.

## First implementation task

Implement Milestone 1 và 2 trong `/home/mustang/MienCuong/kepler-loop`, giữ file hiện có.

Tạo:

```text
src/domain/types.ts
src/state/database.ts
src/state/state-machine.ts
src/state/events.ts
src/validation/schemas.ts
src/cli.ts
tests/state-machine.test.ts
tests/schema-validation.test.ts
```

Chạy:

```bash
npm install
npm run build
npm test
```

Chưa implement Kepler API integration. Chỉ dùng MockKeplerAdapter sau khi core state và schemas hoạt động.

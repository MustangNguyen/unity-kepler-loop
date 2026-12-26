# Unity kepler loop Task Loop Controller

## Mục tiêu

Xây dựng framework điều phối task đa agent, dùng Kepler làm runtime cho Task, Session, Action và Resource. Framework nhận raw ticket, chạy BA gate, điều phối batch 3–6 agent, gom report, retry/repair, integrate, verify và giữ evidence.

Kepler là execution runtime. Unity kepler loop điều phối trên checkout hiện tại của Task. Kepler hoặc người dùng quản lý checkout đó.

## Project và stack

Project: `/home/mustang/MienCuong/kepler-loop`.

Trước khi sửa, đọc `README.md`, `src/`, `workflows/`, `roles/`, `schemas/`; giữ file hiện có và không đụng project khác.

Stack:

- Node.js 22+
- TypeScript strict
- SQLite persistent state
- YAML workflow
- Zod hoặc JSON Schema
- Git checkout hiện tại của Task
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

Mọi agent dùng cùng checkout của Task. Checkout có thể là worktree có sẵn hoặc thư mục repository trên nhánh gốc. Các bước ghi và mở Unity chạy tuần tự; các bước chỉ đọc có thể chạy song song khi không xung đột lock. Integrator hoàn thiện thay đổi trên chính checkout đó.

## Workspace contract

Controller phát hiện checkout từ môi trường làm việc hiện tại của Task:

```bash
git rev-parse --show-toplevel
git branch --show-current
git status --short
```

Lưu vào task state:

```json
{
  "workspace": {
    "path": "/path/to/current/checkout",
    "branch": "feature/ui-task",
    "mode": "worktree|root-branch",
    "managed_by": "kepler|user"
  }
}
```

`mode` và `managed_by` dùng để audit. Thay đổi file và commit không làm đổi workspace contract. Chỉ định cùng `workspace.path` cho mọi session; không tự tìm hoặc tạo checkout khác.

Controller và các agent không được dùng `git worktree add`, `git worktree remove`, `git checkout`, `git switch` hoặc `git branch -D`. Mọi thao tác tạo, chuyển hoặc dọn checkout/branch thuộc Kepler hoặc người dùng.

Trước mỗi agent, preflight kiểm tra path còn tồn tại, Git root và branch khớp task state, session đang ở đúng checkout và các lock cần thiết còn trống. Nếu checkout hoặc branch đổi, ghi `status = BLOCKED` và `reason = WORKSPACE_CHANGED`; không tự chuyển lại. Nếu lock bận, hoãn agent đến khi được giải phóng.

| Lock | Role và hành vi |
| --- | --- |
| `read` | BA, planner, reviewer, tester chỉ chạy lệnh đọc/kiểm thử không dùng Unity. Nhiều reader được chạy cùng lúc. |
| `write` | Implementer, repairer, integrator. Giữ lock khi sửa checkout; không chạy cùng reader hay writer khác trên cùng path. |
| `unity` | Tester hoặc bất kỳ agent nào mở Editor hoặc gọi Unity MCP. Giữ lock trong suốt thao tác; không chạy đồng thời với tác vụ ghi hoặc Unity khác trên checkout. |

Ghi commit, diff và evidence của các bước ghi vào Task Resources. Lock chỉ điều phối các agent dùng cùng controller; preflight không ngăn người dùng hoặc công cụ bên ngoài thay đổi checkout.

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
Task chưa terminal -> BLOCKED (WORKSPACE_CHANGED)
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

`repository.base_branch` mô tả base của ticket nếu có. Dữ liệu quyết định checkout thực thi là workspace contract trong task state; `base_branch` không phải lệnh chuyển nhánh.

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
- **Implementer:** sửa phần được giao với write lock trên checkout đã ghim, chạy validation, ghi report.
- **Tester:** chạy test/build/lint/Unity validation/screenshot; không sửa production code.
- **Reviewer:** review diff độc lập, acceptance, scope và regression; không sửa code.
- **Repairer:** sửa các finding được giao với write lock trên cùng checkout, chạy lại validation.
- **Integrator:** đọc reports, hoàn thiện thay đổi trên cùng checkout với write lock, chạy final validation và tạo evidence manifest.

Workflow UI mới có hai cổng bổ sung: [Bàn giao kế hoạch và tự kiểm trước QA](IMPLEMENTATION_HANDOFF_SPEC.md).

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
  workspace_policy: current_task_checkout
  workspace_owner: kepler_or_user
  create_worktrees: false
  switch_branches: false
integration:
  role: integrator
  requires: [passing_qa_for_current_candidate, passing_check_receipts, valid_evidence]
repair:
  enabled: true
recovery:
  preserve_reports: true
  idempotent_dispatch: true
```

Default: `max_agents: 6`, `max_retries_per_agent: 2`, timeout 1800 seconds. Repair rounds continue until the batch passes or reaches a terminal failure.

## SQLite

Database: `state/loop.db`.

Tạo các bảng `tasks`, `rounds`, `agent_runs`, `findings`, `evidence`, `events`.

`tasks`: `id`, `title`, `status`, `current_round`, `created_at`, `updated_at`. Workspace contract và workspace lock được lưu bền vững trong SQLite.

`rounds`: `id`, `task_id`, `number`, `status`, `created_at`, `finished_at`, unique `(task_id, number)`.

`agent_runs`: `id`, `task_id`, `round_id`, `agent_id`, `role`, `status`, `session_id`, `report_path`, `retry_count`, timestamps, unique `(round_id, agent_id)`. Workspace dùng chung lấy từ task state.

`findings`: finding identity, task/round/run, severity, category, file, line, message, status.

`evidence`: task/round, type, path, sha256, description, timestamp.

`events`: autoincrement id, task id, event type, JSON payload, timestamp.

Mọi write phải nằm trong transaction.

## Scheduler

Scheduler phải:

- hỗ trợ 3–6 agent mỗi round;
- không vượt concurrency limit;
- không dispatch khi task chưa `READY`;
- kiểm tra checkout thực tế của từng session và cấp lock theo role trước khi agent làm việc;
- lưu `run_id` trước khi start;
- không tạo duplicate run;
- tạo session mới cho mỗi agent ở mỗi round, kể cả repair và integration;
- chỉ resume session của đúng run đang dở trong round hiện tại;
- từ chối ID session đã gắn với round khác của cùng task;
- repair giao các vai trò liên quan đến finding; vòng có Implementer luôn có cả Tester và Reviewer; chuyển giao qua contract, checkout, report và evidence liên quan, không mang theo lịch sử chat.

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

Manual adapter sinh prompt, Custom Action instructions, workspace contract và `kepler-dispatch.json`; không giả vờ gọi API.

Mock adapter mô phỏng create, running, stopped, resumed, failed, report arrival và restart recovery để test state machine.

Kepler-native MVP:

1. Tạo Task.
2. Attach ticket, workflow và repo.
3. Chạy BA Custom Action.
4. Xác nhận `READY`.
5. Chạy Custom Actions cho 3–6 role trên checkout hiện tại. Preflight và lock áp dụng cho từng phiên.
6. Agent ghi report vào Resources.
7. Controller gom report.
8. Gửi repair prompt vào session liên quan.
9. Chạy Integrator Action.
10. Lưu final evidence.

## Prompt contract

Mỗi agent prompt phải nêu rõ role, task id, round, agent id, workspace dùng chung, preflight và lock, input cần đọc, scope được phép sửa, hành động bị cấm, report path, schema path và điều kiện hoàn tất.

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
- workspace discovery trên checkout gốc và worktree có sẵn;
- path hoặc branch đổi -> `BLOCKED / WORKSPACE_CHANGED`;
- read lock chạy song song, write và Unity lock loại trừ xung đột.

Integration tests:

1. Ticket thiếu Figma frame -> `BLOCKED`.
2. Ticket đủ dữ liệu -> `READY`.
3. Dispatch 3 và 6 agents -> đúng số run.
4. Duplicate dispatch -> không tạo run thứ hai.
5. Agent FAIL -> repair đúng agent liên quan. Có Implementer thì có cả Tester và Reviewer.
6. Tất cả PASS -> `INTEGRATING`.
7. Integrator FAIL -> `REPAIR_REQUIRED`, task giữ `INTEGRATING` để `repair` tiếp.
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
- Root branch và worktree có sẵn dùng cùng quy trình; controller không thay đổi branch hoặc cấu trúc worktree.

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
- Worktree manager, provisioning, cleanup và worktree riêng cho từng agent.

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

Workspace discovery, guard và lock nằm trong `src/workspace/discovery.ts`, `src/workspace/guard.ts`, `src/workspace/locks.ts`. Kiểm tra bằng `tests/workspace-guard.test.ts`.

## Kepler integration acceptance

- **MVP-1:** Core orchestration runs through the mock adapter.
- **MVP-2:** The CLI prepares Task Resources and dispatch instructions for Kepler.
- **MVP-3:** A Controller session inside a Kepler Task accepts a ticket, passes the BA gate, and coordinates a batch of 3–6 real agents using Kepler's workspace MCP. Acceptance requires a live run with real session IDs and collected reports.
- **MVP-4:** A direct adapter starts work from outside Kepler once a supported external interface is confirmed.

File generation, mock dispatch, and a prepared Controller prompt do not satisfy the live-session acceptance criterion.

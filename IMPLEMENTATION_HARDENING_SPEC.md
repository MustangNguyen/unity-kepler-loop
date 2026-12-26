# Spec triển khai: Siết bằng chứng, gỡ khoá chết và gọn luồng điều khiển

**Trạng thái:** Chưa triển khai. Làm trọn trong một lượt, theo thứ tự ở mục 8.

**Mục tiêu**

1. Task chỉ tới `DONE` khi CLI tự xác nhận được lệnh kiểm đã chạy và đúng bản code đó đã qua QA.
2. Lỗi sửa được thì sửa tại chỗ, không phải tạo task mới.
3. Controller hỏi một lệnh để biết việc tiếp theo.

## 1. Hiện trạng cần sửa

"Tái hiện" là đã chạy trên repo tạm với bản build hiện tại. "Đọc code" là chưa chạy.

| Mã | Lỗi | Bằng chứng |
| --- | --- | --- |
| A1 | Lệnh kiểm thật sự exit 1, Integrator khai `exit_code: 0`, task vẫn `DONE` | Tái hiện |
| A2 | Code sửa ở vòng repair tới `DONE` mà Reviewer của task đó chưa xem | Tái hiện |
| A3 | Integrator sửa code sau QA, task không có binding map vẫn có thể `DONE` | Đọc code |
| A4 | Role chỉ đọc sửa file vốn đã dirty mà không bị phát hiện | Tái hiện |
| A5 | `asset-import` ghi vào `Assets/` khi không có task và lease | Tái hiện |
| A6 | UGUI audit từ plan: anchor sai vẫn `PASS`. `Sliced` khai đúng border, node ở prefab thứ hai và node runtime đều `FAIL` | Tái hiện |
| A7 | File audit UGUI cũ hoặc thiếu `task_id` vẫn qua cổng. `--runtime-evidence` chỉ cần file tồn tại | Đọc code |
| B1 | Chạy lệnh từ thư mục con khoá task vĩnh viễn | Tái hiện |
| B2 | Report Integrator sai cú pháp JSON đưa task vào `FAILED`, không sửa được | Tái hiện |
| B3 | Controller root trong checkout làm fingerprint toàn repo đổi sau mỗi lệnh | Tái hiện |
| C1 | `--project C:\...` bị hiểu là project ID, index ghi vào project Unity | Tái hiện |
| C2 | Lỗi ghi evidence Visual QA bị nuốt, kết nối SQLite không đóng, 3 test hỏng | Tái hiện |
| C3 | Quên `--round` thì nhiều lệnh dùng vòng 1 | Đọc code |
| C4 | Prompt staged nào cũng nhắc "Ticket 213" | Đọc code |
| C5 | `workflow.yaml` ghi `max_rounds: 2` nhưng không code nào đọc | Đọc code |

## 2. Quyết định chung

- **Phiên bản chính sách:** task mới ghi event `TASK_POLICY {version: 2}` lúc `intake` hoặc `controller`. Hàm `policyVersion(db, taskId)` trả 1 khi không có event.
- **Phạm vi chính sách 2:** `run-checks`, độ phủ QA (mục 3.2) và cổng UGUI chặt (mục 3.5). Task cũ giữ các cổng cũ để không hỏng giữa chừng. Các sửa lỗi còn lại áp dụng cho mọi task.
- **Fail closed:** thiếu dữ liệu để xác nhận thì không cho qua, và thông báo phải nêu lệnh cần chạy tiếp.
- **Database:** chỉ thêm cột có thể null và loại event mới. Không đổi hoặc xoá dữ liệu cũ.
- **Giới hạn của bảo đảm:** agent có quyền ghi thẳng vào SQLite của Controller thì vẫn giả được receipt. Spec này chặn khai sai trong report, không chặn agent cố ý phá state.

### Digest của candidate

Thêm `candidateDigest(workspace, targetPaths)` vào `src/workspace/evidence.ts`. Digest phụ thuộc nội dung file, không phụ thuộc HEAD, nên commit cùng nội dung không làm mất kết quả QA.

1. Lấy file tracked trong phạm vi bằng `git ls-files -s -z` và file untracked bằng `git ls-files -o --exclude-standard -z`.
2. File tracked không đổi dùng blob ID có sẵn. File đã đổi hoặc untracked được băm bằng `git hash-object --stdin-paths`, theo lô.
3. Bỏ file đã xoá. Băm danh sách `[path, mode, blob]` đã sắp xếp.
4. Đường dẫn chứa ký tự xuống dòng thì báo lỗi, không bỏ qua.

`targetPaths` luôn là `effectiveTargetPaths(resources, contract)`. Giữ nguyên `workspaceFingerprint` cho các cổng hiện có.

## 3. Nhóm A: Bằng chứng

### 3.1 `run-checks` (A1)

```text
kepler-loop run-checks TASK_ID [--name NAME] [--unity]
```

Controller chạy sau khi `collect` trả PASS và trước `integrate`. CLI thực thi, Controller không tự chạy lệnh kiểm.

1. Yêu cầu task ở `REVIEWING` hoặc `INTEGRATING`, contract đã duyệt, không còn lock của agent.
2. Giữ lock với `agent_id = controller-checks`. Mode là `write`, hoặc `unity` khi có `--unity`. Nhả trong `finally`.
3. In tên và nội dung lệnh ra stderr. Chạy tuần tự từng `validation_commands` bằng shell, `cwd` là checkout, theo `timeout_seconds`. Dùng cùng cách gọi shell với [`runtime-binding-capture`](src/assets/runtime-binding-capture.ts).
4. Bỏ qua lệnh tên `runtime-binding-capture` khi contract có binding runtime, như quy tắc hiện tại.
5. Ghi log vào `evidence/round-NNN/checks/<name-đã-làm-sạch>-<uuid>.log`.
6. Ghi event `CHECK_RECEIPT` gồm: `round`, `name`, `command_sha256`, `candidate_digest`, `status`, `exit_code`, `duration_ms`, `log_path`, `log_sha256`.
7. Tính lại digest sau mỗi lệnh. Nếu đổi, ghi `FAIL` với lý do `CHECKOUT_MUTATED` và dừng.

- **Dùng lại:** lệnh đã có receipt PASS cùng `command_sha256` và `candidate_digest` thì không chạy lại, kể cả ở vòng khác. `--name` chỉ chạy một lệnh.
- **Timeout:** trên Windows phải dừng cả cây tiến trình do lệnh tạo ra, bằng `taskkill /T /F` với PID mà CLI vừa khởi chạy. Trên POSIX dùng process group. Vì vậy dùng `spawn` bất đồng bộ thay cho `spawnSync`.
- **CLI chết giữa chừng:** lưu PID và hostname trong event `CHECK_RUN_STARTED`. Lần chạy sau chỉ thu hồi lock `controller-checks` khi cùng máy và PID không còn sống. Trường hợp khác trả `LOCK_BUSY`.
- **Exit code của CLI:** 0 khi tất cả PASS, 2 khi có FAIL.

**Các cổng dùng receipt (chính sách 2):**

- `integrate` và `verify` yêu cầu mọi lệnh có receipt PASS khớp candidate hiện tại, và log còn đúng `log_sha256`.
- `repair` nhận receipt FAIL của candidate hiện tại làm lý do sửa, dù verdict các report là PASS. Nội dung log và tên lệnh được đưa vào instruction.
- `commands` trong report Integrator không còn bắt buộc. Prompt bảo Integrator đọc receipt và không chạy lại lệnh đã PASS.

### 3.2 Độ phủ QA (A2, A3)

Ghi `candidate_digest` vào event `HANDOFF_RELEASE` của mọi slot. Thêm `assertQaCoverage(db, context)`:

- Với `tester` và `reviewer`, tìm report đã được `REPORT_ACCEPTED` gần nhất của mỗi role.
- Report phải PASS và release tương ứng phải có `candidate_digest` bằng candidate hiện tại.
- Thiếu thì trả `QA_COVERAGE_MISSING`, kèm role còn thiếu.

Gọi ở `integrate` và `verify`. Report của vòng trước dùng lại được khi candidate chưa đổi.

Danh sách role của vòng repair và `retry-blocked`: **có `implementer` thì luôn có `tester` và `reviewer`**. Khi chỉ Tester bị BLOCKED và code không đổi, vẫn chỉ chạy lại Tester.

### 3.3 Integrator không đổi candidate (A3)

`verify` so candidate hiện tại với candidate đã qua QA. Nếu khác, trả `REPAIR_REQUIRED` theo mục 4.2. Prompt Integrator đổi từ "Finalize the candidate" thành xác minh, được commit nhưng không đổi nội dung trong phạm vi.

### 3.4 Lock đọc và import asset (A4, A5)

- **Lock đọc:** thêm cột `content_before` vào `workspace_locks`, lưu `workspaceFingerprint(workspace, ['.'])` khi cấp lock đọc. Lúc nhả, khác giá trị này là `ROLE_VIOLATION`. Lock cũ có giá trị null dùng cách so hiện tại.
- **`asset-import`:** yêu cầu `--task` và `--token`. Token phải thuộc lock `write` hoặc `unity` còn hiệu lực trên đúng checkout. Mở database chỉ đọc, giống các lệnh report.
- **Import thủ công ngoài task:** dùng `--standalone`. Từ chối nếu checkout đang có bất kỳ lock nào. Hai chế độ không dùng chung.
- `asset-resolve` không đổi. Cập nhật prompt Implementer để truyền token.

### 3.5 UGUI audit (A6, A7)

Sửa `auditUguiPlan` để dùng trực tiếp kiểu `UguiPlan`:

- Nhóm node theo `scene_or_prefab` và audit từng nguồn. Trạng thái chung lấy mức nặng nhất: `BLOCKED`, rồi `FAIL`, rồi `PASS`.
- Truyền `rect_transform` và `clip`, có chuyển đổi kiểu. Trường plan đã khai mà audit không kiểm được phải trả `BLOCKED` kèm tên trường.
- Border dạng mảng theo thứ tự Unity: `[left, bottom, right, top]`. Ghi thứ tự này vào schema và tài liệu.
- Node `authoring.kind = runtime` không kiểm trong YAML. Chúng được kiểm bằng `validateRuntimeUguiEvidence`.
- `--runtime-evidence` phải qua hàm kiểm đó. File chỉ tồn tại là chưa đủ.
- Node có `operation: remove` đạt khi không còn trong nguồn.

File audit thêm `round`, `plan_sha256` và `candidate_digest`. Với chính sách 2, cổng IMPLEMENT kiểm ba trường này, rồi **tự chạy lại audit** từ plan đã duyệt và dùng kết quả đó để quyết định.

## 4. Nhóm B: Gỡ khoá chết

### 4.1 Sai thư mục khác với checkout đã đổi (B1)

| Tình huống | Kết quả |
| --- | --- |
| Đang ở thư mục con của đúng checkout | Chấp nhận, dùng gốc checkout |
| Đang ở checkout khác | Lỗi `WRONG_CHECKOUT`, không đổi trạng thái task |
| Checkout đã gán bị mất, detached hoặc đổi branch | `BLOCKED/WORKSPACE_CHANGED` như hiện tại |

Lỗi `WRONG_CHECKOUT` nêu đường dẫn đúng. Thứ tự kiểm: xét checkout đã gán trước, rồi mới xét thư mục đang chạy.

Lệnh mới `workspace-resume TASK_ID` đưa task `WORKSPACE_CHANGED` về trạng thái trước khi bị chặn, lấy từ trường `from` của event chuyển trạng thái. Chỉ chạy khi đường dẫn và branch đã khớp lại. Lệnh không khôi phục file. Các cổng sau vẫn tự kiểm nội dung. `ROLE_VIOLATION` không dùng lệnh này.

### 4.2 `verify` có kết quả sửa được (B2)

`verify` kiểm xong mới chuyển trạng thái và mới gọi `collectReports`.

| Kết quả | Khi nào | Trạng thái task | Bước tiếp |
| --- | --- | --- | --- |
| `REWORK` | Report sai cú pháp hoặc schema, thiếu evidence, thiếu acceptance result, report đổi sau khi nhả lock, Integrator báo BLOCKED | Giữ `INTEGRATING` | Cùng phiên Integrator lấy lease mới và nộp lại |
| `CHECKS_REQUIRED` | Thiếu receipt khớp candidate | Giữ `INTEGRATING` | `run-checks` |
| `REPAIR_REQUIRED` | Candidate đổi sau QA, receipt FAIL, Integrator báo FAIL, lỗi provenance hoặc Visual QA | Giữ `INTEGRATING` | `repair` |
| `DONE` | Tất cả đạt | `VERIFYING` rồi `DONE` | Kết thúc |

- `repair` nhận task `INTEGRATING` khi `verify` vừa trả `REPAIR_REQUIRED` cho đúng candidate hiện tại. Thêm chuyển trạng thái `INTEGRATING → REPAIRING`, có kiểm điều kiện như `EXECUTING → REPAIRING`.
- Vòng mới gồm Implementer, Tester và Reviewer.
- Lưu kết quả gần nhất vào event `VERIFY_RESULT` để `next` và `recover` đọc lại.
- Ba kết quả chưa đạt trả exit code 2.
- Lỗi hệ thống như SQLite hoặc hết đĩa được ném ra ngoài và không đổi trạng thái.
- Task đã `FAILED` từ trước giữ nguyên.

Thêm `cancel TASK_ID --reason TEXT` để kết thúc task chủ động. Từ chối khi còn lock. Chỉ đổi trạng thái, không xoá dữ liệu.

### 4.3 Controller root trong checkout (B3)

Khi tạo task mới, CLI ghi `.gitignore` chứa `*` vào `state/` và `resources/tasks/` của controller root nếu chưa có. Cách này không sửa `.gitignore` hay `.git/info/exclude` của project.

Nếu controller root nằm trong checkout và còn task chưa kết thúc, việc thêm file sẽ đổi fingerprint của task đó. Khi ấy CLI không ghi, chỉ trả cảnh báo kèm danh sách task đang chạy.

## 5. Nhóm C: Windows và lỗi vặt

- **C1:** thêm `resolveProject(value, stateRoot)` và dùng ở mọi lệnh `asset-*`. Giá trị là đường dẫn nếu tuyệt đối, có `/` hoặc `\`, hoặc là thư mục tồn tại. Còn lại là project ID và phải tra được `repository_root` trong `project.json`. Luôn truyền `stateRoot` khi import. Nếu gốc project có `asset-index.json` do lỗi cũ tạo ra thì cảnh báo, không tự xoá.
- **C2:** đóng database trong `finally`. Kết quả so ảnh thêm `evidence_registered` và lý do khi ghi thất bại. Verdict ảnh giữ nguyên.
- **C3:** `--round` mặc định là `current_round` của task cho `visual-qa compare`, `visual-qa batch`, `ugui-audit`, `asset-usage baseline` và các lệnh theo vòng. Task chưa có vòng nào thì dùng 1. `dispatch` không có `--round` dùng vòng kế tiếp khi task sẵn sàng.
- **C4:** bỏ "Ticket 213". Chuyển câu "existing popup merge" thành quy tắc chung: giữ hành vi và nguồn dữ liệu hiện có khi sửa UI cũ.
- **C5:** bỏ các khoá không được thực thi khỏi hai file YAML và ghi rõ đây là tài liệu mô tả. Repair sau QA vẫn không giới hạn vì README và test hiện có quy định vậy. Từ vòng repair thứ ba, kết quả có `repair_count` và cảnh báo để Controller báo người dùng.

## 6. Lệnh `next`

```text
kepler-loop next TASK_ID
```

Lệnh chỉ đọc, chạy lại bao nhiêu lần cũng được:

```json
{
  "task_id": "ui-1", "status": "EXECUTING", "round": 2,
  "action": "START_SESSION",
  "slots": [{ "agent_id": "agent-002", "role": "implementer", "prompt_path": "..." }],
  "command": ["record-sessions", "ui-1", "--round", "2"],
  "reason": "Plan đã được chấp nhận."
}
```

Xét từ trên xuống, dòng đầu tiên khớp được dùng:

| Điều kiện | `action` | `command` |
| --- | --- | --- |
| Task đã kết thúc | `NONE` | Không có |
| `WORKSPACE_CHANGED` | `ASK_USER` | `workspace-resume` |
| Bị chặn vì lý do khác | `ASK_USER` | `retry-blocked` nếu là `AGENT_BLOCKED` |
| Đang intake | `RUN_INTAKE` | `validate-task` |
| Còn agent giữ lock | `WAIT` | Không có |
| `READY` | `RUN` | `dispatch` |
| `REPAIRING` hoặc `DISPATCHING` chưa có manifest | `RUN` | `handoff-check` |
| Có slot đã chuẩn bị, chưa có phiên | `START_SESSION` | `record-sessions` |
| Phiên đã ghi nhưng chưa có report | `WAIT` | Không có |
| Đã có report và đã nhả lock | `RUN` | `handoff-check`, hoặc `collect` khi chặng là `COLLECT` |
| `REVIEWING`, verdict hoặc receipt FAIL | `RUN` | `repair` |
| `REVIEWING`, thiếu receipt | `RUN` | `run-checks` |
| `REVIEWING`, đủ điều kiện | `RUN` | `integrate` |
| `INTEGRATING` | `RUN` | Theo `VERIFY_RESULT`, mặc định `verify` |

- Trả `command` dạng mảng để tránh lỗi quote giữa Bash và PowerShell. Controller tự thêm tiền tố CLI có trong `controller.md`.
- `next` dùng lại các hàm quyết định sẵn có và không ghi event. Hàm nào đang ghi, như `prepareSources` trong `stageView`, phải tách phần chỉ đọc trước.
- Viết lại phần điều phối trong `controller.md` thành vòng lặp: gọi `next`, làm đúng một `action`, lặp lại. Giữ hướng dẫn lease và đối chiếu phiên khi restart. `refresh-controller` phải nâng cấp được cả prompt định dạng cũ.

## 7. Ngoài phạm vi

- **Tách Reviewer chạy song song với Tester:** cần đổi luật lock giữa đọc và Unity.
- **Luồng rút gọn không có Planner:** cần số liệu từ task thật trước khi chọn điều kiện.
- **Adapter Kepler tự mở phiên:** chưa có giao diện ngoài được hỗ trợ.

## 8. Thứ tự triển khai

| Bước | Nội dung | File chính |
| --- | --- | --- |
| 1 | C2, C1, C3, C4 | `visual-qa.ts`, `cli.ts`, `assets-resolver.ts`, `controller-session.ts` |
| 2 | B1, B3, `cancel` | `guard.ts`, `state-machine.ts`, `database.ts`, `cli.ts` |
| 3 | `TASK_POLICY`, `candidateDigest`, A4, A5 | `evidence.ts`, `locks.ts`, `handoff.ts`, `cli.ts` |
| 4 | A1 | `src/orchestration/checks.ts` mới, `finalize.ts`, `cli.ts` |
| 5 | A2, A3, B2 | `finalize.ts`, `handoff.ts`, `report-protocol.ts`, `cli.ts` |
| 6 | A6, A7 | `ugui-audit.ts`, `ugui-plan.ts`, `handoff.ts` |
| 7 | `next`, prompt, C5 | `src/orchestration/next.ts` mới, `controller-session.ts`, `adapters/kepler.ts`, `workflows/` |
| 8 | README và các spec liên quan | Tài liệu |

`report-protocol.ts` đang lặp lại phần kiểm Integrator của `finalize.ts`. Bước 5 gộp hai nơi vào một hàm dùng chung.

Sau mỗi bước chạy build và các file test liên quan. Chỉ sang bước sau khi đã xanh.

## 9. Kiểm thử

### Test hiện có phải đổi

| Test | Đổi thành |
| --- | --- |
| `full-loop`: missing integration evidence | `REWORK`, sửa evidence rồi tới `DONE` |
| `full-loop`: changed bytes after integration | `REPAIR_REQUIRED`, không tới `DONE` |
| `full-loop`: failed review repairs affected roles | Vòng repair có cả Tester |
| `full-loop`: past three rounds | Vẫn tiếp tục được, thêm cảnh báo |
| `handoff`: các ca repair, retry và protocol | Cập nhật danh sách role và bước `run-checks` |

Không đổi các test khác để cho qua. Nếu có test khác hỏng, xem đó là hồi quy cho tới khi chứng minh ngược lại.

### Test mới

| Mã | Ca bắt buộc |
| --- | --- |
| A1 | Lệnh exit 1 nhưng report khai 0 thì không `DONE`. Timeout dừng cả tiến trình con. Receipt cũ mất hiệu lực khi code đổi. Lệnh tự sửa checkout bị FAIL. Log bị sửa thì không qua |
| A2 | Tester FAIL, code sửa, thiếu Reviewer thì không `integrate` được. Candidate không đổi thì dùng lại được PASS cũ |
| A3 | Commit cùng nội dung vẫn qua. Sửa một byte sau QA thì không qua |
| A4 | Planner sửa file dirty bị `ROLE_VIOLATION` |
| A5 | Không token, token đọc, token của checkout khác đều bị từ chối và không ghi file |
| A6 | Đủ năm ca đã tái hiện: plan cơ bản, `Sliced` đúng, anchor sai, prefab thứ hai, node runtime |
| A7 | Audit của vòng hoặc plan cũ bị từ chối. File `PASS` viết tay không qua khi prefab sai |
| B1 | Thư mục con chạy được. Checkout khác không đổi trạng thái. Đổi branch rồi trả lại thì resume được |
| B2 | JSON sai, sửa trong cùng phiên rồi tới `DONE` |
| B3 | Fingerprint toàn repo không đổi sau lệnh của Controller. Có task đang chạy thì không ghi `.gitignore` |
| C1 | Đường dẫn Windows, đường dẫn POSIX và project ID. Không có file lạ trong project |
| C2 | Xoá được thư mục state ngay sau khi so ảnh lỗi ghi evidence |
| `next` | Mỗi dòng của bảng một ca. Database không đổi sau khi gọi. Đi hết một vòng chuẩn và một vòng repair chỉ bằng `next` |
| Tương thích | Database tạo bằng code cũ mở được. Task chính sách 1 vẫn hoàn thành theo cổng cũ |

### Cách chạy nhanh

`handoff.test.ts` mất khoảng 129 giây và `full-loop.test.ts` khoảng 80 giây trên máy này. Tách hai file theo từng kịch bản, đưa phần `setup` vào `tests/helpers/` để Node chạy song song. Giữ đủ mọi ca.

## 10. Hoàn thành khi

- `npm run build` và toàn bộ `npm test` đạt trên Windows, gồm 3 test Visual QA đang hỏng.
- Mọi ca "Tái hiện" ở mục 1 chạy lại và cho kết quả mới.
- README khớp với lệnh và hành vi thực tế.
- Báo cáo cuối nêu rõ phần nào chưa được thử trong phiên Kepler hoặc Unity thật.
- Không commit hoặc push nếu chưa được yêu cầu.

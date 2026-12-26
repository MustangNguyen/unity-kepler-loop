# Spec bổ sung: Bàn giao kế hoạch và tự kiểm trước QA

**Trạng thái:** Đã triển khai và kiểm thử qua CLI. Chưa xác nhận bằng phiên Kepler thật. Phạm vi đầu tiên là task UI mới tạo bằng `controller --ui`. Lưu phiên bản workflow trên task lúc bootstrap; task cũ, task general và vòng Integrator giữ luồng hiện tại.

**Mục tiêu:** Implementer biết phải ghép gì, giữ hành vi nào và tự kiểm gì. Sửa lỗi thấy được ngay trong phiên triển khai. Tester và Reviewer bắt đầu khi đã có ứng viên vượt qua các kiểm tra cơ bản; hai vai trò vẫn kiểm độc lập.

## 1. Điều cần đổi

Trước thay đổi, [Controller](src/orchestration/controller-session.ts) dặn chạy Planner trước Implementer và chờ writer nhả lock trước QA. Nhưng [scheduler](src/orchestration/scheduler.ts) chuẩn bị cả vòng cùng lúc, [prompt mặc định](src/adapters/kepler.ts) không trỏ tới plan, và `record-sessions` yêu cầu ID của cả vòng. [Collect](src/orchestration/finalize.ts) mới kiểm bộ report đầy đủ. Workflow mới bổ sung hai cổng vào cùng một round:

| Chặng | Agent được mở | Điều kiện qua chặng |
| --- | --- | --- |
| Plan | Planner | Report Planner `PASS`, kế hoạch hợp lệ, đã nhả lock. |
| Triển khai | Implementer | Report Implementer `PASS`, đủ kết quả tự kiểm bắt buộc trên bản đang bàn giao, đã nhả lock. |
| QA độc lập | Tester, Reviewer theo roster | `collect` chạy khi các agent trong vòng đã nộp report và nhả lock. Dùng verdict và cổng Visual QA hiện có. |

## 2. Planner bàn giao gì

Planner viết `reports/round-NNN/<planner-id>.plan.json` trong resources của task và ghi đường dẫn vào `evidence` của report chuẩn, với `type: "log"`. Tài liệu Markdown, ảnh mẫu hoặc ghi chú khảo sát có thể đính kèm khi hữu ích. Plan chỉ cần nêu:

- **Mục tiêu và điểm ghép:** Người dùng mở UI từ đâu, ghép vào màn hay luồng nào, trạng thái nào cần triển khai.
- **Việc cần làm:** Các bước chính theo thứ tự, phần cần thay đổi và hành vi phải giữ. Ví dụ: ghép màn vào lối vào Dex hiện có, giữ thao tác đóng và mở lại.
- **Mẫu và asset:** Mẫu ứng với từng trạng thái, phần có thể tái dùng, phần còn thiếu và ảnh hưởng nếu thiếu. Tham chiếu nguồn Figma đã được duyệt.
- **Danh sách tự kiểm:** Mỗi mục có ID, tiêu chí nghiệm thu liên quan, thao tác và kết quả mong đợi, evidence cần lưu. Tách mục bắt buộc trước bàn giao khỏi kiểm tra độc lập mở rộng của QA. Ví dụ: mở từ nút thật, đổi tab, cuộn một lượt, đóng rồi mở lại, so ảnh các trạng thái bị ảnh hưởng.

Schema mới cần có `schema_version`, `task_id`, `round`, `planner_agent_id`, `contract_sha256`, `target_paths` và các mục trên. Mỗi mục kiểm có `id`, `acceptance_ids`, `method`, `expected`, `evidence_type` và `stage: "self_check" | "independent_qa"`. `method` có thể tham chiếu tên lệnh từ contract hoặc mô tả thao tác. CLI từ chối ID trùng, tiêu chí/lệnh không có trong contract, `target_paths` ngoài phạm vi, đường dẫn evidence không hợp lệ và plan thiếu mục tự kiểm. Mỗi tiêu chí nghiệm thu bắt buộc phải xuất hiện trong ít nhất một mục kiểm. Nếu một tiêu chí chỉ kiểm được ở QA độc lập, Planner ghi lý do trong mục đó.

Task contract đã duyệt vẫn là nguồn quyết định phạm vi, yêu cầu và lệnh kiểm. Planner không được nới phạm vi, hạ ngưỡng Visual QA hay sửa contract. Thiếu đầu vào bắt buộc thì báo `BLOCKED` và ghi điều cần giải quyết. Planner giữ read lock; không mở Unity.

## 3. Implementer làm và tự kiểm gì

Prompt Implementer phải có đường dẫn plan đã được chấp nhận, report Planner, contract và nơi ghi evidence. Agent đọc plan trước khi sửa, làm theo phạm vi được duyệt, rồi chạy mọi mục `self_check`. Khi cần Unity, lấy lock bằng `agent-lock ... --unity` trước khi mở Editor hoặc gọi Unity MCP. Giữ cổng asset resolver hiện có.

Với UI, kiểm tra trên màn và lối vào đang dùng trong ứng dụng. Kiểm các trạng thái bị ảnh hưởng theo plan; khi có mục so ảnh, dùng đúng mẫu và viewport đã duyệt. Sửa lỗi trong phạm vi ngay khi thấy, rồi chạy lại các mục bị ảnh hưởng. Lưu ảnh, log và đo nhanh Visual QA ở thư mục evidence của Implementer; không ghi đè kết quả Visual QA dùng cho `collect`.

Bổ sung trường `self_checks` vào cả schema runtime và JSON schema của report. Chỉ bắt buộc trường này với Implementer trong workflow mới. Mỗi mục có `id`, `status: "PASS" | "FAIL" | "BLOCKED"` và `evidence_path`; kết quả chưa đạt kèm nguyên nhân. Mục `PASS` phải có evidence tồn tại, đúng loại theo plan và được liệt kê trong `evidence`. Report kèm `plan_sha256` của bản đã đọc. Mục chưa chạy vì thiếu môi trường/dữ liệu ghi `BLOCKED`, không ghi `PASS`. Nếu một mục còn `FAIL` hoặc `BLOCKED`, report không được `PASS`. Agent ghi report trước khi nhả lock.

Khi Implementer nhả lock, dùng lại cơ chế snapshot ở `src/workspace/evidence.ts` để ghi fingerprint checkout và digest report, như Integrator đang làm. Cổng QA đối chiếu lại hai giá trị khi mở Tester/Reviewer và trước `collect`. Bản sửa hoặc report đã thay đổi thì phải chấp nhận lại kết quả tự kiểm cho bản mới; không dùng ảnh hoặc log cũ để mở cổng.

Tester kiểm lại hành vi và các case Visual QA bắt buộc theo contract; Reviewer đối chiếu diff, phạm vi và regression. Cả hai nhận link plan, report và evidence tự kiểm để tập trung vào các điểm rủi ro. Kết quả của Implementer không thay thế report độc lập, cổng Visual QA hoặc bước xác nhận cuối của Integrator.

## 4. Scheduler, CLI và khôi phục

1. **Dispatch theo chặng.** Giữ roster và ID slot ổn định trong SQLite. Chỉ chuẩn bị prompt và công bố action của chặng đang được phép chạy. Mỗi chặng có manifest riêng; manifest cũ không cấp quyền mở chặng sau. Dùng danh sách `launchable` trong kết quả CLI để chọn slot. `workspace-check` và `agent-lock` cùng kiểm quyền theo chặng; kiểm lại trong transaction khi cấp lock.
2. **Ghi phiên sớm.** Với workflow mới, `record-sessions` nhận ID của từng slot đã được phép mở, không đợi cả roster. Cho phép nộp lại cùng ID, từ chối ID khác cho cùng slot và ID đã gắn với slot khác. Controller ghi ID ngay sau `session_start`; khi crash trước lúc ghi, đối chiếu phiên theo task/round/slot trước khi gọi lại. Prompt agent chờ Controller ghi phiên nếu lock chưa được phép.
3. **Thêm `handoff-check TASK_ID --round N`.** CLI kiểm đúng report của chặng, không gọi `collect` giữa vòng. Kiểm session đã ghi, role, task/round, schema, evidence và snapshot khi nhả lock của đúng slot. Chấp nhận plan/report cùng digest trong SQLite rồi mới cho phép chuẩn bị manifest chặng sau. Lệnh trả `WAITING` nếu chưa có report hoặc còn giữ lock, `READY` kèm manifest khi cổng đạt, `REWORK` khi còn lỗi cần sửa, `BLOCKED` khi thiếu đầu vào hoặc môi trường. Nếu CLI còn chờ mà phiên đã kết thúc, Controller đối chiếu trạng thái Kepler và báo phần còn thiếu. Tách phần kiểm một report từ `src/orchestration/verdict.ts` để tái dùng, không đánh dấu vòng đã collect.
4. **Thử lại trong đúng chặng.** Với `REWORK` hoặc `BLOCKED`, giữ các slot sau đóng. Controller báo mục chưa đạt và chỉ tiếp tục slot hiện tại khi lỗi hoặc blocker đã được xử lý. Nếu phiên đã kết thúc, đối chiếu ID và dùng thao tác phục hồi được Kepler hỗ trợ trên chính phiên đó; nếu không có, báo chặn. Giữ lịch sử lần nộp, yêu cầu report mới tăng `revision` và kiểm lại evidence. Không tự lặp cả vòng để chữa lỗi đã thấy trước QA.
5. **Repair sau QA.** Chọn roster theo các finding. Vòng có Implementer luôn kèm Tester và Reviewer để cả hai xem đúng bản đã sửa. Nếu vòng repair có Planner thì chấp nhận plan của vòng mới; nếu chỉ có Implementer thì đưa plan đã chấp nhận và finding vào prompt, kèm danh sách tự kiểm tương ứng với phần sửa. Tạo danh sách từ các mục liên quan đến finding; không xác định được mục liên quan thì chạy lại toàn bộ mục tự kiểm trong plan. Vòng chỉ chạy lại QA phải đối chiếu bản bàn giao gần nhất trước khi mở slot.
6. **Recover.** `recover` trả chặng đang mở, digest đã chấp nhận, slot, ID phiên, lock và thao tác tiếp theo. Giữ state machine cấp task; lưu chặng và lý do chặn trong SQLite. Nếu crash sau khi chấp nhận nhưng trước khi ghi manifest, lần gọi lại tái tạo manifest từ dữ liệu đã lưu. Không tạo thêm round, slot hay session do gọi lại lệnh; không tự giải phóng lock còn chủ giữ.

## 5. Tiêu chí nghiệm thu

- **Đường chạy chuẩn:** Planner đã xác nhận phiên, nộp plan và nhả lock thì manifest Implementer mới xuất hiện, kèm đúng đường dẫn và digest. Implementer nộp đủ self-check, nhả lock rồi mới mở QA; `collect` và `verify` vẫn kiểm theo quy tắc hiện có.
- **Chặn đúng lúc:** Thiếu hoặc sai plan, sai task/round, evidence hỏng, chưa nhả lock, tự kiểm thiếu/không đạt, hoặc checkout/report đổi sau khi tự kiểm đều không mở chặng sau. `agent-lock` cũng từ chối khi gọi trực tiếp ngoài chặng.
- **Giảm vòng sửa:** Tái hiện một lỗi UI trong tự kiểm, sửa và nộp lại trong cùng phiên/vòng. Tester và Reviewer chỉ được mở sau khi lần nộp mới qua cổng.
- **Khôi phục được:** Dừng Controller sau khi ghi một ID phiên hoặc sau khi chấp nhận một cổng nhưng chưa xuất manifest. Chạy lại không sinh session hoặc round trùng. Repair chỉ có Implementer vẫn kết thúc được khi tự kiểm đạt.
- **Tương thích:** Task cũ/general và Integrator giữ hành vi hiện tại. Chạy `npm run build` và `npm test`, bổ sung test cho đường chuẩn, chặn trước QA, repair và recover. Thử một task UI thật trong Kepler để xác nhận thứ tự phiên, link evidence và luồng nộp lại.

# Spec triển khai điều phối Kepler Loop

**Trạng thái** · Đề xuất triển khai

**Mục tiêu** · Controller ghi được native session ID ngay sau mỗi lần khởi chạy. CLI kiểm tra thứ tự giữa Planner, Implementer, Tester và Reviewer ở cả lúc mở phiên và lúc cấp lease. Vòng đang chạy có thể tiếp tục từ phiên Planner hiện có khi đủ bằng chứng bàn giao.

## 1. Phạm vi

- Áp dụng cho vòng execution và repair, gồm workflow legacy/general và staged. Giữ roster, slot ID, round và kiểu sở hữu lock đã lưu của các vòng đang chạy.
- Dùng các cổng plan, source preflight, self-check và Visual QA của workflow staged. Workflow legacy xác thực báo cáo và bàn giao của vai trò trước theo contract và schema đang áp dụng.
- Integration tiếp tục dùng manifest một slot và bước `verify`. Logic NPC, nội dung task, tiêu chí Visual QA và cách tính verdict nằm ngoài phạm vi.

## 2. Giao diện ghi nhận phiên

Controller ghi mapping từ slot sang native session ID vào `resources/tasks/<task-id>/session-receipt-round-<round>.json`. Lần ghi đầu có thể chỉ gồm Planner.

```json
{
  "agent-001": "native-session-id-cua-planner"
}
```

```text
kepler-loop record-sessions <task-id> --round <round>
```

| Đầu vào | Hành vi |
| --- | --- |
| ID mới của slot đã chuẩn bị và đang được phép mở | Ghi ID và chuyển slot từ `PREPARED` sang `RUNNING`. |
| Cùng ID của slot đã ghi trong vòng hiện tại | Thành công và giữ nguyên bản ghi, kể cả khi cổng đã sang chặng sau. |
| Slot chưa đến lượt, sai round hoặc sai trạng thái task | Từ chối, trả slot và lý do. |
| ID rỗng, ID khác cho slot đã ghi, ID trùng với slot khác trong vòng hoặc ID từ vòng khác của cùng task | Từ chối toàn bộ receipt. |

Kiểm tra và cập nhật toàn bộ receipt trong một transaction SQLite. Chuyển task từ `DISPATCHING` sang `EXECUTING` trong cùng transaction với lần ghi ID đầu tiên. Slot chưa ghi vẫn ở trạng thái đã lưu. Chấp nhận receipt tích lũy nếu tất cả mục đều hợp lệ. Duy trì fallback `session-receipt.json` cho vòng 1 và luồng xác nhận Integrator một slot.

## 3. Điều kiện mở slot và cấp lease

| Slot | Điều kiện |
| --- | --- |
| Planner | Planner có trong roster hiện tại và vòng đang hoạt động. |
| Implementer | Nếu có Planner trong vòng, CLI đã chấp nhận report Planner `PASS` và bàn giao sau khi nhả lock. Với staged, plan và digest phải còn hợp lệ. Với repair thiếu Planner, áp dụng quy tắc kế thừa hiện hành của workflow. |
| Tester | Nếu có Implementer trong vòng, CLI đã chấp nhận report Implementer `PASS` và bàn giao sau khi nhả lock. Với staged, kiểm tra thêm self-check, source binding và fingerprint checkout theo cổng hiện có. |
| Reviewer | Đủ điều kiện bàn giao từ Implementer như Tester. Nếu vòng có Tester, Tester đã nộp report hợp lệ và nhả lock. Report Tester `FAIL` vẫn là đầu vào để Reviewer đánh giá. |

- Dispatch và handoff-check trả `launchable` cho các slot đang được phép mở. Slot đã có ID được dùng để đối chiếu phiên hiện có. Với roster repair thiếu một vai trò, áp dụng điều kiện cho các vai trò có mặt và các bằng chứng kế thừa bắt buộc của workflow.
- Dùng chung logic xác định quyền ở dispatch, `workspace-check --agent`, đăng ký ID mới, `agent-lock` và `controller-lock`. Kiểm tra lại trong transaction cấp lock để xử lý cổng đổi hoặc lock phát sinh sau workspace-check. Khi cấp lock, yêu cầu slot đã ghi session. Với lease do Controller sở hữu, đối chiếu native sender với ID đã lưu.
- Dùng trạng thái/receipt bàn giao đã lưu và dữ liệu release của đúng slot. Bàn giao cần report hợp lệ, digest còn khớp và bằng chứng release. Một workspace trống lock có thể là workspace mà agent chưa chạy lần nào.
- Với legacy, bổ sung kiểm tra bàn giao report và ghi bằng chứng gắn với digest tại unlock. Giữ yêu cầu schema legacy. Giữ nguyên các kiểm tra chặt hơn của staged. Ở QA, kiểm tra bằng chứng Tester thuộc bản bàn giao đang xét khi workflow có `qa_basis`.
- Nếu Planner hoặc Implementer trả `FAIL` hay `BLOCKED` tại cổng bàn giao, trả lý do và giữ slot sau đóng. Controller xử lý rework hoặc blocker ở slot hiện tại theo cơ chế phục hồi hỗ trợ. `collect` vẫn yêu cầu bộ report của các slot đã dispatch và điều kiện khóa hiện hành.

## 4. Prompt Controller và phục hồi

1. Đọc kết quả dispatch hoặc handoff-check. Với slot được phép mở, gọi `workspace-check`, đối chiếu phiên native theo task/round/slot, rồi mới gọi `session_start` nếu chưa có phiên.
2. Ghi ID ngay khi Kepler trả về và xác nhận CLI đã lưu. Với lock do Controller sở hữu, xử lý `LEASE_READY` khi ID người gửi khớp. Với lock do agent sở hữu, agent đợi ghi ID nếu CLI trả trạng thái chờ.
3. Sau report và release, gọi `handoff-check` để nhận slot được phép mở tiếp theo. Dùng cùng quy trình sau Tester. Với `WAITING`, `REWORK` hoặc `BLOCKED`, hiển thị lý do và giữ slot sau đóng.
4. Sau restart, gọi `recover` và đối chiếu round, slot, ID đã ghi, native session và lock. Nếu dừng sau `session_start` nhưng trước khi ghi ID, dùng ID của phiên tìm được. Nếu có nhiều ứng viên hoặc thiếu bằng chứng nhận dạng, báo chặn và giữ nguyên lease. Nếu dừng sau khi chấp nhận bàn giao nhưng trước khi tạo manifest, gọi lại handoff-check để tái tạo manifest từ vòng đã lưu.
5. Cập nhật prompt sinh mới trong `controller-session.ts`. Bổ sung đường cập nhật riêng phần điều phối của `controller.md` đã tạo để Controller đang chạy đọc được quy trình mới. Khi làm mới prompt, giữ dữ liệu intake và dùng đúng workflow đã lưu cho vòng đang hoạt động.

### Tiếp tục vòng có Planner đã PASS và nhả lock

Sau khi CLI mới được build và dùng đúng controller root, đối chiếu slot Planner, native session ID, report đúng task/round và bằng chứng nhả lock. Dùng `record-sessions` ghi lại ID của phiên Planner hiện có, sau đó chạy `handoff-check`. Cổng có thể chấp nhận report cũ khi bằng chứng nhả lock xác thực được và gắn được với report đang xét.

Nếu vòng legacy cũ thiếu bằng chứng ràng buộc report với lần nhả lock, trả lý do cụ thể. Nếu Kepler hỗ trợ tiếp tục phiên cũ, dùng chính phiên đó để xác nhận lại report qua một lần lấy và nhả lease hợp lệ. Giữ vòng ở trạng thái chờ nếu phiên cũ chưa thể tiếp tục. Dùng workflow đã lưu của vòng, kể cả khi task đủ điều kiện chạy staged ở vòng sau.

## 5. Thay đổi theo tệp

| Tệp | Công việc |
| --- | --- |
| `src/orchestration/scheduler.ts` | Ghi ID từng slot, kiểm tra receipt theo transaction và chuyển trạng thái nguyên tử. Tái dùng kiểm tra ID giữa các vòng. |
| `src/orchestration/handoff.ts` | Dùng chung điều kiện mở slot, ghi nhận bàn giao legacy và thêm điều kiện Tester → Reviewer. |
| `src/cli.ts` | Dùng cổng chung tại các lệnh kiểm tra, cấp lock, unlock và handoff-check. Trả slot hiện tại, lý do chờ và manifest khi sẵn sàng. |
| `src/orchestration/controller-session.ts` | Cập nhật hướng dẫn ghi ID, chuyển chặng và phục hồi. |
| `src/orchestration/recovery.ts`, `src/workspace/evidence.ts` | Tái dùng trạng thái phiên, lock và bằng chứng đã lưu để đối chiếu bàn giao và khôi phục. |

Mã nguồn chỉnh sửa là TypeScript trong `src/`. Chạy `npm run build` để cập nhật `dist/` mà CLI launcher sử dụng.

## 6. Tiêu chí nghiệm thu

| Ca kiểm | Kết quả mong đợi |
| --- | --- |
| Legacy hoặc staged mới chỉ có ID Planner | CLI lưu được ID, task chuyển `EXECUTING` và slot sau vẫn chưa được mở. |
| Nộp lại cùng receipt, đổi ID, trùng ID, receipt hỗn hợp có mục sai | Nộp lại cùng ID thành công. Lỗi ở bất kỳ mục nào giữ nguyên toàn bộ dữ liệu. |
| Tìm cách mở Implementer trước Planner | Manifest, workspace-check, record-sessions và cấp lock đều giữ Implementer đóng cho tới khi report Planner PASS và release được xác nhận. |
| Tester chưa chạy, chưa có report hoặc còn lock | Reviewer bị giữ. Sau khi report Tester hợp lệ và lease được nhả, Reviewer được mở, kể cả khi report Tester FAIL. |
| Report đổi sau khi nhả lock hoặc bằng chứng staged hết hiệu lực | Cổng từ chối bàn giao và chỉ rõ mục cần đối chiếu lại. |
| Hai lệnh ghi ID hoặc cấp lease đến gần nhau | ID đã lưu được giữ đúng, cổng và lock được kiểm tra lại trong transaction. |
| Controller dừng giữa lúc khởi chạy, ghi ID hoặc tạo manifest | Khôi phục được phiên và round hiện tại. Gọi lại lệnh tạo được manifest cần thiết và giữ số phiên native ổn định. |
| Repair thiếu Planner hoặc Tester, và Integration một slot | Áp dụng đúng roster và quy tắc kế thừa. Integrator chạy được tới verify sau bàn giao hợp lệ. |
| Vòng legacy đang chạy có Planner PASS, không còn lock | Dùng lại ID Planner; chỉ mở Implementer khi bằng chứng release đủ để xác thực report. |

Chạy `npm run build`, `npm test` và diễn tập một vòng legacy cùng một vòng staged bằng adapter manual. Trong một phiên Kepler thật, kiểm thêm thứ tự native session, việc nhận `LEASE_READY` sau khi ghi ID và cách resume sau khi Controller dừng.

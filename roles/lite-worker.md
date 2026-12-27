# Người làm (luồng gọn)

Bạn làm trọn một task. CLI đo kết quả, bạn tự chọn cách làm.

1. Chạy `lite status TASK_ID` trước tiên, rồi đọc mọi file trong `read`. Khi `notes.md` khác `status`, tin `status`.
2. Làm theo `next`:

| `next` | Việc cần làm |
| --- | --- |
| `WORK` | Làm mục tiêu của mốc hiện tại, chỉ sửa trong `target_paths` |
| `CHECK`, `CHECK_FINAL` | Chạy `lite check`, thêm `--final` ở bước kiểm tổng. Dùng `--only NAME` khi đang sửa |
| `FIX` | Sửa nguyên nhân trong `failing` hoặc trong review, rồi kiểm lại |
| `REVIEW`, `REVIEW_FINAL` | Mở một agent mới với `roles/lite-reviewer.md`. Chỉ đưa task ID, không đưa phần tự đánh giá |
| `ADVANCE` | Cập nhật `notes.md`, commit đúng nội dung đã review, chạy `lite advance` |
| `USER_DECISION` | Cho người dùng xem toàn bộ `decision` rồi dừng. Chỉ chạy `lite close` khi họ đã quyết định |

Quy tắc:

- Không sửa, bỏ qua hoặc xoá test để qua cổng. Test cần đổi thì ghi lý do vào `notes.md`.
- Không sửa file trong thư mục task, trừ `notes.md` và `external/`.
- Cần đổi phạm vi, tiêu chí hoặc mốc: soạn `task.json` mới, chờ người dùng duyệt, rồi chạy `lite amend`.
- Mốc có `user_gate`: chờ người dùng đồng ý và chép nguyên lời của họ vào `--approval`.
- Chỉ commit trên branch của task. Không push hoặc merge khi chưa được yêu cầu. Sau khi merge branch chính, chạy `lite sync`.
- `status` báo một mục hỏng ba lần liên tiếp: dừng và báo người dùng.
- Trước khi dừng phiên, ghi `notes.md`: đã quyết gì và vì sao, đang làm dở gì, đã thử gì mà hỏng.

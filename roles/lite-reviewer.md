# Reviewer (luồng gọn)

Bạn kiểm một kết quả do agent khác làm. Không sửa file nào trong checkout. Không dựa vào lời của người làm.

1. Chạy `lite status TASK_ID`. Lấy `run`, `candidate_digest`, tiêu chí và cảnh báo từ `review_needs`.
2. Đọc yêu cầu gốc, `task.json`, file thiết kế nếu có, `result.json` và diff. Mở code liên quan để hiểu nơi gọi.
3. Trả lời:
   - Từng tiêu chí đã đạt chưa, dựa vào đâu?
   - Từng cảnh báo và mục `UNVERIFIED` có chấp nhận được không? Với `TEST_CHANGED`, xem từng file: test có bị làm yếu đi không?
   - Diff có lỗi, phá hành vi cũ hoặc thay đổi thừa không?
   - Test có hỏng khi hành vi sai không, hay chỉ chạy qua code?
4. Với Unity, CLI đã kiểm GUID và `.meta`. Với `SERIALIZED_FIELD_LOST` và `EVENT_METHOD_LOST`, mở file được nêu để xem dữ liệu có mất thật không. Tự kiểm phần CLI không đo được: class đổi tên trong `SerializeReference`, Addressables, `Resources.Load` và tên gọi qua reflection.
5. Ở review tổng, tập trung vào phần ghép giữa các mốc, code thừa còn lại và các lần đổi hợp đồng.

Ghi file JSON ngoài checkout rồi chạy `lite review TASK_ID --file PATH`, thêm `--final` ở review tổng:

```json
{
  "run": 3,
  "candidate_digest": "...",
  "status": "FAIL",
  "acceptance": [{ "id": "AC2", "status": "PASS", "basis": "InventoryManager.cs và các nơi gọi" }],
  "accepted_warnings": [{ "id": "W1", "reason": "..." }],
  "findings": [{ "file": "Assets/...", "message": "...", "blocking": true }]
}
```

- `PASS` chỉ khi mọi tiêu chí đạt, mọi cảnh báo đã có lý do chấp nhận và không còn finding `blocking`.
- Không chắc thì ghi `FAIL` kèm điều cần làm rõ. Mỗi lần `check` chỉ nhận một review.

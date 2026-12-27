# Spec triển khai: Luồng gọn

**Trạng thái:** Đang triển khai. Đã có mọi lệnh ở mục 2 (bước 0 đến 3 ở mục 10) và kiểm toàn vẹn Unity. Chưa chạy thử refactor thật. Task `ui` bị từ chối cho tới bước 5.

**Mục tiêu**

1. Một agent làm trọn một task: ghép UI, refactor hoặc triển khai module.
2. Framework kiểm kết quả, không quy định cách làm. Lời khai của agent không được tính là `PASS`.
3. Task dài chia được thành mốc, và phiên mới làm tiếp được khi phiên cũ hết ngữ cảnh.
4. Có số liệu để quyết định giữ hay bỏ luồng đầy đủ.

## 1. Luồng làm việc

| Bước | Ai làm | Kết quả |
| --- | --- | --- |
| 1. Soạn `task.json` từ yêu cầu | Agent | Phạm vi, mốc, tiêu chí, lệnh kiểm |
| 2. Duyệt `task.json` | Người dùng | Đồng ý phạm vi, lệnh sẽ chạy và việc commit trên branch của task |
| 3. `lite init` | CLI | Ghim hợp đồng, chạy kiểm hồi quy trên code chưa sửa |
| 4. Làm mốc hiện tại | Agent | Tự chọn cách làm |
| 5. `lite check` | CLI | `PASS`, `FAIL` hoặc `UNVERIFIED`. `FAIL` thì cùng agent sửa |
| 6. Review mốc | Agent mới, không có hội thoại của người làm | `review.json` |
| 7. Commit rồi `lite advance` | Agent | Chốt mốc, sang mốc sau và quay lại bước 4 |
| 8. Kiểm và review tổng | CLI và reviewer mới | Chỉ khi task có từ hai mốc |
| 9. `lite close` | Người dùng quyết định | `accepted` hoặc `rejected` |

- Task ngắn chỉ có một mốc.
- Mỗi checkout chỉ có một task đang mở. Mỗi task chỉ có một agent ghi.
- Agent chỉ commit trên branch của task. Push và merge cần người dùng yêu cầu riêng.
- Sau ba lần `check` liên tiếp hỏng cùng một mục, agent dừng và báo người dùng.
- Luồng đầy đủ chỉ dùng khi người dùng chọn.

## 2. Lệnh

```text
kepler-loop lite init        --file task.json
kepler-loop lite status      TASK_ID
kepler-loop lite check       TASK_ID [--only NAME] [--final]
kepler-loop lite review      TASK_ID --file review.json [--final]
kepler-loop lite advance     TASK_ID [--approval TEXT]
kepler-loop lite amend       TASK_ID --file task.json --reason TEXT
kepler-loop lite sync        TASK_ID --base COMMIT
kepler-loop lite close       TASK_ID --result accepted|rejected [--reason TEXT]
kepler-loop lite runner-init --path PATH [--copy PATH] [--library-from PATH]
```

Mọi lệnh nhận `--controller-root`, chạy từ checkout của project và in JSON. Exit code: 0 khi đạt hoặc `UNVERIFIED`, 2 khi có mục `FAIL`, 1 khi lệnh lỗi.

Dữ liệu nằm trong `resources/lite/TASK_ID/` của controller root. Thư mục `resources/lite/` có `.gitignore` chứa `*`. Luồng gọn không ghi vào `state/loop.db`.

```text
contracts/001/   task.json, yêu cầu và thiết kế đã duyệt. Mỗi lần amend tạo một bản mới
state.json       hợp đồng đang dùng, commit gốc, mốc đã chốt, lần đổi hợp đồng. Chỉ CLI ghi
baseline/001/    kết quả kiểm hồi quy trên code chưa sửa
notes.md         ghi chú để phiên sau làm tiếp
bindings.json    chỉ dùng cho UI
runs/001/        result.json, log, diff, ảnh
external/        log của các lệnh external
reviews/         các review đã nhận
close.json       kết quả và số liệu
```

## 3. `task.json`

```json
{
  "schema_version": 1,
  "task_id": "inventory-refactor",
  "type": "refactor",
  "request": "ticket.md",
  "target_paths": ["Assets/_Game/Inventory", "Assets/Tests/Inventory"],
  "test_paths": ["Assets/Tests/Inventory"],
  "regression": [
    {
      "name": "editmode",
      "where": "runner",
      "command": "\"C:/Program Files/Unity/Hub/Editor/6000.0.68f1/Editor/Unity.exe\" -batchmode -projectPath \"{project}\" -runTests -testPlatform EditMode -testResults \"{report}\" -logFile -",
      "report": "nunit",
      "timeout_seconds": 1800
    }
  ],
  "milestones": [
    {
      "id": "characterize",
      "goal": "Ghi lại hành vi hiện tại bằng test",
      "captures_baseline": true,
      "acceptance": [
        { "id": "AC1", "text": "Có test cho thêm, xoá và gộp item", "verify": { "check": "editmode", "tests": ["Inventory.AddTests"] } }
      ]
    },
    {
      "id": "split-storage",
      "goal": "Tách phần lưu trữ khỏi InventoryManager",
      "acceptance": [
        { "id": "AC2", "text": "InventoryManager không còn đọc ghi file", "verify": { "review": "Đọc diff và nơi gọi" } }
      ]
    }
  ]
}
```

| Trường | Quy tắc |
| --- | --- |
| `type` | `ui`, `refactor` hoặc `feature`. Quyết định các yêu cầu bắt buộc ở mục 7 |
| `request` | File yêu cầu gốc. `init` chép vào thư mục task và ghi SHA-256 |
| `target_paths` | Phạm vi được sửa, tính từ gốc repository, dùng `/`. Import vào `Assets/Figma` cũng phải khai. File `.meta` nằm cạnh mỗi đường dẫn trong `Assets/` tự động thuộc phạm vi |
| `test_paths` | Phần chứa test, phải nằm trong `target_paths` |
| `regression` | Chạy ở mọi mốc và lúc kiểm tổng |
| `milestones` | Ít nhất một. Mỗi mốc có `acceptance` và có thể có `checks`, `visual`, `assets` riêng |
| `design` | File thiết kế ngắn, dùng cho `feature`. Xem mục 7.3 |
| `removed_tests` | Test cũ được phép bỏ, kèm lý do |

Mỗi tiêu chí khai đúng một cách kiểm:

- `check`: tên lệnh kiểm. Có thể kèm `tests`, là tên test, class hoặc namespace phải có mặt và đạt.
- `visual`: ID của ca so ảnh.
- `review`: điều reviewer phải xác nhận.
- `manual`: thao tác người dùng tự thử trước khi đóng task.

`init` từ chối task không có lệnh kiểm, ảnh hay asset nào để CLI đo.

## 4. Baseline, mốc và thay đổi giữa chừng

### 4.1 `init`

- `target_paths` phải sạch. Branch hiện tại không được là branch mặc định của repository. Commit hiện tại trở thành commit gốc.
- File dirty ngoài phạm vi được phép. CLI lưu hash để không tính nhầm là thay đổi của agent.
- Từ chối khi `state/loop.db` có lock trên cùng checkout.
- Chạy `regression` trên code chưa sửa:
  - Có `report`: test đã hỏng sẵn được ghi lại. Sau này chúng được phép tiếp tục hỏng, nhưng test đang đạt thì không được hỏng.
  - Không có `report` mà lệnh hỏng: `init` dừng. Người dùng sửa lệnh, bỏ lệnh hoặc chuyển sang lệnh có báo cáo.
  - Báo cáo có 0 test: `init` dừng, trừ khi mốc đầu tiên có `captures_baseline`.

### 4.2 Chốt mốc

`lite advance` yêu cầu:

1. Lần `check` mới nhất của mốc không có `FAIL` và review của lần đó là `PASS`.
2. `target_paths` đã commit, và nội dung commit trùng với candidate đã review.
3. Mốc có `"user_gate": true` thì người dùng đã đồng ý. Agent ghi lại lời đồng ý bằng `--approval`.

CLI lưu commit của mốc. CLI không tự rollback. `status` cho biết commit của mốc gần nhất, và agent chỉ quay lại khi người dùng đồng ý.

### 4.3 Đổi hợp đồng

Task dài thường phát sinh việc mới. Agent đề xuất bản `task.json` mới, người dùng duyệt, rồi chạy `lite amend`.

- `check` và review của mốc đang làm mất hiệu lực.
- Mốc đã chốt mà bị đổi thì mở lại, cùng mọi mốc sau nó.
- `status` hiện số lần đổi. Phần `decision` trước khi đóng task hiện từng lần: trường nào, từ gì sang gì, vì sao.
- Lệnh `regression` mới hoặc bị sửa được đo lại trên commit gốc nếu chạy ở `runner`. Lệnh chạy ở `checkout` không đo lại được vì checkout đã có code của task, nên mọi test hỏng của nó đều bị tính là mới.

CLI không xác minh được người dùng đã duyệt hay chưa. Vì vậy mọi lần đổi phải lộ ra ở bước đóng task.

### 4.4 Cập nhật từ branch chính

Sau khi người dùng cho phép merge branch chính vào branch của task, chạy `lite sync --base COMMIT` với commit của branch chính vừa merge. CLI đổi commit gốc, chạy lại baseline trên commit đó và yêu cầu `check` lại. Diff của task nhờ vậy không lẫn thay đổi của người khác. Mốc đã chốt vẫn giữ nguyên.

- Commit gốc và điểm bắt đầu của từng mốc được merge với commit mới bằng `git merge-tree`, không đụng tới checkout. Nếu chúng xung đột, diff bắt đầu từ commit của branch chính, nên có thể hiện thừa, và CLI cảnh báo.
- CLI từ chối commit chưa merge vào branch của task, và commit không có trong branch nào khác. Commit của chính task mà làm commit gốc thì sẽ che mất thay đổi.
- Baseline của lệnh chạy ở `checkout` không đo lại được và giữ nguyên, kèm cảnh báo.
- Test ghi ở mốc `captures_baseline` vẫn nằm trong baseline.

## 5. `lite check`

CLI chạy đủ mọi mục, kể cả khi mục trước đã hỏng.

| Trạng thái | Nghĩa |
| --- | --- |
| `PASS` | CLI tự đo và đạt |
| `FAIL` | CLI tự đo và không đạt, hoặc thiếu đầu vào bắt buộc |
| `UNVERIFIED` | CLI không đo được. Không chặn, nhưng reviewer và người dùng phải xem |

Trạng thái chung lấy mức nặng nhất theo thứ tự `FAIL`, `UNVERIFIED`, `PASS`.

| Nhóm kiểm | Mốc đang làm | `--final` |
| --- | --- | --- |
| `regression` | Có | Có |
| `checks` của mốc đã chốt | Có | Có |
| `checks` của mốc đang làm | Có | Có |
| Ảnh và asset | Chỉ của mốc đang làm | Của mọi mốc, ảnh phải chụp lại nếu đã cũ |
| Toàn vẹn Unity và phạm vi | Có | Có |

`--only NAME` chạy nhanh một lệnh trong lúc sửa. Kết quả này không dùng để chốt mốc.

### 5.1 Snapshot

Mỗi lần `check` đo một nội dung cố định, không phải checkout đang thay đổi:

1. CLI dùng index tạm để tạo commit gồm HEAD cộng nội dung hiện tại của `target_paths`. Index, branch và file của người dùng không đổi.
2. CLI giữ commit đó bằng ref `refs/kepler-lite/TASK_ID/RUN`. `close` xoá các ref này.
3. `candidateDigest` được tính trước và sau. Nếu khác, lần chạy là `FAIL` với lý do `CHECKOUT_CHANGED`.

File dirty ngoài phạm vi không nằm trong snapshot. Vì vậy lệnh chạy ở runner sẽ hỏng nếu code phụ thuộc vào file chưa khai.

Cơ chế này đã thử trên repository tạm: snapshot lấy cả file untracked, checkout gốc giữ nguyên, runner giữ được `Library`. Bước 0 xác nhận thêm Git LFS và Unity. Chưa thử submodule.

### 5.2 Runner

Unity không cho hai tiến trình mở cùng một project. Runner là một worktree riêng, có `Library` riêng, để CLI chạy test trong khi Editor vẫn mở checkout chính.

- `runner-init` tạo worktree ở trạng thái detached tại đường dẫn mới, ngoài checkout, và đăng ký nó trong controller root. Lệnh từ chối đường dẫn đã tồn tại.
- Trước mỗi lần chạy, CLI chuyển runner sang snapshot bằng `git checkout --force --detach` và `git clean -fd`. Hai lệnh này chỉ được chạy trong đường dẫn đã đăng ký, sau khi xác nhận nó là worktree của đúng repository và khác checkout chính.
- Không dùng `git clean -x`, để giữ `Library`. `runner-init` từ chối khi `Library` không bị Git bỏ qua.
- File bị Git bỏ qua nhưng cần để build được khai bằng `--copy PATH` lúc `runner-init`. Danh sách này hiện trong kết quả.
- Mỗi runner chỉ chạy một lần kiểm tại một thời điểm. PID và hostname được lưu để thu hồi khoá của tiến trình đã chết.
- Unity tự sửa file tracked ngay khi mở project, ví dụ font asset, prefab và dữ liệu bake. CLI đưa runner về đúng snapshot trước mỗi lệnh Unity. File tracked bị sửa trong runner được ghi thành cảnh báo, không phải `FAIL`, và không bao giờ được chép ngược về checkout.
- `--library-from PATH` chép `Library` từ một worktree khác của cùng repository, bỏ `Bee`, `BuildCache` và `PlayerDataCache`. Lệnh từ chối khi có Unity đang mở worktree nguồn, và bỏ bản chép nếu nguồn được mở trong lúc chép. Không có tuỳ chọn này thì lần import đầu sẽ lâu.
- Runner tốn thêm dung lượng của cả project và `Library`.

### 5.3 Lệnh kiểm

| Trường | Nghĩa |
| --- | --- |
| `where` | `checkout` là mặc định. `runner` chạy trên snapshot |
| `{project}`, `{report}` | Đường dẫn project đang kiểm và file báo cáo của lần chạy này |
| `report: "nunit"` | CLI đọc file kết quả NUnit thay vì chỉ tin exit code |
| `external: true` | Thay cho `command`. Agent tự chạy, ví dụ qua Unity MCP, rồi ghi log vào `external/NAME.log` |

- Exit code khác 0, timeout, hoặc lệnh chạy ở `checkout` làm đổi `target_paths` đều là `FAIL`. Lệnh có báo cáo được phép trả exit khác 0 khi mọi test hỏng đều đã hỏng từ baseline.
- Báo cáo thiếu, không đọc được hoặc có 0 test là `FAIL`.
- Test đạt ở baseline mà giờ hỏng hoặc biến mất là `FAIL`, trừ khi có trong `removed_tests`.
- `external` luôn là `UNVERIFIED`. Thiếu log là `FAIL`.

### 5.4 Test bị sửa

File test có từ trước mà bị sửa hoặc xoá được liệt kê kèm diff. Đây là cảnh báo, không phải `FAIL`, vì đổi API có thể buộc phải sửa test. Reviewer phải trả lời cho từng file: test có bị làm yếu đi không?

### 5.5 Toàn vẹn Unity

Mỗi lần `check` đầy đủ có mục `unity-integrity` khi task đã đổi file trong `Assets/` hoặc `Packages/` của một project Unity. Tên này dành riêng, lệnh kiểm không được dùng. CLI so commit gốc của task với snapshot:

| Kiểm | Kết quả |
| --- | --- |
| Hai asset dùng chung GUID, do thay đổi này gây ra | `FAIL` |
| GUID cũ biến mất nhưng scene, prefab hoặc asset vẫn tham chiếu tới | `FAIL` |
| File hoặc thư mục mới trong `Assets/` thiếu `.meta` | `FAIL` |
| `.meta` còn lại sau khi file bị xoá | Cảnh báo |
| Tên field có trong script cũ và trong YAML, nhưng không còn trong script mới, kể cả trong `FormerlySerializedAs` | Cảnh báo `SERIALIZED_FIELD_LOST` |
| Method được `UnityEvent` gọi theo tên nhưng không còn trong code | Cảnh báo `EVENT_METHOD_LOST` |

GUID và field được tìm trong file trên đĩa của checkout, vì trong Git nhiều asset chỉ là con trỏ LFS. GUID trùng có sẵn từ trước không bị tính.

Mục này là `UNVERIFIED` khi không đọc được hết tham chiếu: project không lưu asset dạng text, checkout thiếu file do sparse checkout, asset hoặc script còn là con trỏ LFS.

Hai dòng cuối so theo tên, không phân tích C# đầy đủ. Vì vậy chúng chỉ là cảnh báo, gộp theo từng class. Field chỉ được báo khi khối YAML thuộc đúng script hoặc class con của nó. Class `[Serializable]` nằm trong component khác nên có thể báo nhầm khi trùng tên field. Field chuyển lên class cha vẫn bị báo. CLI không phát hiện được class đổi tên trong `SerializeReference`, Addressables, `Resources.Load` hoặc tên gọi qua reflection. Prompt của reviewer phải nhắc các trường hợp này.

### 5.6 Phạm vi

File ngoài `target_paths` thay đổi so với lúc `init` được liệt kê thành cảnh báo, vì Unity có thể tự sửa file. Nếu là thay đổi có chủ ý, agent phải đề xuất `amend`.

### 5.7 `result.json`

Gồm số lần chạy, mốc, commit snapshot, `candidate_digest`, digest của hợp đồng và các file đầu vào ngoài Git, kết quả từng mục, cảnh báo, thời điểm bắt đầu và thời gian chạy. Mỗi lần chạy lưu diff của mốc. Lần `--final` lưu diff từ commit gốc.

## 6. Review

Reviewer là subagent hoặc phiên mới. Đầu vào chỉ gồm yêu cầu gốc, `task.json`, file thiết kế, `result.json`, diff, ảnh và quyền đọc checkout. Người làm không gửi kèm phần tự đánh giá.

Reviewer trả lời:

1. Từng tiêu chí đã đạt chưa, dựa vào đâu?
2. Từng mục `UNVERIFIED` và cảnh báo có chấp nhận được không?
3. Diff có lỗi, phá hành vi cũ hoặc thay đổi thừa không?
4. Test có hỏng khi hành vi sai không, hay chỉ chạy qua code?

```json
{
  "run": 3,
  "candidate_digest": "...",
  "status": "FAIL",
  "acceptance": [{ "id": "AC2", "status": "PASS", "basis": "InventoryManager.cs, các nơi gọi" }],
  "accepted_warnings": [{ "id": "W1", "reason": "..." }],
  "findings": [{ "file": "Assets/...", "message": "...", "blocking": true }]
}
```

`lite review` từ chối khi:

- `run` không phải lần `check` mới nhất, hoặc digest khác candidate hiện tại;
- thiếu tiêu chí của mốc. Review tổng phải có tiêu chí của mọi mốc;
- `status` là `PASS` nhưng lần `check` là `FAIL`, còn finding `blocking`, tiêu chí chưa đạt, hoặc cảnh báo hay mục `UNVERIFIED` chưa trả lời. Mục `UNVERIFIED` dùng tên lệnh kiểm làm ID;
- `status` là `FAIL` mà không có tiêu chí hỏng hoặc finding `blocking`;
- lần `check` đó đã có review. Muốn review lại thì chạy `check` lại, để lần review trước vẫn còn dấu vết.

Tiêu chí `manual` được ghi `PENDING_USER`, không nằm trong review và không chặn review. Người dùng xác nhận chúng ở bước đóng task.

Review tổng tập trung vào phần ghép giữa các mốc, code thừa còn lại và các lần đổi hợp đồng.

CLI không xác minh được reviewer có độc lập thật hay không.

## 7. Yêu cầu theo loại task

### 7.1 `ui`

Mỗi mốc UI có `visual` hoặc `assets`.

```json
{
  "visual": [
    {
      "id": "deck-default",
      "reference": "reference/deck-default.png",
      "implementation": "capture/deck-default.png",
      "max_difference": 0.02,
      "masks": [[0, 0, 200, 80]]
    }
  ],
  "assets": [
    { "id": "card-frame", "source": "figma/card-frame.png", "figma_node_id": "12:34" }
  ]
}
```

`reference` và `source` được chép vào thư mục task lúc `init` hoặc `amend`. `implementation` tính từ thư mục task. `0.02` chỉ là ví dụ: ngưỡng được duyệt theo từng ảnh và hiệu chỉnh ở ticket đầu tiên.

**Ảnh**

- Hai ảnh khác kích thước là `FAIL`. Không tự co giãn.
- Ảnh chụp phải mới hơn mọi file trong `target_paths` đã đổi so với commit gốc. Cũ hơn là `FAIL` với lý do `STALE_CAPTURE`. Kiểm này không chứng minh ảnh chụp đúng màn, nên reviewer phải xem ảnh.
- Một pixel là khác khi có kênh màu lệch quá 18 trên 255. Ca đạt khi tỷ lệ pixel khác, sau khi bỏ `masks`, không vượt `max_difference`.
- Không dùng trường `passed` của engine. Cấu hình `pass_issue_count: 0` làm hỏng ca dù tổng sai khác nằm trong ngưỡng. Danh sách issue vẫn được lưu.

**Binding**

Agent ghi `bindings.json`:

```json
[
  {
    "asset_id": "card-frame",
    "project_path": "Assets/Figma/card-frame.png",
    "sprite": { "kind": "main_sprite" },
    "target": "Assets/_Game/_Prefabs/UI/Popup/UI_ScreenUpdateMonster/Screen_ListMonsterUI.prefab",
    "locator": { "game_object_path": "Root/Card/Frame", "component": "Image", "field": "m_Sprite" }
  }
]
```

| Kiểm | Không đạt thì |
| --- | --- |
| Mỗi asset có ít nhất một binding | `FAIL` |
| `project_path` khớp file nguồn theo byte hoặc pixel | `FAIL` |
| GUID trong `.meta` và `fileID` của sprite khớp với field | `FAIL` |
| Có asset khác trùng nội dung với file nguồn | Cảnh báo kèm đường dẫn |
| Nested prefab, prefab variant, sprite gán lúc chạy | `UNVERIFIED` |

Sprite gán lúc chạy thay `target` và `locator` bằng `"runtime": "lý do"`.

### 7.2 `refactor`

- Có ít nhất một lệnh `regression` với `report` và có test đạt ở baseline. Nếu chưa có, mốc đầu tiên phải có `captures_baseline: true`.
- Mốc `captures_baseline` chỉ được sửa trong `test_paths`. Sửa code khác là `FAIL`. Khi chốt mốc này, kết quả test của nó trở thành baseline mới.
- Hành vi cố ý thay đổi phải được ghi thành tiêu chí. Không khai thì reviewer coi là lỗi.
- Mỗi mốc phải để project ở trạng thái build được và chạy được.

### 7.3 `feature`

- Task có từ hai mốc phải có `design`, dài tối đa khoảng một trang: API công khai, dữ liệu, điểm nối với code hiện có, cách xử lý lỗi và phần không làm.
- Người dùng duyệt file này cùng `task.json`. Đổi thiết kế phải qua `amend`.
- Mốc đầu tiên nên là một đường chạy hẹp nhưng trọn vẹn qua điểm nối thật. Không để việc tích hợp tới mốc cuối.
- Mỗi tiêu chí về hành vi dùng `check` kèm `tests`. Chỉ dùng `review` hoặc `manual` khi không viết test tự động được.

## 8. Làm tiếp ở phiên khác

`lite status` chỉ đọc, và là lệnh đầu tiên của mọi phiên. Kết quả gồm mốc hiện tại, commit của mốc gần nhất, mục đang hỏng, đường dẫn các file cần đọc và một bước tiếp theo:

| Điều kiện, xét từ trên xuống | `next` |
| --- | --- |
| Đã đóng | `NONE` |
| Còn mốc, chưa `check` nội dung hiện tại | `CHECK` |
| Lần `check` mới nhất `FAIL`, hoặc review `FAIL` | `FIX` |
| Chưa có review cho lần `check` mới nhất | `REVIEW` |
| Còn mốc và review đã đạt | `ADVANCE` |
| Hết mốc, chưa kiểm tổng nội dung hiện tại | `CHECK_FINAL` |
| Lần kiểm tổng đã đạt nhưng chưa có review tổng | `REVIEW_FINAL` |
| Còn lại | `USER_DECISION` |

Ở mốc chưa có thay đổi nào, `status` trả `WORK` thay cho `CHECK`. Task chỉ có một mốc bỏ qua hai bước kiểm tổng, trừ khi nội dung hoặc hợp đồng thay đổi sau khi chốt mốc.

`status` cảnh báo khi cùng một mục hỏng từ ba lần `check` liên tiếp. Ở `REVIEW`, nó liệt kê đúng tiêu chí và cảnh báo mà reviewer phải trả lời. Ở `USER_DECISION`, `decision` gồm mọi điều người dùng cần xem trước khi đóng task.

Agent cập nhật `notes.md` khi chốt mốc và trước khi dừng phiên. File có ba mục ngắn:

- **Đã quyết:** quyết định và lý do mà đọc code không thấy.
- **Đang làm:** việc dở dang và bước kế tiếp.
- **Đã thử và hỏng:** để phiên sau không lặp lại.

`status` cảnh báo khi `notes.md` cũ hơn commit của mốc gần nhất. Ghi chú là lời của agent. Khi khác với `status`, tin `status`.

`close --result accepted` chỉ chạy khi `next` là `USER_DECISION` và `target_paths` đã commit. Kết quả in ra các tiêu chí `manual`, mục `UNVERIFIED`, cảnh báo đã chấp nhận và lần đổi hợp đồng. Agent chỉ chạy `close` sau khi người dùng đã xem các mục này và quyết định. `rejected` chạy được lúc nào cũng được và cần `--reason`.

## 9. Giới hạn

- Agent có quyền ghi thư mục controller thì vẫn sửa được kết quả. Luồng này chặn khai sai và sai sót, không chặn agent cố ý gian lận.
- Lệnh trong `task.json` chạy với quyền của người dùng. Vì vậy người dùng phải đọc chúng khi duyệt.
- Test đạt không chứng minh gameplay, hiệu năng hay cảm giác chơi đúng. Những phần đó cần tiêu chí `manual` hoặc lệnh đo riêng.

## 10. Triển khai

### Dùng lại

| Có sẵn | Dùng cho | Việc cần làm |
| --- | --- | --- |
| `candidateDigest` trong `src/workspace/evidence.ts` | Digest | Dùng nguyên |
| `runCommand` trong `src/checks/run-command.ts` | Lệnh kiểm | Đã tách, luồng cũ import lại |
| `createMappedLocatorReader`, `expectedSprite`, `compareSprite` trong `src/assets/mapped-binding.ts` | Binding | Dùng nguyên |
| `unityBlocks`, `unityProperties` trong `src/assets/unity-yaml-parser.ts` | Toàn vẹn Unity | Dùng nguyên |
| `toolCommand`, `imageSize`, `regionMeasurements` trong `src/visual-qa.ts` | Ảnh | Chuyển sang `src/visual/compare.ts`. Thêm dung sai cho `regions.py`, mặc định 0 để luồng cũ không đổi |
| `buildAssetIndex`, `resolveAsset` trong `src/assets-resolver.ts` | So nội dung, tìm trùng | Dùng nguyên |

Code mới nằm trong `src/lite/` và không import `src/orchestration/`. `resourceFile` đã chuyển sang `src/workspace/resource-file.ts`.

### Đã sửa trước

| Mã | Lỗi | Hiện tại |
| --- | --- | --- |
| L1 | Không PNG nào được giải mã do so sai chữ ký | PNG cùng pixel nhưng nén khác nhau trả `MATCH` |
| L2 | GUID trong index là hash của đường dẫn | GUID đọc từ `.meta`, để trống khi chưa có `.meta` |

Index có `schema_version` 2. Phiên bản 1 bị từ chối cho tới khi chạy lại `asset-index build`.

### Thứ tự

| Bước | Nội dung | Xong khi |
| --- | --- | --- |
| 0 | Thử tay runner trên project Unity thật khi Editor đang mở: compile, EditMode, PlayMode, Git LFS | **Đã đạt.** Xem kết quả bên dưới |
| 1 | Tách các hàm dùng chung. Phần so ảnh tách ở bước 5, khi cần dùng | **Đã xong.** Test luồng cũ vẫn đạt |
| 2 | `init`, `status`, snapshot, runner, lệnh kiểm, NUnit, phạm vi, giới hạn `captures_baseline` | **Đã xong.** Bắt được test hỏng và test biến mất |
| 3 | `review`, `advance`, `amend`, `sync`, `close`, `notes.md` | **Đã xong.** Task giả hai mốc chạy trọn, mỗi bước là một tiến trình mới |
| 4 | Toàn vẹn Unity, quy tắc `refactor` | Đã có code và test, đã bắt được lỗi cài sẵn trên project thật. **Còn lại:** chạy thử refactor thật |
| 5 | Ảnh, asset, binding | Chạy thử ticket UI thật |
| 6 | Quy tắc `feature` | Chạy thử module thật |

**Kết quả bước 0**, trên một project Unity 6000.0 có 66 nghìn file tracked và 8,9 GB LFS, Editor vẫn mở checkout chính:

| Việc | Kết quả |
| --- | --- |
| Tạo worktree | 276 giây |
| Chép `Library`, 14,4 GB | 91 giây |
| EditMode lần đầu, gồm biên dịch lại | 86/86 đạt, 183 giây |
| PlayMode | 5/5 đạt, 30 giây |
| Tạo snapshot và chuyển runner | 1,3 giây và 2,9 giây. Digest hai bên trùng nhau, PNG qua LFS giữ nguyên byte |
| Snapshot có một lỗi cài sẵn và một file test bị xoá | Exit 2. So tên test với baseline thấy 6 test hỏng và 13 test biến mất, 45 giây |

**Kết quả thử toàn vẹn Unity** trên cùng project, khoảng 1 GB asset dạng text. Mỗi lần kiểm mất 5 đến 17 giây:

| Lỗi cài sẵn trên một script popup | Kết quả |
| --- | --- |
| Tạo lại GUID | `FAIL`, chỉ đúng 2 prefab còn dùng GUID cũ |
| Xoá `.meta` | `FAIL` |
| Chép file kèm `.meta` | `FAIL` vì trùng GUID |
| Đổi tên một field và một method của `UnityEvent` | Hai cảnh báo, kèm prefab liên quan |
| Đổi tên field có `FormerlySerializedAs`; di chuyển file kèm `.meta` | `PASS`, không cảnh báo |

So hai commit thật cách nhau 45 commit và 313 file C# cho 6 cảnh báo field, không có `FAIL`. Chưa xem từng cảnh báo có đúng không.

Prompt cho người làm và reviewer nằm trong `roles/lite-worker.md` và `roles/lite-reviewer.md`. README có mục về luồng gọn.

Sau mỗi bước chạy build và test liên quan. Trước mỗi lần chạy thử thật, chạy toàn bộ `npm test`.

### Test bắt buộc

| Phần | Ca |
| --- | --- |
| Snapshot | Lấy đủ file sửa, xoá và untracked trong phạm vi. Index, branch và file dirty ngoài phạm vi không đổi |
| Runner | Từ chối đường dẫn chưa đăng ký, đường dẫn đã có và checkout chính. Giữ `Library`. Xoá file lạ của lần trước. File tracked do Unity tự sửa chỉ là cảnh báo |
| Baseline | Test hỏng sẵn được phép hỏng tiếp. Test đạt mà hỏng hoặc biến mất là `FAIL`. Báo cáo 0 test là `FAIL` |
| Lệnh kiểm | Exit 1 là `FAIL`. Timeout dừng cả tiến trình con. Lệnh ở `checkout` sửa code là `FAIL`. `external` không bao giờ `PASS` |
| Mốc | Chưa commit thì không `advance`. Commit cùng nội dung vẫn giữ kết quả. Mốc sau làm hỏng lệnh kiểm của mốc trước là `FAIL` |
| `amend`, `sync` | Đổi mốc đã chốt sẽ mở lại mốc đó và các mốc sau. Sau `sync`, diff không chứa thay đổi của branch chính |
| Unity | Tạo lại GUID mà còn tham chiếu, trùng GUID và thiếu `.meta` đều `FAIL`. Di chuyển file kèm `.meta` vẫn đạt. Đổi tên field được cảnh báo, có `FormerlySerializedAs` thì không |
| `captures_baseline` | Sửa code ngoài `test_paths` là `FAIL` |
| Ảnh | Trong ngưỡng nhưng có issue vẫn `PASS`. Vượt ngưỡng, sai kích thước và ảnh cũ đều `FAIL`. Khác biệt trong mask được bỏ qua |
| Binding | Sai GUID, sai sprite con và thiếu binding đều `FAIL`. Nested prefab là `UNVERIFIED` |
| Review | Digest cũ hoặc cảnh báo chưa trả lời thì bị từ chối. Sửa code sau review đưa `next` về `CHECK` |
| Làm tiếp | Tiến trình mới chỉ dùng `status` và file trên đĩa để đi từ giữa mốc tới `accepted` |

## 11. Đưa vào dùng thật

### Ba task thử

| Task | Chọn loại | Phần cần chứng minh |
| --- | --- | --- |
| Refactor nhỏ | Vùng đã có test | Lõi, runner, baseline |
| Ticket UI | Một màn, có thiết kế Figma | Ảnh, asset, ngưỡng |
| Module nhiều mốc | Có điểm nối với code cũ | Mốc, đổi phiên giữa chừng, `amend` |

Trên branch thử riêng của từng loại, cài lỗi cố ý và xác nhận cổng bắt được: phá một hành vi cũ, xoá một test, tạo lại GUID của một script, gán sai sprite.

**Sẵn sàng khi** cả ba task tới `accepted`, không ai phải sửa tay file trạng thái, và mọi lỗi cài vào đều bị bắt bởi cổng tương ứng. Trước đó chỉ dùng trên branch riêng, và người dùng xem toàn bộ diff trước khi merge.

### Số liệu

`close.json` tự ghi số lần `check`, số lần đổi hợp đồng, số mục `UNVERIFIED`, số finding theo mốc và thời gian từ `init` tới `close`. Người dùng ghi thêm token của mọi phiên, số lần phải can thiệp, số `FAIL` báo sai, và lỗi tìm thấy khi duyệt hoặc trong tuần sau khi merge.

| Kết quả | Quyết định |
| --- | --- |
| Lỗi lọt qua mà một phép kiểm tự động bắt được | Thêm phép kiểm đó, không thêm vai trò |
| Một cổng báo sai nhiều hơn bắt lỗi thật | Chỉnh hoặc bỏ cổng đó |
| Review theo mốc không tìm thêm được gì so với review tổng | Chỉ review các mốc rủi ro cao |
| Luồng gọn xử lý ổn các ticket UI | Chạy 1–2 ticket tương đương bằng luồng đầy đủ để so. Không bắt thêm lỗi đáng kể thì bỏ luồng đầy đủ |

Trong lúc thử nghiệm, luồng đầy đủ chỉ nhận sửa lỗi, không thêm cổng mới.

## 12. Ngoài phạm vi

- Nhiều agent ghi song song trong một task. Các task độc lập có thể chạy ở worktree riêng.
- Tự mở phiên agent, tự chụp ảnh Unity, tự push hoặc merge.
- Kiểm cây UGUI, RectTransform và border theo plan. `ugui-audit` vẫn dùng được riêng.
- Tải asset từ Figma. Agent lấy file qua Figma MCP rồi khai trong `assets`.
- Đo hiệu năng và build cho thiết bị. Có thể thêm bằng `checks` của từng project.
- Xoá code của luồng đầy đủ. Việc này chờ số liệu ở mục 11.

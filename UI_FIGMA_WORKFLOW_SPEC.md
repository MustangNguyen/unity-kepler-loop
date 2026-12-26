# Spec quy trình Figma sang Unity UGUI

**Trạng thái** · Đã tích hợp bước đầu ở CLI và `PLAN`. Mục 0 mô tả hành vi hiện tại. Mục 1–8 mô tả quy trình đích cho UI mới, tích hợp màn hiện có và sửa scene/prefab cũ. Đề xuất bật quy trình đích theo phiên bản workflow.

Mỗi phần UI phải truy được từ yêu cầu và Figma đến đúng asset, node Unity và kết quả kiểm. Kiểm sai asset, hierarchy, cách tạo node, clipping và `Image.type` trước khi mở QA độc lập. Dùng contract, binding map, `source-audit`, Visual QA và cơ chế lease hiện có làm nền. [Bàn giao staged](IMPLEMENTATION_HANDOFF_SPEC.md) · [Binding và audit hiện có](README.md#figma-to-unity-bindings)

## 0. Phạm vi đã tích hợp

| Điểm tích hợp | Hành vi hiện tại |
| --- | --- |
| `validate-task` | Kiểm contract theo quy tắc readiness và gate Figma hiện có. Với nguồn bắt buộc, manifest phải hợp lệ và ở trạng thái `RESOLVED`. |
| `ugui-validate` | Lệnh riêng kiểm `design-survey.json`, `export-request.json` và `ugui-spec.json` theo `ugui-intake`. Controller bootstrap hiện vẫn gọi `validate-task` cho readiness. |
| `PLAN` | Khi implementation plan có `ugui_path`, handoff kiểm file `ugui-plan` theo contract, plan và binding map nếu có, đồng thời yêu cầu Planner đăng ký file làm evidence. `ugui_path` hiện là tùy chọn. |
| `ugui-audit` | So plan UGUI đã duyệt với scene/prefab serialize và ghi evidence. Mỗi node được kiểm trong `scene_or_prefab` của chính nó. Có thể truyền `--ugui-spec` để kiểm một đặc tả khác. |

Audit kiểm mọi trường được khai báo: đường dẫn, parent, thứ tự sibling, component, anchor, pivot, vị trí và kích thước từng trục, mask, Image, border của sprite, đích của reference và Canvas Scaler. Border và padding viết theo thứ tự `[left, bottom, right, top]`. Trục stretch ghi `offsetMin` và `offsetMax` của trục đó.

- **`BLOCKED`:** dữ liệu serialize không đủ để xác nhận, ví dụ node nằm trong prefab lồng hoặc script không tra được GUID. Khai báo node trong prefab lồng bằng chính prefab đó.
- **`safe_area`:** không kiểm được từ YAML nên bị từ chối ngay ở `PLAN`. Dùng check hoặc state để phủ phần này.
- **Node runtime:** bỏ qua phần YAML và cần `runtime-ugui.json` khớp task, round, digest của plan và fingerprint của checkout.
- **Binding:** `binding_ids` của Image do `source-audit` kiểm.

Cổng `IMPLEMENT` từ chối file audit của task, vòng, plan hoặc candidate khác, sau đó tự chạy lại audit từ plan đã duyệt và quyết định theo kết quả đó. Task tạo trước chính sách 2 giữ cổng cũ. [CLI](src/cli.ts) · [Handoff](src/orchestration/handoff.ts) · [Audit từ plan](src/assets/ugui-plan-audit.ts) · [Audit đặc tả rời](src/assets/ugui-audit.ts) · [Runtime evidence](src/assets/runtime-ugui-evidence.ts)

`ugui-intake` và `ugui-plan` là hai format được tách theo giai đoạn. Intake giữ khảo sát và yêu cầu export. Handoff gắn với round, contract đã duyệt và binding map. Hai format vẫn chưa hợp nhất schema, nhưng plan đã duyệt có thể chạy audit trực tiếp. [Schema intake](src/resources/ugui-intake.ts) · [Schema handoff](src/resources/ugui-plan.ts)

## 1. Luồng và điều kiện chuyển chặng

| Chặng | Role chịu trách nhiệm | Đầu ra và điều kiện qua cổng |
| --- | --- | --- |
| 1. Intake | BA | Chốt phạm vi, lối vào, trạng thái, hành vi, thiết bị và tiêu chí kiểm. Ghi rõ gợi ý nguồn thiết kế, phần thiếu và câu hỏi có ảnh hưởng đến nghiệm thu. |
| 2. Khảo sát thiết kế | Resource Resolver | Xác định đúng file, revision, frame, node và variant cho từng trạng thái. Lưu ảnh tham chiếu, metadata layout và danh sách asset ứng viên. |
| 3. Khảo sát Unity và lập yêu cầu export | Planner, chế độ đọc | Đối chiếu thiết kế với checkout. Bàn giao cây đích, binding dự kiến và danh sách export đủ để Resolver thực hiện. Với scene cũ, kèm cây hiện trạng và cách chuyển từng nhánh. |
| 4. Export và chốt contract | Resource Resolver, sau đó BA | Resolver xuất và kiểm từng asset theo yêu cầu. BA chốt contract từ thiết kế và asset đã xác minh. Theo workflow đích, Controller yêu cầu đạt cả `ugui-validate` và `validate-task` trước khi dispatch. |
| 5. `PLAN` | Planner, chế độ đọc | Hoàn thiện plan, đặc tả UGUI, binding map, self-check và Visual QA cases dựa trên contract đã duyệt. Controller chỉ mở Implementer khi CLI xác nhận đủ dữ liệu. |
| 6. `IMPLEMENT` | Implementer, giữ lease ghi | Dựng và nối màn thật. Nộp audit asset, audit cấu trúc, kiểm hành vi và ảnh tự kiểm trên cùng checkout. Mở QA sau khi report đạt và lease đã trả. |
| 7. QA độc lập | Tester và Reviewer | Tester kiểm hành vi và Visual QA. Reviewer kiểm diff, cấu trúc, code tạo UI runtime và tác động lên màn dùng chung. Controller collect khi đủ report hợp lệ. |
| 8. Tích hợp | Integrator | Xác nhận checkout đã qua QA, chạy các lệnh nghiệm thu được duyệt và nộp evidence cuối. Controller chạy `verify`. |

Controller sở hữu điều phối, cổng, session receipt, lease và recovery. Các role giao việc qua artifact do mình sở hữu. Khảo sát Planner ở chặng 3 là một chặng intake đọc riêng, có session và đầu ra được Controller ghi nhận. Chặng 5 dùng lại dữ liệu khảo sát và đối chiếu revision chính thức. Cách này giữ điều kiện hiện hành rằng contract phải hợp lệ trước dispatch. Nếu công cụ chưa hỗ trợ chặng khảo sát mới, triển khai chặng đó cùng phiên bản workflow mới trước khi bật cổng bắt buộc. [Controller hiện có](src/orchestration/controller-session.ts) · [Cổng resource hiện có](src/resources/figma-resolver.ts)

## 2. BA và Resource Resolver chốt nguồn thiết kế

### BA

- Với mỗi trạng thái bắt buộc, ghi ID ổn định, lối vào thật, thao tác để tới trạng thái, fixture hoặc điều kiện dữ liệu, hành vi mong đợi và nguồn thiết kế được ticket chỉ tới. Bao phủ các trạng thái có liên quan như mở/đóng, tab, danh sách rỗng, loading, lỗi và tương tác bị vô hiệu hóa.
- Ghi viewport tham chiếu của thiết kế, phạm vi tỷ lệ màn hình cần hỗ trợ, safe area hoặc hướng màn hình nếu có yêu cầu, cùng phần được phép thay đổi theo dữ liệu. Mỗi tiêu chí nghiệm thu có ID và kết quả quan sát được.
- Với màn cũ, ghi hành vi, nguồn dữ liệu và lối vào cần giữ. Những sai khác thị giác được yêu cầu sửa phải chỉ rõ màn, trạng thái hoặc vùng tương ứng. Ảnh hiện trạng dùng để khảo sát. Thiết kế đã được xác nhận là chuẩn nghiệm thu hình ảnh.
- Ghi câu hỏi vào `clarification-log.json` khi có nhiều cách hiểu làm đổi phạm vi hoặc tiêu chí. Quyết định kỹ thuật như cách đặt anchor và chia prefab thuộc Planner. Quyết định chọn giữa các thiết kế mâu thuẫn hoặc duyệt một thiết kế mới thuộc người có thẩm quyền với thiết kế. BA lưu nguồn quyết định vào contract.
- Nếu ticket yêu cầu thiết kế mới hoặc bổ sung state mà nguồn hiện tại chưa có, BA ghi phần cần thiết kế và tiêu chí duyệt. Bản thiết kế mới phải được duyệt và có nguồn xác định trước khi Resolver bắt đầu export cho state đó. Với công việc chỉ sửa cấu trúc trong scene cũ, BA có thể chốt bằng chứng nghiệm thu hiện có nếu yêu cầu không phụ thuộc vào Figma.

### Resource Resolver, lượt khảo sát

- Với mỗi trạng thái, ghi file key, revision có thể xác minh, frame/node ID, variant, kích thước frame và ảnh tham chiếu. Lưu cây layer có liên quan, bounds, thứ tự lớp, clipping, constraints/Auto Layout, khoảng cách, typography, màu/opacity và hiệu ứng cần cho Planner. Ghi rõ layer nào chỉ xuất hiện trong một state hoặc variant. Planner chuyển các giá trị này sang đơn vị và component của Canvas mục tiêu, kèm quy tắc khi viewport thay đổi hoặc chữ dài hơn.
- Đối chiếu link, tên frame và ảnh trong ticket. Nhiều ứng viên phù hợp thì ghi bằng chứng và trả `AMBIGUOUS`. Quyền truy cập, revision hoặc frame bắt buộc chưa xác minh được thì trả `BLOCKED`, kèm tài nguyên cần bổ sung. Khi thiết kế chỉ có ảnh được duyệt, ảnh có thể làm reference trong phạm vi contract cho phép. Nguồn asset triển khai vẫn cần được xác nhận riêng.
- Giữ ảnh nguyên frame trong `references` cho Visual QA. Đánh dấu ảnh mockup, ảnh ghép và ảnh chụp toàn màn là `REFERENCE_ONLY`. Ghi tên hoặc ID asset ứng viên cùng phạm vi sử dụng để Planner chọn trên cơ sở bằng chứng.

## 3. Planner quyết định cách chia asset, Resolver thực hiện export

Planner lập `export-request.json` từ metadata Figma và cây Unity đích. Mỗi dòng ghi `asset_id`, các `usage_id`, state/variant, file key, revision, node/group ID, node/field Unity đích dự kiến, mục đích, phương án reuse hoặc export, và lý do gộp/tách. Ghi định dạng, scale, kích thước dự kiến, crop/padding, nền trong suốt nếu cần, và yêu cầu import có ảnh hưởng đến hiển thị. Một asset có thể phục vụ nhiều vị trí. Mỗi lần dùng có `usage_id` riêng và được đối chiếu trong binding map.

| Trường hợp | Quy tắc |
| --- | --- |
| Các lớp trang trí cùng xuất hiện, di chuyển, co giãn và đổi state như một khối | Export node/group trang trí thành một asset. Ghi bounds và hiệu ứng cần giữ. |
| Các phần có tương tác, state, animation, layout, clipping hoặc khả năng tái dùng riêng | Tách theo đơn vị dùng trong Unity. Ví dụ, nền nút, icon đổi theo state và label là ba thành phần. Label động hoặc được dịch dùng text component của dự án. |
| Panel, viền hoặc nền nút đổi kích thước và cần giữ góc | Xuất phần nền riêng. Plan ghi `Sliced`, border trái/phải/trên/dưới tính theo pixel của sprite sau crop, quy tắc PPU nếu dự án cần và kích thước nhỏ nhất phải kiểm. Nếu hình không hỗ trợ 9-slice, Planner phải chốt cấu trúc hoặc asset khác trước khi duyệt. |
| Icon hoặc hình nguyên tỷ lệ | Xuất sprite riêng khi có mục đích sử dụng độc lập. Chốt `Simple` và `preserveAspect` theo yêu cầu. Với icon căn theo hình nhìn thấy, ghi padding hoặc bounds để Unity căn đúng. |
| Vùng clip | Dùng geometry Unity cho clip chữ nhật. Nếu clip theo hình, xuất riêng graphic định hình khi cần. Asset nội dung giữ riêng khi cần cuộn, đổi hoặc tái dùng. |
| Figma effect, blend hoặc gradient phụ thuộc nền | Kiểm thử export trên nền dự kiến. Nếu cần gộp lớp nền để giữ hình, Planner phải xác nhận khối gộp vẫn đáp ứng layout, trạng thái và tương tác. Nếu chưa đạt, ghi vấn đề và trả Planner/BA theo ảnh hưởng. |
| Có asset Unity phù hợp | Ghi file/GUID và các trường hợp dùng dự kiến. Đối chiếu với thiết kế đã duyệt và xác minh qua resolver hiện có khi có nguồn export. Đổi import settings của asset dùng chung cần kiểm các nơi bị ảnh hưởng hoặc dùng asset riêng đã được đưa vào phạm vi. |

Resolver xuất **đúng node hoặc group** theo từng dòng. Với mỗi file, đối chiếu file key/revision/node/variant, mở ảnh hoặc xem render, kiểm kích thước, cắt viền, alpha/padding, hiệu ứng và thành phần thừa. Với `Sliced`, giữ đủ pixel cho vùng border và vùng giữa. Nếu tái export ở scale khác, Planner cập nhật và xác nhận lại border theo kích thước mới. Ghi file nguồn, kích thước thực, scale, đường dẫn trong resources, hash và provenance vào manifest theo schema. Nếu nguồn đi qua approved URL/catalog, ghi mapping và xác minh file đã lấy trước khi mở Implementer.

Resolver trả Planner khi export đúng node vẫn cần đổi ranh giới group, crop hoặc cách dùng. Resolver trả BA khi ảnh hưởng thiết kế hay tiêu chí. Planner cập nhật yêu cầu và ghi revision trước khi Resolver xuất lại. BA xác nhận coverage các state/usage bắt buộc và chốt contract từ manifest đã kiểm. Khi contract đã chốt, thay đổi nguồn phải qua quy tắc hiệu lực ở mục 7.

## 4. Planner đặc tả UGUI và xử lý scene cũ

### Đặc tả UGUI

Đề xuất artifact `<planner-id>.ugui.json`, được liên kết từ implementation plan và đăng ký làm evidence. Phạm vi là các node tạo/sửa/xóa và các node cha hoặc phụ thuộc cần chứng minh layout, lối vào và hành vi. Mỗi dòng cần đủ dữ liệu để Implementer dựng và gate đối chiếu:

- **Định danh và cây.** ID ổn định, scene/prefab sở hữu, locator dựa trên vị trí trong hierarchy và loại component, parent, component bắt buộc, thứ tự sibling khi ảnh hưởng lớp hiển thị. Ghi reuse/tạo/đổi parent/thay/bỏ, cùng prefab gốc, variant hay scene override cần sửa. Locator trùng hoặc không thể xác định phải được giải quyết trước khi giao.
- **Cách tạo và vòng đời.** Khung màn, vùng layout, nút, tab, viewport và template được author trong scene/prefab. Màn có thể được instantiate từ prefab theo lối vào thật. Runtime được khai báo theo từng nhánh cho bind dữ liệu, đổi state, sinh item từ template hoặc ngoại lệ đã duyệt. Ghi parent, prefab/template, script sở hữu, thời điểm tạo và cách dọn/tái dùng. Ngoại lệ phải có lý do từ yêu cầu hoặc kiến trúc đã xác minh và mục tự kiểm tương ứng.
- **Layout.** Ghi Canvas/Canvas Scaler liên quan, safe area nếu có, reference viewport, axes cố định hoặc stretch, `anchorMin`, `anchorMax`, `pivot` và giá trị vị trí/kích thước tương ứng. Trục cố định dùng anchored position và size. Trục stretch dùng offset hai mép. Ghi layout owner cho trục do LayoutGroup, LayoutElement hoặc ContentSizeFitter điều khiển, kèm padding, spacing và giới hạn kích thước khi áp dụng. Pivot theo điểm neo của animation hoặc hướng nội dung phát triển. Ví dụ, nút đóng bám góc phải trên, nền stretch theo parent, content cuộn dọc tăng xuống từ mép trên.
- **Clipping và input.** Ghi `none`, `RectMask2D` cho clip chữ nhật hoặc `Mask` cho clip theo graphic. Ghi vị trí mask, nhánh bị clip, padding/softness hoặc `showMaskGraphic` nếu áp dụng. Với ScrollRect, ghi liên kết viewport/content và hướng cuộn. Ghi raycast và vùng tương tác ở các node có ảnh hưởng đến input.
- **Hiển thị và nguồn.** Với mỗi Image được tác động, ghi binding ID, field nhận sprite, giá trị `Image.type`, border/PPU khi dùng `Sliced`, giữ tỷ lệ khi cần và thiết lập fill cho `Filled`. Ghi rõ nếu từng state dùng sprite khác. Kế hoạch tham chiếu binding map hiện có để kiểm provenance, GUID và sub-asset khi cần.
- **Kiểm.** Nối node và binding tới acceptance ID, check ID, state và evidence dự kiến. Ghi ngưỡng/tolerance có cơ sở cho phép đo layout. Giá trị tổ chức cây hoặc loại component dùng so sánh chính xác. Thuộc tính layout do engine tính được kiểm bằng kích thước/vị trí thực ở viewport đã duyệt.

### Các luồng sửa scene/prefab đang dùng

| Hiện trạng | Planner phải ghi | Implementer phải chứng minh |
| --- | --- | --- |
| Cây và lối vào đúng, cấu hình sai | Component và nơi sở hữu thay đổi. Kỳ vọng trước/sau cho sprite, Image type, border, mask, anchor hoặc pivot. | Diff đúng chỗ. Ảnh và audit ở các kích thước có thể bộc lộ lỗi. |
| Một nhánh sai hierarchy hoặc clipping | Cây trước/sau, prefab gốc/override, RectTransform, tham chiếu cần nối lại và các caller chịu ảnh hưởng. | Branch mới đúng cây, controller và data vẫn nối vào lối vào thật. Những màn dùng chung trong phạm vi đều qua kiểm tra hồi quy đã khai báo. |
| Khung màn đang sinh bằng code | Hàm tạo cây hiện tại, cây prefab đích, lối vào và phương án thay reference. Ghi điểm dừng luồng tạo cũ, phần runtime được giữ và thứ tự chuyển. | Mở màn thật tạo đúng một cây khi lần đầu và khi mở lại. Khung tĩnh tồn tại trong scene/prefab. Chỉ nhánh runtime đã duyệt được tạo thêm. Event/data vẫn hoạt động và luồng tạo cũ không còn được gọi ở lối vào đã chuyển. |

Với cả ba luồng, lưu baseline theo trạng thái với đường dẫn node, thuộc tính sai đã biết, ảnh hiện trạng nếu môi trường cho phép, và nguồn evidence. Baseline ghi rõ lỗi thuộc phạm vi buộc sửa. Chặng khảo sát dùng dữ liệu checkout dưới quyền đọc. Nếu chưa thể quan sát Play Mode, ghi khoảng trống và yêu cầu Implementer chụp baseline dưới lease Unity trước khi sửa phần phụ thuộc. Nếu thông tin hiện có chưa đủ để lập kế hoạch cho nhánh đó, trả `BLOCKED`. Cổng IMPLEMENT yêu cầu các lỗi thuộc phạm vi trong baseline đã được sửa.

## 5. Cổng kiểm và evidence

**`PLAN`.** CLI kiểm schema, scope, checkout, digest contract, manifest/provenance, plan, đặc tả và binding map. Mỗi usage bắt buộc có nguồn hợp lệ, binding và self-check. Mỗi node mới có parent và nơi author xác định. Mỗi mask/anchor/loại Image cần thiết có giá trị hoặc tác nhân layout điều khiển. Kiểm quan hệ parent, ID trùng, locator trùng, coverage của states, trường bắt buộc theo loại component và ngoại lệ runtime. Nếu asset chưa resolve, chỉ mở lại khi đủ file và nguồn được xác minh. Giữ các điều kiện lease và xác thực report hiện có.

**`IMPLEMENT`.** Implementer dùng asset resolver trước import, rồi chạy `source-audit` và audit UGUI mới. Audit xuất expected/actual cho từng node và trường, kèm đường dẫn scene/prefab và các ID liên quan. Kiểm asset/GUID/sub-asset, parent, thứ tự lớp có yêu cầu, component, mask, RectTransform, `Image.type`, border từ asset import và reference controller theo plan. Kiểm cấu trúc serialize từ prefab/scene đã lưu, resolve prefab gốc/variant/override. Nếu trình đọc không resolve an toàn, dùng kiểm Editor được phê duyệt hoặc trả `BLOCKED`. Dùng Play Mode ở luồng thật để kiểm cây runtime, clip, thuộc tính do layout điều khiển và mở lại. Cấu trúc tĩnh phải có bằng chứng serialize. Chụp self-check theo đúng state, fixture và viewport, rồi sửa lỗi trong phạm vi và chạy lại trước khi nhả lease.

**QA độc lập.** Tester chụp ảnh mới ở viewport chuẩn và các viewport bổ sung đã duyệt, chạy Visual QA và kiểm state/hành vi. Các case ghi cách mở, fixture, độ phân giải, scale, reference revision và ngưỡng từ contract. Mask của Visual QA chỉ loại trừ vùng biến động đã duyệt và giữ các cạnh cần kiểm clipping/scale. Reviewer đọc diff và kiểm prefab/scene ownership, tham chiếu, prefab overrides và code path tạo UI ở lối vào thật. Cả hai ghi finding có acceptance/check ID và expected/actual. Integrator dùng kết quả của đúng candidate đã qua QA.

Một report tự khai `PASS` hoặc ảnh nhìn giống chưa đủ. Cổng dựa vào kết quả audit có thể đối chiếu lại, evidence hợp lệ, hash artifact và fingerprint checkout hợp lệ tại thời điểm bàn giao. Bằng chứng sai candidate phải chạy lại. Lỗi như sai sprite, `Simple` thay cho `Sliced` hoặc toàn màn tạo runtime đều chặn trước khi dispatch Tester/Reviewer, kể cả khi toàn ảnh vượt ngưỡng Visual QA.

Kiểm điều kiện chuyển chặng khi sinh dispatch, khi cấp lease và khi collect/verify theo phạm vi cổng tương ứng. Lệnh gọi trực tiếp phải chịu cùng điều kiện như Controller. Khi kiểm runtime, đối chiếu cây ở lối vào thật với cấu trúc serialize và danh sách nhánh runtime đã duyệt trong phạm vi màn. Báo nhánh phát sinh ngoài plan và kiểm số lượng instance theo từng state/mở lại.

## 6. Hợp đồng artifact đề xuất

| Artifact | Chủ sở hữu | Liên kết bắt buộc |
| --- | --- | --- |
| `clarification-log.json`, `requirement-contract.json`, `task-contract.json` | BA | Ticket, quyết định thiết kế, state và acceptance IDs. Contract cuối tham chiếu nguồn thiết kế và required usages đã xác minh. |
| `design-survey.json` | Resource Resolver | State ID tới file/revision/frame, ảnh tham chiếu và metadata layer cần dùng. |
| `export-request.json` và khảo sát Unity | Planner intake | Design survey, phạm vi yêu cầu, checkout, asset/usage IDs và cây Unity dự kiến. |
| `figma-resource-manifest.json` và provenance | Resource Resolver ghi manifest. CLI giữ provenance. | Export request revision, nguồn và file/hash thực cho từng asset, cùng reference theo state. |
| `*.plan.json`, `*.bindings.json`, `*.ugui.json` | Planner | Contract, manifest, export request đã thực hiện, node/binding/check IDs và cách xử lý scene cũ nếu áp dụng. |
| Report và evidence | Implementer, Tester, Reviewer, Integrator theo slot | Artifact digest, candidate fingerprint hoặc receipt liên kết với candidate, các kết quả theo check ID. |

Dùng schema version, task ID, author role và revision trên artifact mới. Artifacts theo round ghi thêm round. Chốt digest của đúng bản đầu vào khi qua cổng và lưu receipt trước khi xuất dispatch. Payload audit có đường dẫn Unity, locator, check ID, expected, actual, trạng thái và nguồn bằng chứng. Người nhận có thể đi từ lỗi tới component hoặc yêu cầu gốc mà không cần đọc toàn bộ log.

## 7. Thay đổi, repair và khôi phục

- **Sai bản dựng so với plan.** Trả Implementer sửa trong chặng hiện tại, giữ nguyên bản duyệt, tăng revision report và chạy lại checks liên quan. Nếu đã qua QA, tạo repair theo phiên bản workflow và roster hiện có. QA phải xác nhận evidence trên candidate mới theo phạm vi ảnh hưởng.
- **Sai thiết kế kỹ thuật hoặc chia asset.** Trả Planner, gọi lại Resolver nếu cần export, chạy lại kiểm nguồn và `PLAN`. Nếu thay đổi đụng vào dữ liệu đã chốt trong contract, BA phải chốt lại contract trước khi duyệt plan mới. Reuse evidence chỉ khi đầu vào và phạm vi liên quan có thể chứng minh vẫn hợp lệ.
- **Thiếu, mơ hồ hoặc đổi revision thiết kế, state hay tiêu chí.** Quay về BA/Resolver theo lỗi. Giữ lại revision cũ để truy vết. Với trường hợp cần quyết định của chủ thiết kế, Controller nêu lựa chọn cụ thể cùng ảnh hưởng tới phạm vi hoặc kết quả. Khi nhận quyết định, cập nhật contract, export và plan theo các quan hệ phụ thuộc trước khi mở lại writer.
- **Đổi artifact đã cấp cho writer.** Controller ngừng cấp lease cho assignment cũ, phối hợp dừng và xác nhận writer đã trả lease trước khi cấp lại. Dùng receipt thế hệ mới và cập nhật digest. Không dùng manifest cũ để mở slot. Rà diff viết dở và giữ phần hợp lệ trong phạm vi khi tiếp tục.
- **Lỗi môi trường hoặc evidence.** Trả `BLOCKED` theo đúng chuyên trách nếu thiếu quyền, Unity, nguồn thiết kế hoặc cách xác minh. Evidence hết hiệu lực yêu cầu chạy lại check trên candidate hiện tại. Phân biệt `WAITING` khi đang chờ report/lease, `REWORK` khi đầu ra sai có thể sửa, và `BLOCKED` khi thiếu điều kiện để tiếp tục. Báo stage, role, artifact, check và hành động cần thực hiện.
- **Recovery.** Sau restart, đọc chặng, artifact digest, slot, session receipt và lease. Đối chiếu native session trước khi tạo mới. Gọi lại gate phải tái tạo được dispatch từ receipt và tránh cấp hai writer. Chỉ thu hồi lease theo giao thức hiện có sau khi xác minh phiên cũ đã dừng.

## 8. Thứ tự triển khai và tiêu chí nghiệm thu

1. Hợp nhất schema UGUI giữa intake, handoff và audit. Dùng trường bắt buộc theo chặng, hỗ trợ đọc hoặc migrate revision cũ. Kiểm tương thích giữa plan đã duyệt và audit, gồm ca nhiều scene/prefab, sửa tại chỗ và thay nhánh runtime.
2. Gắn `ugui-validate` vào chặng khảo sát và kiểm export của Controller theo workflow mới. Kiểm coverage trước khi chốt contract và giữ gate Figma của `validate-task`. Kiểm ca `validate-task` đạt nhưng artifact intake sai để chứng minh workflow mới chặn dispatch. Kiểm thiếu state, frame mơ hồ, sai revision, export nhầm group/variant, crop mất viền và thiếu source bắt buộc.
3. Yêu cầu `ugui_path` và pin digest đặc tả cùng binding map ở `PLAN` cho workflow mới. Hoàn thiện audit serialize và Play Mode ở `IMPLEMENT`, rồi bắt buộc evidence trên đúng candidate. Dùng `source-audit` hiện có cho nhận dạng asset. Kiểm ca sai asset, `Image.type`, anchor/pivot, mask properties, border/PPU, prefab override, reference trỏ sai đích và nhánh runtime ngoài plan. Mỗi ca phải chặn mở QA và trả đúng node/trường lệch.
4. Kiểm cutover scene cũ qua lối vào thật. Tối thiểu có một ca sửa thuộc tính ở asset/prefab dùng chung và một ca thay nhánh runtime: giữ dữ liệu, nối lại reference, mở/đóng/mở lại và xác nhận chỉ có một cây. Xác nhận quyền của Reviewer/Planner, stale evidence, repair và recovery qua các chặng mới.
5. Chạy build, test CLI, rồi thử hai task Kepler thật: một UI mới và một scene đang dùng cần sửa. Mỗi task phải có đủ session receipt, manifest, evidence và vòng repair có hướng xử lý đúng. Chỉ coi phiên bản workflow mới đạt khi các case âm bị chặn ở đúng cổng và ca hợp lệ đi tới `verify`.

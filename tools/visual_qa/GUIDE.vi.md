# Hướng dẫn Visual QA

Tool so sánh ảnh demo chuẩn với screenshot implementation. Tool đo khác biệt
bằng pixel, màu, cạnh, SSIM, Delta E, OCR và hình học.

## 1. Cài môi trường

Từ root repository:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r tools/visual_qa/requirements.txt
python -m pip install -r tools/visual_qa/requirements-ocr-adapters.txt
```

Kiểm tra:

```bash
python - <<'PY'
import cv2, numpy, skimage
from rapidocr_onnxruntime import RapidOCR
print("Visual QA dependencies OK")
PY
```

Mỗi terminal mới cần chạy lại `source .venv/bin/activate`.

## 2. So sánh một cặp ảnh

```bash
python tools/visual-qa compare \
  --reference ./demo.png \
  --implementation ./screenshot.png \
  --output ./visual-qa-report \
  --profile ui
```

Hai ảnh phải cùng kích thước. Tool giữ nguyên tọa độ pixel; ảnh khác độ phân
giải sẽ bị từ chối thay vì tự resize làm sai số đo.

## 3. Chọn profile

- `strict`: UI pixel-perfect, ngưỡng thấp.
- `ui`: profile mặc định cho màn hình ứng dụng.
- `game`: chịu nhiễu render, particle và lighting nhiều hơn.

## 4. Bật OCR

Tạo `ocr.json`:

```json
{
  "ocr": true,
  "ocr_backend": "auto",
  "ocr_lang": "en"
}
```

Chạy:

```bash
python tools/visual-qa compare \
  --reference ./demo.png \
  --implementation ./screenshot.png \
  --output ./visual-qa-report \
  --config ./ocr.json
```

`auto` dùng RapidOCR trước. PaddleOCR chỉ là fallback khi chạy trên Python có
wheel PaddlePaddle tương thích.

## 5. Đọc kết quả

- `report.json`: dữ liệu máy đọc.
- `report.md`: hướng dẫn sửa cho agent.
- `annotated.png`: bbox có ID `D001`, `D002`, ...
- `heatmap.png`: cường độ khác biệt.
- `overlay.png`: ảnh chồng 50/50 để thấy lệch vị trí.
- `crops/D001_reference.png`: vùng reference.
- `crops/D001_implementation.png`: vùng implementation.
- `crops/D001_difference.png`: khác biệt vùng đó.
- `debug/`: mask màu, cạnh và fused mask.

Trong `report.json`:

- `mean_delta`, `max_delta`: độ lệch màu RGB.
- `mean_delta_e`, `max_delta_e`: CIEDE2000.
- `ssim`: độ giống cấu trúc.
- `position_deviation`: `dx`, `dy`.
- `size_deviation`: `dw`, `dh`.
- `shape_iou`: độ chồng hình học.
- `categories`: `COLOR`, `SHAPE`, `POSITION`, `SIZE`, `TYPOGRAPHY`,
  `CONTENT`, `MISSING`, `EXTRA`.
- `severity`: `LOW`, `MEDIUM`, `HIGH`.

## 6. Batch compare

Tạo `manifest.json`:

```json
[
  {
    "reference": "./screens/home-demo.png",
    "implementation": "./screens/home-current.png",
    "output": "./reports/home"
  },
  {
    "reference": "./screens/battle-demo.png",
    "implementation": "./screens/battle-current.png",
    "output": "./reports/battle"
  }
]
```

Chạy:

```bash
python tools/visual-qa batch --manifest ./manifest.json --profile ui
```

## 7. Vòng lặp làm Unity UI/VFX

1. Chụp screenshot reference và implementation cùng resolution.
2. Chạy `visual-qa compare`.
3. Mở `report.md` và `annotated.png`.
4. Sửa đúng region có ID tương ứng.
5. Chụp screenshot mới.
6. Chạy lại cùng lệnh.
7. Chỉ kết thúc khi report trả `passed: true`.

Tool không tự sửa Unity code. Agent dùng bbox, crop và số đo trong report để
sửa đúng component, tránh sửa nhầm vùng đã khớp.

## 8. CI

CLI trả exit code `0` khi PASS và `1` khi FAIL:

```bash
set -e
source .venv/bin/activate
python tools/visual-qa compare \
  --reference ./demo.png \
  --implementation ./screenshot.png \
  --output ./visual-qa-report \
  --profile strict
```


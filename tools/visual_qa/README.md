# Visual QA CLI

Hướng dẫn đầy đủ bằng tiếng Việt: [GUIDE.vi.md](GUIDE.vi.md).

Compare a reference demo image with an implementation screenshot.

```bash
python -m tools.visual_qa compare \
  --reference ./demo.png \
  --implementation ./screenshot.png \
  --output ./visual-qa-report/
```

From repository root, `python tools/visual-qa compare ...` is equivalent.

The command writes `report.json`, `report.md`, `annotated.png`, `heatmap.png`,
`overlay.png`, per-issue crops, and debug masks. It exits `0` on PASS and `1`
on FAIL. Resolution mismatch is a hard error because coordinates must stay
honest. Thresholds can be overridden with a JSON file:

```json
{"pixel_threshold": 12, "min_region_area": 8, "pass_changed_fraction": 0.001, "ocr": true}
```

Profiles: `strict`, `ui`, `game`. Use `--profile strict` for pixel-accurate UI
and `--profile game` for noisy real-time renders. `batch` accepts a JSON
manifest with `reference`, `implementation`, and `output` per pair.

The engine uses OpenCV Canny, scikit-image SSIM/CIEDE2000, and PaddleOCR when
installed. Missing optional packages fall back to deterministic Pillow logic;
OCR failures are recorded in `report.json` and never hide visual differences.

For Python 3.14, install the adapter `python -m pip install -r
tools/visual_qa/requirements-ocr-adapters.txt`. Set `"ocr": true` and leave
`"ocr_backend": "auto"`; RapidOCR runs first and PaddleOCR remains a fallback.

OCR matches include text similarity, missing/extra text, text bbox, position
delta, width/height delta as font-size proxy, and center alignment delta.
Geometry matching reports IoU and `dx/dy/dw/dh`; unmatched connected regions
become evidence-backed `MISSING` or `EXTRA` issues.

Install core dependencies with `python -m pip install -r
tools/visual_qa/requirements.txt`. OCR is a separate add-on because
PaddlePaddle has no wheel for Python 3.14; use a Paddle-supported Python and
install `tools/visual_qa/requirements-ocr.txt` there.


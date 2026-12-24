"""Image comparison engine.

The core uses Pillow and the standard library, so the CLI works in a clean
Python environment. OpenCV and scikit-image are optional accelerators.
"""
from __future__ import annotations

import json
import math
import shutil
from difflib import SequenceMatcher
from collections import deque
from pathlib import Path
from typing import Dict, Iterable, List, Tuple

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageOps

try:
    import numpy as _np
    from skimage.color import rgb2lab as _rgb2lab, deltaE_ciede2000 as _delta_e
except ImportError:  # Optional P0 fallback remains dependency-free.
    _np = _rgb2lab = _delta_e = None

try:
    import cv2 as _cv2
except ImportError:
    _cv2 = None

try:
    from skimage.metrics import structural_similarity as _structural_similarity
except ImportError:
    _structural_similarity = None

try:
    from paddleocr import PaddleOCR as _PaddleOCR
except ImportError:
    _PaddleOCR = None

try:
    from rapidocr_onnxruntime import RapidOCR as _RapidOCR
except ImportError:
    _RapidOCR = None

DEFAULT_CONFIG = {
    "pixel_threshold": 18,
    "edge_threshold": 35,
    "min_region_area": 16,
    "merge_gap": 4,
    "pass_changed_fraction": 0.002,
    "pass_issue_count": 0,
    "color_weight": 0.65,
    "structure_weight": 0.35,
    "severity_high_fraction": 0.20,
    "severity_medium_fraction": 0.05,
    "ocr": False,
    "ocr_lang": "en",
    "ocr_backend": "auto",
    "typography_alignment_px": 1,
    "typography_font_delta_px": 1,
    "typography_color_delta": 8,
    "typography_stroke_delta": 0.02,
}

CONFIG_PROFILES = {
    "strict": {"pixel_threshold": 10, "edge_threshold": 20, "min_region_area": 8, "pass_changed_fraction": 0.0005},
    "ui": {"pixel_threshold": 18, "edge_threshold": 35, "min_region_area": 16, "merge_gap": 4},
    "game": {"pixel_threshold": 28, "edge_threshold": 45, "min_region_area": 32, "merge_gap": 6},
}


def _load(path: Path) -> Image.Image:
    if not path.is_file():
        raise FileNotFoundError(path)
    with Image.open(path) as image:
        return image.convert("RGB")


def _gray(image: Image.Image) -> Image.Image:
    return ImageOps.grayscale(image)


def _edge(image: Image.Image) -> Image.Image:
    if _cv2 is not None and _np is not None:
        gray = _np.asarray(_gray(image))
        edges = _cv2.Canny(gray, 50, 150)
        return Image.fromarray(edges, mode="L")
    # FIND_EDGES is deterministic and available without OpenCV.
    return _gray(image).filter(ImageFilter.FIND_EDGES)


def _mask_pixels(reference: Image.Image, implementation: Image.Image, threshold: int):
    a = reference.load(); b = implementation.load()
    mask = Image.new("L", reference.size, 0); out = mask.load()
    changed = 0; total = reference.width * reference.height
    max_delta = 0; delta_sum = 0
    for y in range(reference.height):
        for x in range(reference.width):
            p, q = a[x, y], b[x, y]
            delta = max(abs(p[i] - q[i]) for i in range(3))
            max_delta = max(max_delta, delta); delta_sum += delta
            if delta >= threshold:
                out[x, y] = 255; changed += 1
    return mask, changed, total, max_delta, delta_sum / total


def _mask_difference(a: Image.Image, b: Image.Image, threshold: int):
    # Absolute greyscale difference, thresholded.
    return ImageChops.difference(a, b).point(lambda p: 255 if p >= threshold else 0)


def _ssim(a: Image.Image, b: Image.Image) -> float:
    """Global luminance SSIM approximation, dependency-free fallback."""
    if _structural_similarity is not None and _np is not None:
        aa, bb = _np.asarray(_gray(a)), _np.asarray(_gray(b))
        min_side=min(aa.shape[0], aa.shape[1])
        if min_side >= 3:
            win_size=min(7, min_side if min_side % 2 else min_side-1)
            score = _structural_similarity(aa, bb, data_range=255, win_size=win_size)
            return round(float(score), 6)
    pa = list(_gray(a).getdata()); pb = list(_gray(b).getdata()); n = len(pa)
    if not n: return 1.0
    ma, mb = sum(pa) / n, sum(pb) / n
    va = sum((v - ma) ** 2 for v in pa) / n; vb = sum((v - mb) ** 2 for v in pb) / n
    cov = sum((x - ma) * (y - mb) for x, y in zip(pa, pb)) / n
    c1, c2 = 6.5025, 58.5225
    value = ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2))
    return round(max(0.0, min(1.0, value)), 6)


def _delta_e_metrics(a: Image.Image, b: Image.Image):
    if _np is None:
        return None, None
    aa = _np.asarray(a, dtype=_np.float32) / 255.0; bb = _np.asarray(b, dtype=_np.float32) / 255.0
    values = _delta_e(_rgb2lab(aa), _rgb2lab(bb))
    return round(float(values.mean()), 4), round(float(values.max()), 4)


def _dilate(mask: Image.Image, radius: int) -> Image.Image:
    if radius <= 0:
        return mask
    return mask.filter(ImageFilter.MaxFilter(radius * 2 + 1))


def _components(mask: Image.Image, min_area: int) -> List[Tuple[int, int, int, int, int]]:
    pix = mask.load(); w, h = mask.size; seen = bytearray(w * h); found = []
    for y in range(h):
        for x in range(w):
            idx = y * w + x
            if seen[idx] or pix[x, y] == 0:
                continue
            seen[idx] = 1; q = deque([(x, y)]); xs=[]; ys=[]
            while q:
                cx, cy = q.popleft(); xs.append(cx); ys.append(cy)
                for nx, ny in ((cx+1,cy),(cx-1,cy),(cx,cy+1),(cx,cy-1)):
                    if 0 <= nx < w and 0 <= ny < h:
                        ni = ny*w+nx
                        if not seen[ni] and pix[nx,ny] != 0:
                            seen[ni] = 1; q.append((nx, ny))
            area = len(xs)
            if area >= min_area:
                found.append((min(xs), min(ys), max(xs)+1, max(ys)+1, area))
    return found


def _foreground_components(image: Image.Image, min_area: int):
    """Find connected visual regions relative to the image border background."""
    image=image.convert("RGB"); w,h=image.size; pix=image.load()
    border=[]
    for x in range(w): border.extend((pix[x,0],pix[x,h-1]))
    for y in range(1,max(1,h-1)): border.extend((pix[0,y],pix[w-1,y]))
    bg=tuple(sum(v[i] for v in border)/len(border) for i in range(3))
    mask=Image.new("L", image.size, 0); out=mask.load()
    for y in range(h):
        for x in range(w):
            rgb=pix[x,y]
            if math.sqrt(sum((rgb[i]-bg[i])**2 for i in range(3))) > 22: out[x,y]=255
    return _components(mask, min_area), mask


def _match_geometry(reference, implementation, min_area):
    ref_regions,_ = _foreground_components(reference, min_area)
    impl_regions,_ = _foreground_components(implementation, min_area)
    candidates=[]
    for ri,r in enumerate(ref_regions):
        for ii,i in enumerate(impl_regions):
            iou=_iou(r[:4],i[:4]); rc=((r[0]+r[2])/2,(r[1]+r[3])/2); ic=((i[0]+i[2])/2,(i[1]+i[3])/2)
            distance=math.hypot(rc[0]-ic[0],rc[1]-ic[1]); scale=max(reference.size)
            score=iou + max(0.0,1-distance/max(1,scale))*0.25
            candidates.append((score,ri,ii,iou,distance))
    matches=[]; used_r=set(); used_i=set()
    for score,ri,ii,iou,distance in sorted(candidates, reverse=True):
        if ri in used_r or ii in used_i or (iou < 0.05 and distance > max(reference.size)*0.08): continue
        used_r.add(ri); used_i.add(ii); r=ref_regions[ri]; i=impl_regions[ii]
        matches.append({"reference_bbox":list(r[:4]),"implementation_bbox":list(i[:4]),"iou":round(iou,4),
                        "dx":i[0]-r[0],"dy":i[1]-r[1],"dw":(i[2]-i[0])-(r[2]-r[0]),"dh":(i[3]-i[1])-(r[3]-r[1]),"status":"MATCH"})
    for ri,r in enumerate(ref_regions):
        if ri not in used_r: matches.append({"reference_bbox":list(r[:4]),"implementation_bbox":None,"iou":0,"dx":None,"dy":None,"dw":None,"dh":None,"status":"MISSING"})
    for ii,i in enumerate(impl_regions):
        if ii not in used_i: matches.append({"reference_bbox":None,"implementation_bbox":list(i[:4]),"iou":0,"dx":None,"dy":None,"dw":None,"dh":None,"status":"EXTRA"})
    return matches


def _iou(a, b):
    x1=max(a[0],b[0]); y1=max(a[1],b[1]); x2=min(a[2],b[2]); y2=min(a[3],b[3])
    inter=max(0,x2-x1)*max(0,y2-y1)
    union=(a[2]-a[0])*(a[3]-a[1])+(b[2]-b[0])*(b[3]-b[1])-inter
    return inter/union if union else 0.0


def _metrics(ref, impl, box, color_mask, structure_mask, width, height):
    x1,y1,x2,y2=box; crop_a=ref.crop((x1,y1,x2,y2)); crop_b=impl.crop((x1,y1,x2,y2))
    _, area, _, max_delta, mean_delta = _mask_pixels(crop_a, crop_b, 1)
    mean_delta_e, max_delta_e = _delta_e_metrics(crop_a, crop_b)
    region_pixels=(x2-x1)*(y2-y1)
    ref_ink = _ink_fraction(crop_a); impl_ink = _ink_fraction(crop_b)
    color_area=sum(1 for p in color_mask.crop(box).getdata() if p)
    struct_area=sum(1 for p in structure_mask.crop(box).getdata() if p)
    ref_box=[x1,y1,x2,y2]
    normalized=[round(x1/width,6),round(y1/height,6),round((x2-x1)/width,6),round((y2-y1)/height,6)]
    # Position and size are measured against the same changed region. These are
    # explicit zero values instead of guesses when no correspondence is known.
    return {"reference_bbox": ref_box, "implementation_bbox": ref_box,
            "normalized_bbox": normalized, "position_deviation": {"dx": 0, "dy": 0},
            "size_deviation": {"dw": 0, "dh": 0}, "mean_delta": round(mean_delta,3),
            "max_delta": max_delta, "mean_delta_e": mean_delta_e, "max_delta_e": max_delta_e,
            "ssim": None, "shape_iou": None,
            "changed_pixels": area, "region_pixels": region_pixels,
            "reference_ink_fraction": ref_ink, "implementation_ink_fraction": impl_ink,
            "color_changed_pixels": color_area, "structure_changed_pixels": struct_area,
            "confidence": round(min(1.0, 0.45 + mean_delta/255*0.55),3)}


def _classify(m, color_threshold=0.65):
    ratio=m["color_changed_pixels"]/(m["changed_pixels"] or 1)
    kinds=[]
    if ratio >= color_threshold: kinds.append("COLOR")
    if m["structure_changed_pixels"] > 0: kinds.append("SHAPE")
    ref_ink = m.get("reference_ink_fraction"); impl_ink = m.get("implementation_ink_fraction")
    if ref_ink is not None and impl_ink is not None:
        if ref_ink > max(0.02, impl_ink * 2.5): kinds.append("MISSING")
        elif impl_ink > max(0.02, ref_ink * 2.5): kinds.append("EXTRA")
    if not kinds: kinds.append("CONTENT")
    return kinds


def _ink_fraction(image: Image.Image) -> float:
    """Estimate non-background content from border color."""
    image=image.convert("RGB"); w,h=image.size
    if not w or not h: return 0.0
    p=image.load(); border=[]
    for x in range(w): border.extend((p[x,0], p[x,h-1]))
    for y in range(1,max(1,h-1)): border.extend((p[0,y], p[w-1,y]))
    bg=tuple(sum(v[i] for v in border)/len(border) for i in range(3))
    ink=sum(1 for rgb in image.getdata() if math.sqrt(sum((rgb[i]-bg[i])**2 for i in range(3))) > 22)
    return round(ink/max(1,w*h), 6)


def _text_style(image: Image.Image, bbox):
    """Estimate raster text style from foreground color, ink area and edge density."""
    x1,y1,x2,y2=bbox; pad=4
    crop=image.crop((max(0,x1-pad),max(0,y1-pad),min(image.width,x2+pad),min(image.height,y2+pad))).convert("RGB")
    pixels=list(crop.getdata()); border=[]; w,h=crop.size; p=crop.load()
    for x in range(w): border.extend((p[x,0],p[x,h-1]))
    for y in range(1,max(1,h-1)): border.extend((p[0,y],p[w-1,y]))
    bg=tuple(sum(v[i] for v in border)/len(border) for i in range(3))
    fg=[rgb for rgb in pixels if math.sqrt(sum((rgb[i]-bg[i])**2 for i in range(3))) > 24]
    if not fg: return {"color":[0,0,0],"ink_fraction":0.0,"edge_fraction":0.0,"bbox_height":y2-y1}
    color=[round(sorted(v[i] for v in fg)[len(fg)//2],1) for i in range(3)]
    gray=_gray(crop); edges=gray.filter(ImageFilter.FIND_EDGES)
    edge_fraction=sum(1 for v in edges.getdata() if v > 80)/max(1,w*h)
    mask=[[math.sqrt(sum((p[x,y][i]-bg[i])**2 for i in range(3))) > 24 for x in range(w)] for y in range(h)]
    boundary=0; foreground=0
    for y in range(h):
        for x in range(w):
            if not mask[y][x]: continue
            foreground += 1
            if any(not mask[ny][nx] for nx,ny in ((x-1,y),(x+1,y),(x,y-1),(x,y+1)) if 0<=nx<w and 0<=ny<h): boundary += 1
    return {"color":color,"ink_fraction":round(len(fg)/len(pixels),4),"edge_fraction":round(edge_fraction,4),"stroke_fraction":round(boundary/max(1,foreground),4),"bbox_height":y2-y1}


def _style_distance(a,b):
    color=math.sqrt(sum((a["color"][i]-b["color"][i])**2 for i in range(3)))
    return {"color_delta":round(color,2),"ink_fraction_delta":round(b["ink_fraction"]-a["ink_fraction"],4),"edge_fraction_delta":round(b["edge_fraction"]-a["edge_fraction"],4),"stroke_delta":round(b.get("stroke_fraction",0)-a.get("stroke_fraction",0),4),"font_size_delta":b["bbox_height"]-a["bbox_height"]}


def _severity(issue, cfg):
    fraction = issue["changed_pixels"] / max(1, issue["region_pixels"])
    if fraction >= float(cfg["severity_high_fraction"]): return "HIGH"
    if fraction >= float(cfg["severity_medium_fraction"]): return "MEDIUM"
    return "LOW"


def _ocr_compare(reference: Image.Image, implementation: Image.Image, cfg):
    """Optional OCR evidence. Never blocks deterministic visual comparison."""
    backend = cfg.get("ocr_backend", "auto")
    use_rapid = _RapidOCR is not None and backend in ("auto", "rapidocr")
    use_paddle = _PaddleOCR is not None and backend in ("auto", "paddleocr") and not use_rapid
    if not cfg.get("ocr") or (not use_rapid and not use_paddle):
        return {"enabled": bool(cfg.get("ocr")), "backend": "rapidocr" if use_rapid else ("paddleocr" if use_paddle else None), "available": use_rapid or use_paddle, "reference": [], "implementation": [], "matches": []}
    try:
        reader = _RapidOCR() if use_rapid else _PaddleOCR(use_angle_cls=True, lang=cfg.get("ocr_lang", "en"), show_log=False)
        def read(image):
            rows=[]
            if use_rapid:
                result, _ = reader(_np.asarray(image))
                for item in result or []:
                    box, text, score = item[0], item[1], item[2]
                    xs=[p[0] for p in box]; ys=[p[1] for p in box]
                    rows.append({"text": text, "confidence": round(float(score), 4), "bbox":[int(min(xs)),int(min(ys)),int(max(xs)),int(max(ys))]})
                return rows
            result = reader.ocr(_np.asarray(image), cls=True)
            for page in result or []:
                for item in page or []:
                    box, payload = item[0], item[1]; xs=[p[0] for p in box]; ys=[p[1] for p in box]
                    rows.append({"text": payload[0], "confidence": round(float(payload[1]), 4), "bbox":[int(min(xs)),int(min(ys)),int(max(xs)),int(max(ys))]})
            return rows
        ref_rows, impl_rows = read(reference), read(implementation)
        matches=[]; used=set()
        for ref_row in ref_rows:
            best=None
            for idx, impl_row in enumerate(impl_rows):
                if idx in used: continue
                similarity=SequenceMatcher(None, ref_row["text"].strip().lower(), impl_row["text"].strip().lower()).ratio()
                rb=ref_row["bbox"]; ib=impl_row["bbox"]; rc=((rb[0]+rb[2])/2,(rb[1]+rb[3])/2); ic=((ib[0]+ib[2])/2,(ib[1]+ib[3])/2)
                distance=math.hypot(rc[0]-ic[0],rc[1]-ic[1]) / max(reference.size)
                score=similarity + max(0.0,1-distance)*0.25
                if best is None or score>best[0]: best=(score,idx,impl_row,similarity)
            if best is None or best[0] < 0.35:
                matches.append({"status":"MISSING","reference":ref_row,"implementation":None}); continue
            _,idx,impl_row,similarity=best; used.add(idx); rb=ref_row["bbox"]; ib=impl_row["bbox"]
            ref_style=_text_style(reference,rb); impl_style=_text_style(implementation,ib); style_delta=_style_distance(ref_style,impl_style)
            align_dx=(ib[0]+ib[2]-rb[0]-rb[2])/2; align_dy=(ib[1]+ib[3]-rb[1]-rb[3])/2
            style_changed=style_delta["color_delta"] > float(cfg.get("typography_color_delta",8)) or abs(style_delta["font_size_delta"]) >= int(cfg.get("typography_font_delta_px",1)) or abs(style_delta["ink_fraction_delta"]) > 0.04 or abs(style_delta["edge_fraction_delta"]) > 0.02 or abs(style_delta.get("stroke_delta",0)) > float(cfg.get("typography_stroke_delta",0.02)) or abs(align_dx) >= float(cfg.get("typography_alignment_px",1)) or abs(align_dy) >= float(cfg.get("typography_alignment_px",1))
            status="TEXT_MISMATCH" if similarity < 0.95 else ("TYPOGRAPHY" if style_changed else "MATCH")
            matches.append({"status":status,"text_similarity":round(similarity,4),"reference":ref_row,"implementation":impl_row,"reference_style":ref_style,"implementation_style":impl_style,"style_delta":style_delta,
                            "dx":ib[0]-rb[0],"dy":ib[1]-rb[1],"dw":(ib[2]-ib[0])-(rb[2]-rb[0]),"dh":(ib[3]-ib[1])-(rb[3]-rb[1]),
                            "font_size_delta":(ib[3]-ib[1])-(rb[3]-rb[1]),"alignment_delta":{"center_dx":round(align_dx,2),"center_dy":round(align_dy,2)}})
        for idx,impl_row in enumerate(impl_rows):
            if idx not in used: matches.append({"status":"EXTRA","reference":None,"implementation":impl_row})
        return {"enabled": True, "backend": "rapidocr" if use_rapid else "paddleocr", "available": True, "reference": ref_rows, "implementation": impl_rows, "matches": matches}
    except Exception as exc:
        return {"enabled": True, "backend": "rapidocr" if use_rapid else "paddleocr", "available": True, "error": str(exc), "reference": [], "implementation": [], "matches": []}


def compare_images(reference_path: Path, implementation_path: Path, output_dir: Path, config=None):
    cfg=dict(DEFAULT_CONFIG); cfg.update(config or {})
    ref=_load(reference_path); impl=_load(implementation_path)
    if ref.size != impl.size:
        raise ValueError(f"Images must have identical resolution: reference={ref.size}, implementation={impl.size}")
    output_dir.mkdir(parents=True, exist_ok=True); (output_dir/"crops").mkdir(exist_ok=True); (output_dir/"debug").mkdir(exist_ok=True)
    color_mask, changed, total, max_delta, mean_delta = _mask_pixels(ref, impl, int(cfg["pixel_threshold"]))
    ref_edges, impl_edges = _edge(ref), _edge(impl)
    edge_mask = _mask_difference(ref_edges, impl_edges, int(cfg["edge_threshold"]))
    fused = ImageChops.lighter(color_mask, edge_mask)
    fused = _dilate(fused, int(cfg["merge_gap"]))
    regions = _components(fused, int(cfg["min_region_area"]))
    issues=[]
    for i,(x1,y1,x2,y2,area) in enumerate(regions,1):
        metrics=_metrics(ref, impl, (x1,y1,x2,y2), color_mask, edge_mask, ref.width, ref.height)
        metrics["ssim"] = _ssim(ref.crop((x1,y1,x2,y2)), impl.crop((x1,y1,x2,y2)))
        metrics["id"]=f"D{i:03d}"; metrics["categories"]=_classify(metrics, float(cfg["color_weight"]))
        metrics["severity"] = _severity(metrics, cfg)
        issues.append(metrics)
        ref.crop((x1,y1,x2,y2)).save(output_dir/"crops"/f"{metrics['id']}_reference.png")
        impl.crop((x1,y1,x2,y2)).save(output_dir/"crops"/f"{metrics['id']}_implementation.png")
        ImageChops.difference(ref.crop((x1,y1,x2,y2)), impl.crop((x1,y1,x2,y2))).save(output_dir/"crops"/f"{metrics['id']}_difference.png")
    geometry_matches = _match_geometry(ref, impl, max(8, int(cfg["min_region_area"])))
    ocr_report = _ocr_compare(ref, impl, cfg)
    def add_evidence_issue(bbox, categories, source, match=None):
        nonlocal issues
        if bbox is None: return
        x1,y1,x2,y2=bbox; x1=max(0,x1); y1=max(0,y1); x2=min(ref.width,x2); y2=min(ref.height,y2)
        if x2<=x1 or y2<=y1: return
        issue_id=f"D{len(issues)+1:03d}"; metric=_metrics(ref, impl, (x1,y1,x2,y2), color_mask, edge_mask, ref.width, ref.height)
        metric.update({"id":issue_id,"categories":categories,"severity":"MEDIUM","source":source})
        if match:
            metric["implementation_bbox"]=match.get("implementation_bbox"); metric["position_deviation"]={"dx":match.get("dx"),"dy":match.get("dy")}; metric["size_deviation"]={"dw":match.get("dw"),"dh":match.get("dh")}; metric["shape_iou"]=match.get("iou")
        issues.append(metric)
        ref.crop((x1,y1,x2,y2)).save(output_dir/"crops"/f"{issue_id}_reference.png")
        impl.crop((x1,y1,x2,y2)).save(output_dir/"crops"/f"{issue_id}_implementation.png")
        ImageChops.difference(ref.crop((x1,y1,x2,y2)), impl.crop((x1,y1,x2,y2))).save(output_dir/"crops"/f"{issue_id}_difference.png")
    for match in geometry_matches:
        if match["status"] == "MISSING": add_evidence_issue(match["reference_bbox"], ["MISSING"], "geometry", match)
        elif match["status"] == "EXTRA": add_evidence_issue(match["implementation_bbox"], ["EXTRA"], "geometry", match)
        elif abs(match["dx"]) > 1 or abs(match["dy"]) > 1 or abs(match["dw"]) > 1 or abs(match["dh"]) > 1:
            add_evidence_issue(match["reference_bbox"], ["POSITION" if abs(match["dx"]) > 1 or abs(match["dy"]) > 1 else "SIZE"], "geometry", match)
    for match in ocr_report.get("matches", []):
        if match["status"] in ("TEXT_MISMATCH", "TYPOGRAPHY", "MISSING", "EXTRA"):
            row=match.get("reference") or match.get("implementation"); add_evidence_issue(row["bbox"], ["TYPOGRAPHY" if match["status"] in ("TEXT_MISMATCH", "TYPOGRAPHY") else match["status"]], "ocr", match if match["status"] in ("TEXT_MISMATCH", "TYPOGRAPHY") else None)
    heat = ImageOps.colorize(ImageOps.autocontrast(ImageChops.difference(_gray(ref), _gray(impl))), "black", "red")
    heat.save(output_dir/"heatmap.png")
    color_mask.save(output_dir/"debug"/"color-difference.png"); edge_mask.save(output_dir/"debug"/"edge-difference.png"); fused.save(output_dir/"debug"/"fused-mask.png")
    overlay=Image.blend(ref, impl, 0.5); overlay.save(output_dir/"overlay.png")
    annotated=ref.copy(); draw=ImageDraw.Draw(annotated)
    for issue in issues:
        x1,y1,x2,y2=issue["reference_bbox"]; draw.rectangle((x1,y1,x2-1,y2-1), outline="red", width=max(2, min(ref.size)//400)); draw.text((x1+2,y1+2), issue["id"], fill="red")
    annotated.save(output_dir/"annotated.png")
    report={"schema_version":"1.2", "engine":{"opencv":_cv2 is not None,"numpy":_np is not None,"skimage":_structural_similarity is not None,"paddleocr":_PaddleOCR is not None,"rapidocr":_RapidOCR is not None},
            "passed": changed/total <= float(cfg["pass_changed_fraction"]) and len(issues) <= int(cfg["pass_issue_count"]),
            "reference": str(reference_path), "implementation": str(implementation_path), "width":ref.width, "height":ref.height,
            "summary":{"changed_pixels":changed,"changed_fraction":round(changed/total,6),"mean_delta":round(mean_delta,3),"max_delta":max_delta,"ssim":_ssim(ref, impl),"issue_count":len(issues)}, "issues":issues,"geometry_matches":geometry_matches,"ocr":ocr_report,"config":cfg}
    (output_dir/"report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    lines=["# Visual QA report", "", f"Result: **{'PASS' if report['passed'] else 'FAIL'}**", f"Changed pixels: {changed}/{total} ({changed/total:.4%})", ""]
    if not issues: lines.append("No regions exceed configured thresholds.")
    for issue in issues:
        b=issue["reference_bbox"] or issue["implementation_bbox"]; ib=issue["implementation_bbox"] or issue["reference_bbox"]
        lines += [f"## {issue['id']} — {', '.join(issue['categories'])}",
                  f"- Reference bbox: x={b[0]}, y={b[1]}, width={b[2]-b[0]}, height={b[3]-b[1]}",
                  f"- Implementation bbox: x={ib[0]}, y={ib[1]}, width={ib[2]-ib[0]}, height={ib[3]-ib[1]}",
                  f"- Geometry deviation: dx={issue['position_deviation']['dx']}, dy={issue['position_deviation']['dy']}, dw={issue['size_deviation']['dw']}, dh={issue['size_deviation']['dh']}",
                  f"- Mean Delta: {issue['mean_delta']}; max Delta: {issue['max_delta']}; Delta E mean/max: {issue['mean_delta_e']}/{issue['max_delta_e']}; SSIM: {issue['ssim']}; changed pixels: {issue['changed_pixels']}",
                  f"- Correction: inspect `crops/{issue['id']}_reference.png` and align implementation region to the reference measurements.", ""]
    (output_dir/"report.md").write_text("\n".join(lines), encoding="utf-8")
    return report


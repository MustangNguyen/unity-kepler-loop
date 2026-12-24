import argparse
import json
from pathlib import Path

from .engine import compare_images, DEFAULT_CONFIG, CONFIG_PROFILES


def main(argv=None):
    parser = argparse.ArgumentParser(prog="visual-qa", description="Compare a reference image with an implementation screenshot.")
    sub = parser.add_subparsers(dest="command", required=True)
    compare = sub.add_parser("compare", help="detect and report visual differences")
    compare.add_argument("--reference", required=True, type=Path)
    compare.add_argument("--implementation", required=True, type=Path)
    compare.add_argument("--output", required=True, type=Path)
    compare.add_argument("--config", type=Path, help="JSON threshold overrides")
    compare.add_argument("--profile", choices=sorted(CONFIG_PROFILES), default="ui")
    batch = sub.add_parser("batch", help="compare a JSON manifest of image pairs")
    batch.add_argument("--manifest", required=True, type=Path, help='JSON list: [{"reference":"...","implementation":"...","output":"..."}]')
    batch.add_argument("--profile", choices=sorted(CONFIG_PROFILES), default="ui")
    args = parser.parse_args(argv)
    config = dict(DEFAULT_CONFIG); config.update(CONFIG_PROFILES[args.profile])
    if args.command == "compare":
        if args.config: config.update(json.loads(args.config.read_text(encoding="utf-8")))
        report = compare_images(args.reference, args.implementation, args.output, config)
        print(json.dumps({"passed": report["passed"], "issues": len(report["issues"]), "output": str(args.output)}, ensure_ascii=False))
        raise SystemExit(0 if report["passed"] else 1)
    manifest = json.loads(args.manifest.read_text(encoding="utf-8")); results=[]
    for item in manifest:
        report = compare_images(Path(item["reference"]), Path(item["implementation"]), Path(item["output"]), config)
        results.append({"passed": report["passed"], "issues": len(report["issues"]), "output": item["output"]})
    print(json.dumps({"passed": all(item["passed"] for item in results), "results": results}, ensure_ascii=False))
    raise SystemExit(0 if all(item["passed"] for item in results) else 1)


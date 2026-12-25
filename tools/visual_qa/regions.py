"""Compare aligned pixels in approved screenshot regions."""

import json
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw


def compare_regions(reference, implementation, output, config):
    with Image.open(reference) as image:
        reference = image.convert("RGBA")
    with Image.open(implementation) as image:
        implementation = image.convert("RGBA")

    def compare(region):
        x, y, width, height = region["bbox"]
        box = (x, y, x + width, y + height)
        mask = Image.new("L", (width, height), 255)
        if region.get("masks"):
            draw = ImageDraw.Draw(mask)
            for mx, my, mw, mh in region["masks"]:
                draw.rectangle((mx - x, my - y, mx + mw - x - 1, my + mh - y - 1), fill=0)
        difference = ImageChops.difference(reference.crop(box), implementation.crop(box))
        channels = difference.split()
        changed = channels[0]
        for channel in channels[1:]:
            changed = ImageChops.lighter(changed, channel)
        changed = ImageChops.multiply(changed.point([0] + [255] * 255), mask)
        pixels = mask.histogram()[255]
        if not pixels:
            raise ValueError(f'{region["id"]}: region has no unmasked pixels')
        result = {"id": region["id"], "similarity": 1 - changed.histogram()[255] / pixels,
                  "effective_pixels": pixels}
        if region["save_diff"]:
            name = region["id"] + "-diff.png"
            changed.save(output / name)
            result["diff_image"] = name
        if region.get("masks"):
            name = region["id"] + "-mask.png"
            mask.save(output / name)
            result["mask_image"] = name
        return result

    return [compare(region) for region in config]


if __name__ == "__main__":
    reference, implementation, output, config = map(Path, sys.argv[1:])
    print(json.dumps(compare_regions(reference, implementation, output, json.loads(config.read_text()))))

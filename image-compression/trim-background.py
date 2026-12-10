"""Return a PNG and its crop rectangle only when removing transparent edges saves bytes."""

import io
import struct
import sys
import warnings

from PIL import Image

Image.MAX_IMAGE_PIXELS = 20_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)


def trim(content):
    """Crop alpha-zero borders while preserving the retained pixels and color profile."""
    with Image.open(io.BytesIO(content)) as image:
        if image.format != "PNG" or getattr(image, "n_frames", 1) != 1:
            return
        box = image.convert("RGBA").getchannel("A").getbbox()
        if not box or box == (0, 0, *image.size):
            return
        output = io.BytesIO()
        metadata = {key: image.info[key] for key in ("icc_profile", "transparency", "dpi") if key in image.info}
        image.crop(box).save(output, format="PNG", optimize=True, **metadata)
        candidate = output.getvalue()
        if len(candidate) < len(content):
            x, y, right, bottom = box
            sys.stdout.buffer.write(struct.pack(">IIII", x, y, right - x, bottom - y) + candidate)


if __name__ == "__main__":
    original = sys.stdin.buffer.read(30_000_001)
    if len(original) <= 30_000_000:
        trim(original)

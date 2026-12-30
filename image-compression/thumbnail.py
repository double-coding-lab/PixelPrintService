"""Create a bounded still WebP image over stdin/stdout; never modify the source."""

import io
import sys
import warnings

from PIL import Image, ImageOps

MAX_INPUT_BYTES = 30_000_000
MAX_OUTPUT_BYTES = 30_000_000
# Match the attachment pixel budget, while allowing very narrow, tall source images.
Image.MAX_IMAGE_PIXELS = 40_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)


def thumbnail(content, quality=None, png=False):
    """Keep first-frame dimensions and pixels, preserving transparency and display metadata."""
    with Image.open(io.BytesIO(content)) as source:
        if source.width * source.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError("IMAGE_PIXEL_LIMIT")
        if source.width > 16383 or source.height > 16383:
            raise ValueError("IMAGE_DIMENSION_LIMIT")
        # WebP stores eight-bit channels; higher bit depth must keep its original format.
        if source.mode in ("I", "I;16", "I;16B", "I;16L", "F") or (
            source.format == "PNG" and len(content) > 24 and content[24] == 16
        ):
            raise ValueError("IMAGE_BIT_DEPTH_UNSUPPORTED")
        source.seek(0)
        image = ImageOps.exif_transpose(source)
        transparent = image.mode in ("RGBA", "LA") or "transparency" in image.info
        image = image.convert("RGBA" if transparent else "RGB")
        output = io.BytesIO()
        metadata = {key: image.info[key] for key in ("icc_profile", "exif")
                    if isinstance(image.info.get(key), bytes)}
        encoding = {"quality": quality} if quality in (90, 95) else {"lossless": True}
        if png:
            image.save(output, format="PNG", **metadata)
        else:
            image.save(output, format="WEBP", exact=True, method=4, **encoding, **metadata)
        result = output.getvalue()
        if not result or len(result) > MAX_OUTPUT_BYTES:
            raise ValueError("THUMBNAIL_OUTPUT_LIMIT")
        return result


if __name__ == "__main__":
    content = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if not content or len(content) > MAX_INPUT_BYTES:
        sys.stderr.write("THUMBNAIL_INPUT_LIMIT")
        sys.exit(2)
    try:
        option = sys.argv[1] if len(sys.argv) > 1 else None
        result = thumbnail(content, int(option) if option and option != "png" else None,
                           png=option == "png")
    except (Image.DecompressionBombWarning, Image.DecompressionBombError):
        sys.stderr.write("IMAGE_PIXEL_LIMIT")
        sys.exit(2)
    except ValueError as error:
        reason = str(error)
        sys.stderr.write(reason if reason in ("IMAGE_PIXEL_LIMIT", "IMAGE_DIMENSION_LIMIT",
                                               "IMAGE_BIT_DEPTH_UNSUPPORTED", "THUMBNAIL_OUTPUT_LIMIT")
                         else "INVALID_IMAGE")
        sys.exit(2)
    except Exception:
        sys.stderr.write("INVALID_IMAGE")
        sys.exit(2)
    sys.stdout.buffer.write(result)

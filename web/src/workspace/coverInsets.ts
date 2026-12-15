/** 仅识别整段对称白边或透明边。预览图取顶部，原始设计稿保持不变。 */
export function coverInset(image: HTMLImageElement) {
  const canvas = document.createElement('canvas');
  const w = (canvas.width = 256);
  const h = (canvas.height = 192);
  const context = canvas.getContext('2d');
  if (!context) return 0;
  const sampleHeight = Math.min(image.naturalHeight, image.naturalWidth * 1.25);
  context.drawImage(image, 0, 0, image.naturalWidth, sampleHeight, 0, 0, w, h);
  const pixels = context.getImageData(0, 0, w, h).data;
  function edge(fromRight: boolean) {
    for (let i = 0; i < w / 4; i++) {
      const x = fromRight ? w - i - 1 : i;
      let filled = 0;
      for (let y = 0; y < h; y++) {
        const at = (y * w + x) * 4;
        if (pixels[at + 3] > 12 && Math.min(pixels[at], pixels[at + 1], pixels[at + 2]) < 246)
          filled++;
      }
      if (filled > 2) return filled > h * 0.55 ? i : 0;
    }
    return 0;
  }
  const left = edge(false),
    right = edge(true);
  return left >= 4 && right >= 4 && Math.abs(left - right) <= 3
    ? (Math.min(left, right) + 1) / w
    : 0;
}

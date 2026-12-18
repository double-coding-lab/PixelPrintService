/** Keep design bytes out of the generated page. Only this isolated blank tab decodes the pair. */
async function compose(browser, design, runtime, rect, width, height) {
  const tab = await browser.newPage();
  try {
    return await tab.evaluate(
      async ({ design, runtime, rect, width, height }) => {
        async function decode(data) {
          const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
          return createImageBitmap(new Blob([bytes]));
        }
        const original = await decode(design);
        const actual = await decode(runtime);
        if (
          actual.width !== width * 2 ||
          actual.height !== height * 2 ||
          Math.abs(original.height - original.width * rect.ratio) > 3
        )
          return null;
        const canvas = document.createElement('canvas');
        canvas.width = width * 4 + 4;
        canvas.height = height * 2;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingQuality = 'high';
        const ratio = original.width / 375;
        ctx.drawImage(
          original,
          rect.x * ratio,
          rect.y * ratio,
          width * ratio,
          height * ratio,
          0,
          0,
          width * 2,
          height * 2,
        );
        ctx.fillStyle = '#94a3b8';
        ctx.fillRect(width * 2, 0, 4, height * 2);
        ctx.drawImage(actual, width * 2 + 4, 0);
        return canvas.toDataURL('image/png').split(',')[1];
      },
      { design, runtime, rect, width, height },
    );
  } finally {
    await tab.close();
  }
}

/** Both panels share the 375 CSS pixel coordinate system. Do not stretch a mismatched component. */
export async function compareRegion(browser, frame, cdp, region, documentHeight) {
  const { nodeId, image, box, designWidth, designHeight } = region;
  if (
    typeof nodeId !== 'string' ||
    !/^[\w:;/-]{1,200}$/.test(nodeId) ||
    typeof image !== 'string' ||
    image.length > 14 * 1024 * 1024
  )
    return;
  const actual = await frame.evaluate((id) => {
    const nodes = document.querySelectorAll('[data-node-id="' + id + '"]');
    if (nodes.length !== 1) return;
    const el = nodes[0];
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.left < 0 || r.right > innerWidth + 0.5) return;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const b = p.getBoundingClientRect(),
        s = getComputedStyle(p);
      if (
        (s.overflowY !== 'visible' && (r.top < b.top - 1 || r.bottom > b.bottom + 1)) ||
        (s.overflowX !== 'visible' && (r.left < b.left - 1 || r.right > b.right + 1))
      )
        return;
    }
    const gaps = [];
    let previous;
    for (const child of Array.from(el.children).slice(0, 12)) {
      const b = child.getBoundingClientRect();
      if (
        !b.width ||
        !b.height ||
        !child.checkVisibility() ||
        /^(absolute|fixed)$/.test(getComputedStyle(child).position)
      )
        continue;
      if (previous) {
        if (b.left >= previous.right && b.top < previous.bottom && b.bottom > previous.top)
          gaps.push({ axis: 'x', px: b.left - previous.right });
        else if (b.top >= previous.bottom && b.left < previous.right && b.right > previous.left)
          gaps.push({ axis: 'y', px: b.top - previous.bottom });
      }
      previous = b;
    }
    return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height, gaps };
  }, nodeId);
  if (!actual) return;
  const scale = 375 / designWidth;
  const expected = {
    x: box.x * scale,
    y: box.y * scale,
    width: box.width * scale,
    height: box.height * scale,
  };
  const padding = 24;
  const x = Math.max(0, Math.floor(actual.x - padding));
  const y = Math.max(0, Math.floor(actual.y - padding));
  const width = Math.min(375 - x, Math.ceil(Math.max(actual.width, expected.width) + 2 * padding));
  const height = Math.min(
    Math.ceil(documentHeight) - y,
    Math.ceil(Math.max(actual.height, expected.height) + 2 * padding),
  );
  if (
    ![x, y, width, height, expected.x, expected.y].every(Number.isFinite) ||
    x < 0 ||
    width < 1 ||
    height < 1 ||
    height > 900 ||
    y + height > 12000 ||
    actual.y + actual.height > y + height + 0.5 ||
    expected.height > height ||
    expected.width > width
  )
    return;
  const rect = {
    x: Math.max(0, Math.min(375 - width, expected.x - (actual.x - x))),
    y: Math.max(0, expected.y - (actual.y - y)),
    ratio: designHeight / designWidth,
  };
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
    clip: { x, y, width, height, scale: 2 },
  });
  const pair = await compose(browser, image, data, rect, width, height);
  if (!pair || pair.length > 10 * 1024 * 1024) return;
  return {
    image: pair,
    width: width * 4 + 4,
    height: height * 2,
    coverage: {
      mode: 'focused',
      x,
      y,
      width,
      height,
      comparison: { nodeId, actual, expected, scale: 2 },
    },
  };
}

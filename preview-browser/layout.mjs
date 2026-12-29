/** Validate bounded declarative assertions using the capture protocol's CSS selector rules. */
export function validLayoutChecks(checks, css) {
  if (checks === undefined) return true;
  if (!Array.isArray(checks) || checks.length > 32) return false;
  const number = (value, limit) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= limit;
  return checks.every(
    (check) =>
      check &&
      typeof check === 'object' &&
      !Array.isArray(check) &&
      Object.keys(check).every((key) =>
        [
          'selector',
          'color',
          'width',
          'height',
          'container',
          'centerX',
          'centerY',
          'overflow',
          'tolerance',
        ].includes(key),
      ) &&
      css(check.selector) &&
      (check.color !== undefined ||
        check.width !== undefined ||
        check.height !== undefined ||
        check.centerX ||
        check.centerY ||
        check.overflow) &&
      (check.color === undefined ||
        (typeof check.color === 'string' &&
          check.color.length === 7 &&
          /^#[0-9a-fA-F]{6}$/.test(check.color))) &&
      (check.width === undefined || (number(check.width, 24000) && check.width > 0)) &&
      (check.height === undefined || (number(check.height, 24000) && check.height > 0)) &&
      (check.tolerance === undefined || number(check.tolerance, 20)) &&
      (check.centerX === undefined || typeof check.centerX === 'boolean') &&
      (check.centerY === undefined || typeof check.centerY === 'boolean') &&
      (check.overflow === undefined || typeof check.overflow === 'boolean') &&
      (check.container === undefined || css(check.container)) &&
      (!(check.centerX || check.centerY) || css(check.container)),
  );
}

/**
 * Runs in the existing opaque renderer immediately before raster capture. No DOM mutations,
 * scrolling, extra browsers or guessed CSS intentions: only explicit geometry and text-color assertions.
 */
function auditLayout(checks) {
  const start = performance.now();
  const issues = [];
  const colors = [];
  /** Canonicalize only fixed sRGB serializations; preserve alpha rather than discarding it. */
  const color = (value) => {
    const match = /^rgba?\((\d{1,3}), (\d{1,3}), (\d{1,3})(?:, (0(?:\.[0-9]{1,16})?|1))?\)$/.exec(
      value,
    );
    if (!match) return 'unsupported';
    const channels = match.slice(1, 4).map(Number);
    if (channels.some((value) => value > 255)) return 'unsupported';
    const alpha = Number(match[4] ?? 1);
    return alpha === 1
      ? `#${channels.map((value) => value.toString(16).padStart(2, '0')).join('')}`
      : `rgba(${channels.join(', ')}, ${alpha})`;
  };
  let truncated = false;
  const add = (code, selector, expected, actual) => {
    if (issues.length >= 40) {
      truncated = true;
      return;
    }
    issues.push({
      code,
      selector,
      ...(expected === undefined
        ? {}
        : {
            expected,
            actual: typeof actual === 'number' ? Math.round(actual * 100) / 100 : actual,
          }),
    });
  };
  let invalidInput = false;
  const resolve = (selector) => {
    try {
      const nodes = document.querySelectorAll(selector);
      const first = nodes[0];
      if (!first) {
        add('not_found', selector);
        return;
      }
      if (nodes.length > 1) {
        add('ambiguous_selector', selector);
        return;
      }
      const rect = first.getBoundingClientRect();
      if (
        !first.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
        rect.width <= 0 ||
        rect.height <= 0
      ) {
        add('not_visible', selector);
        return;
      }
      let { left, right, top, bottom } = rect;
      let parent = first.parentElement;
      for (let depth = 0; parent && depth < 128; depth++, parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        const bounds = parent.getBoundingClientRect();
        if (/^(hidden|clip|auto|scroll)$/.test(style.overflowX)) {
          left = Math.max(left, bounds.left);
          right = Math.min(right, bounds.right);
        }
        if (/^(hidden|clip|auto|scroll)$/.test(style.overflowY)) {
          top = Math.max(top, bounds.top);
          bottom = Math.min(bottom, bounds.bottom);
        }
      }
      if (parent || right <= left || bottom <= top) {
        add('not_visible', selector);
        return;
      }
      return { rect, element: first };
    } catch {
      invalidInput = true;
    }
  };
  for (const check of checks) {
    const target = resolve(check.selector);
    if (!target) continue;
    const { rect, element } = target;
    if (check.color !== undefined) {
      const expected = check.color.toLowerCase();
      const actual = color(getComputedStyle(element).color);
      const matched = expected === actual;
      colors.push({ selector: check.selector, expected, actual, matched });
      if (!matched) add('color_mismatch', check.selector, expected, actual);
    }
    const tolerance = check.tolerance ?? 3;
    const compare = (code, expected, actual) => {
      if (Math.abs(expected - actual) > tolerance) add(code, check.selector, expected, actual);
    };
    if (check.width !== undefined) compare('width_mismatch', check.width, rect.width);
    if (check.height !== undefined) compare('height_mismatch', check.height, rect.height);
    if (check.overflow) {
      if (element.clientWidth > 0 && element.scrollWidth > element.clientWidth + tolerance)
        add('overflow', check.selector, element.clientWidth, element.scrollWidth);
      if (element.clientHeight > 0 && element.scrollHeight > element.clientHeight + tolerance)
        add('overflow', check.selector, element.clientHeight, element.scrollHeight);
    }
    if (check.centerX || check.centerY) {
      const parent = resolve(check.container);
      if (!parent) continue;
      const container = parent.rect;
      if (check.centerX)
        compare(
          'center_x_mismatch',
          0,
          rect.x + rect.width / 2 - container.x - container.width / 2,
        );
      if (check.centerY)
        compare(
          'center_y_mismatch',
          0,
          rect.y + rect.height / 2 - container.y - container.height / 2,
        );
    }
  }
  return {
    invalidInput,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
    checked: checks.length,
    issues,
    ...(checks.some((check) => check.color !== undefined) ? { colors } : {}),
    truncated,
  };
}

/** Keep syntax errors inside the fixed invalid-input protocol rather than leaking page exceptions. */
export async function collectLayout(frame, checks) {
  const { invalidInput, ...layout } = await frame.evaluate(auditLayout, checks);
  if (invalidInput) throw new Error('PREVIEW_CAPTURE_INVALID_INPUT');
  return layout;
}

/** 在固定截图完成后测量唯一节点。仅返回样式枚举和数字，不采集页面文本、链接或 HTML。 */
export async function collectVisual(page, narrow, scope) {
  const start = performance.now();
  const result = await page.evaluate((scope) => {
    const elements = document.querySelectorAll('[data-node-id]');
    if (innerWidth !== 375 || elements.length > 5000) return;
    const unique = new Map();
    for (const el of elements) {
      const id = el.getAttribute('data-node-id');
      if (/^[\w:;./-]{1,80}$/.test(id)) unique.set(id, unique.has(id) ? null : el);
    }
    const target = scope ? unique.get(scope) : undefined;
    if (scope && !target) return;
    const nodes = [];
    const px = (v) => (v.endsWith('px') ? parseFloat(v) : undefined);
    for (const [id, el] of unique) {
      if (nodes.length >= 96) break;
      if (
        !el ||
        (target && !target.contains(el)) ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      )
        continue;
      const { x, y, width, height } = el.getBoundingClientRect();
      if (!width || !height || x + width <= 0 || x >= innerWidth || y + height <= 0) continue;
      const s = getComputedStyle(el);
      const img = el instanceof HTMLImageElement;
      // RN Web 的 Image 通常把缩放模式放在背景层，原图尺寸可从同一组件的 img 读取。
      const source = img ? el : el.querySelector(':scope > img');
      const background =
        source &&
        !img &&
        Array.from(el.children)
          .slice(0, 8)
          .map((child) => getComputedStyle(child))
          .find(
            (style) =>
              style.backgroundImage.startsWith('url(') &&
              style.backgroundImage.includes(source.currentSrc),
          );
      const fit = img ? s.objectFit : background?.backgroundSize;
      nodes.push({
        id,
        x: x + scrollX,
        y: y + scrollY,
        width,
        height,
        fontSize: px(s.fontSize),
        fontWeight: Number(s.fontWeight),
        lineHeight: px(s.lineHeight),
        letterSpacing: s.letterSpacing === 'normal' ? 0 : px(s.letterSpacing),
        text: el.childElementCount === 0 && !!el.textContent?.trim(),
        wrap: !['nowrap', 'pre'].includes(s.whiteSpace),
        clamp: parseInt(s.webkitLineClamp, 10) || 0,
        ellipsis: s.textOverflow === 'ellipsis',
        opacity: Number(s.opacity),
        blend: s.mixBlendMode,
        shadow:
          s.boxShadow !== 'none' || s.textShadow !== 'none' || s.filter.includes('drop-shadow('),
        blur: s.filter.includes('blur(') || s.backdropFilter?.includes('blur(') === true,
        border: px(s.borderWidth),
        stroke: s.borderStyle,
        image: img || !!background || s.backgroundImage.includes('url('),
        fit: ['cover', 'contain', 'fill', 'none', 'scale-down'].includes(fit) ? fit : undefined,
        naturalRatio: source?.naturalHeight
          ? source.naturalWidth / source.naturalHeight
          : undefined,
      });
    }
    return { nodes, wide: document.documentElement.scrollWidth };
  }, scope);
  if (result) result.probeMs = performance.now() - start;
  if (result && narrow && !scope) {
    const began = performance.now();
    // The original raster, layout assertions and diagnostics are already frozen.
    await page.setViewportSize({ width: 320, height: 900 });
    await page.waitForTimeout(60);
    result.narrow = await page.evaluate(() =>
      innerWidth === 320 ? document.documentElement.scrollWidth : undefined,
    );
    if (result.narrow !== undefined) result.narrowMs = performance.now() - began;
  }
  return result;
}

/** Only unique design IDs are inspected. Return bounded measurements, never page content. */
export async function collectSlices(frame, ids, assetIndex) {
  const rows = await frame.evaluate((ids) => {
    const nodes = document.querySelectorAll('[data-node-id]');
    if (nodes.length > 5000) return [];
    const targets = new Map(ids.map((id) => [id, undefined]));
    for (const el of nodes) {
      const id = el.getAttribute('data-node-id');
      if (targets.has(id)) targets.set(id, targets.get(id) === undefined ? el : null);
    }
    function shown(el) {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      );
    }
    function layer(el, r) {
      if (
        r.width < 3 ||
        r.height < 3 ||
        r.left < 0 ||
        r.top < 0 ||
        r.right > innerWidth + 0.5 ||
        r.bottom > innerHeight + 0.5 ||
        getComputedStyle(el).pointerEvents === 'none'
      )
        return {};
      // A hit-test alone cannot prove coverage. Reject transparent hit areas and
      // require the same independent painted layer across the entire grid.
      let blocker;
      for (const [a, b] of [
        [0.5, 0.5],
        [0.15, 0.15],
        [0.85, 0.15],
        [0.15, 0.85],
        [0.85, 0.85],
      ]) {
        const stack = document.elementsFromPoint(r.left + a * r.width, r.top + b * r.height);
        const stop = stack.indexOf(el);
        if (stop < 0) return {};
        if (!stop) return { sampled: true };
        const above = stack.slice(0, stop).find((e) => {
          if (e.contains(el) || el.contains(e) || !shown(e)) return false;
          const s = getComputedStyle(e);
          return (
            (e instanceof HTMLImageElement && e.naturalWidth) ||
            /^rgb\(/.test(s.backgroundColor) ||
            s.backgroundImage !== 'none'
          );
        });
        if (!above || (blocker && blocker !== above)) return { sampled: true };
        blocker = above;
      }
      const style = getComputedStyle(blocker);
      let opaque = true;
      for (let e = blocker; e && !e.contains(el); e = e.parentElement) {
        const s = getComputedStyle(e);
        if (
          Number(s.opacity) < 1 ||
          s.mixBlendMode !== 'normal' ||
          s.maskImage !== 'none' ||
          s.filter !== 'none' ||
          s.clipPath !== 'none'
        )
          opaque = false;
      }
      const rect = blocker.getBoundingClientRect();
      const full =
        rect.left <= r.left + 0.5 &&
        rect.top <= r.top + 0.5 &&
        rect.right >= r.right - 0.5 &&
        rect.bottom >= r.bottom - 0.5;
      const covered =
        opaque &&
        full &&
        /^rgb\(/.test(style.backgroundColor) &&
        style.borderRadius === '0px' &&
        style.backgroundClip === 'border-box'
          ? 'solid'
          : opaque && full && blocker instanceof HTMLImageElement
            ? 'image'
            : 'uncertain';
      const id = blocker.closest('[data-node-id]')?.getAttribute('data-node-id');
      return {
        sampled: true,
        covered,
        ...(id && /^[\w:;/-]{1,200}$/.test(id) ? { blocker: id } : {}),
      };
    }
    return Array.from(targets, ([id, el]) => {
      if (!el) return { id, state: el === null ? 'duplicate' : 'missing' };
      if (!shown(el)) return { id, state: 'hidden' };
      const s = getComputedStyle(el);
      const fallback =
        /gradient\(/.test(s.backgroundImage) ||
        ['Top', 'Bottom', 'Left', 'Right'].some((side) => {
          const key = 'border' + side;
          return (
            ['dashed', 'dotted'].includes(s[key + 'Style']) &&
            parseFloat(s[key + 'Width']) > 0 &&
            !/^rgba\(.*?, 0\)$/.test(s[key + 'Color'])
          );
        });
      const direct = el instanceof HTMLImageElement;
      const child = direct
        ? el
        : el.querySelector(':scope > img, :scope > picture > img, :scope > a > img');
      const img = child && shown(child) ? child : null;
      const background = s.backgroundImage.match(/url\("([^"]{1,2048})"\)/)?.[1];
      const rendered = img || el;
      const r = rendered.getBoundingClientRect();
      const box = [r.x + scrollX, r.y + scrollY, r.width, r.height].map(
        (n) => Math.round(n * 10) / 10,
      );
      const state = img
        ? !img.complete || !img.naturalWidth
          ? 'broken'
          : 'image'
        : background
          ? 'image'
          : fallback
            ? 'paint'
            : el.childElementCount === 0 && el.textContent.trim()
              ? 'text'
              : 'other';
      return {
        id,
        state,
        box,
        fallback,
        url: (img?.currentSrc || background || '').slice(0, 2048),
        ...(state === 'image' || state === 'paint' ? layer(rendered, r) : {}),
      };
    });
  }, ids);
  return rows.map(({ url, ...row }) => ({ ...row, ...(url ? { asset: assetIndex(url) } : {}) }));
}

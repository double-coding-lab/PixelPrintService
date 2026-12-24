import { createHash } from 'node:crypto';
import type { DesignPaintNode as Node } from './designPaint';
import { regularVector } from './vectorShape';

type Box = NonNullable<Node['absoluteBoundingBox']>;
const container = /^(GROUP|FRAME)$/;
const graphic = /^(VECTOR|BOOLEAN_OPERATION|STAR|POLYGON|REGULAR_POLYGON|LINE)$/;
const protectedName =
  /^(?:x|img|bg|btn|button|input|sub|block|list|fixed|scrollx|scrolly|end|link|tab|switch|video|anim|animation|dynamic|动效|动画)(?:-|$)/i;

/** A Figma parent export also includes visible layers the agent is told to ignore. */
function staticLayer(node: Node, decorative = false) {
  return (
    !!node.type &&
    (decorative ||
      container.test(node.type) ||
      graphic.test(node.type) ||
      /^(RECTANGLE|ELLIPSE)$/.test(node.type)) &&
    !protectedName.test(node.name) &&
    !node.exportSettings?.length &&
    !node.interactions?.length &&
    !node.reactions?.length &&
    !node.animations?.length &&
    !node.boundVariables?.visible &&
    !node.boundVariables?.characters &&
    !node.transitionNodeID &&
    !node.componentPropertyReferences &&
    (!node.layoutMode || node.layoutMode === 'NONE') &&
    (!node.blendMode || ['NORMAL', 'PASS_THROUGH'].includes(node.blendMode)) &&
    !node.effects?.some((e) => e.visible !== false && e.type === 'BACKGROUND_BLUR') &&
    !node.fills?.some((p) => p?.visible !== false && (p?.type === 'VIDEO' || !!p?.gifRef))
  );
}

/** Absolute-bound exports must not crop a shadow or an overflowing illustration. */
function fits(node: Node, box: Box) {
  const r = node.absoluteRenderBounds;
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.width <= 512 &&
    box.height <= 512 &&
    (!r ||
      (r.x >= box.x - 1 &&
        r.y >= box.y - 1 &&
        r.x + r.width <= box.x + box.width + 1 &&
        r.y + r.height <= box.y + box.height + 1))
  );
}

/** Require actual overlap even for small icons. Nearby controls can be just a pixel apart. */
function connected(children: Node[]) {
  const boxes = children.map((child) => child.absoluteBoundingBox);
  if (boxes.some((b) => !b || !(b.width > 0 && b.height > 0)) || boxes.length > 128) return false;
  const reached = new Set([0]);
  for (const i of reached) {
    const a = boxes[i]!;
    boxes.forEach((b, j) => {
      if (
        b &&
        a.x < b.x + b.width &&
        b.x < a.x + a.width &&
        a.y < b.y + b.height &&
        b.y < a.y + a.height
      )
        reached.add(j);
    });
  }
  return reached.size === boxes.length;
}

/** Require affirmative artwork evidence. A short or tiny business label alone is never enough. */
function decorativeLabel(node: Node) {
  if (typeof node.characters !== 'string') return false;
  const text = node.characters.trim();
  if (
    !text ||
    /[\r\n]/.test(node.characters) ||
    !/^[^\r\n\p{N}{}￥¥$%％@#]{1,16}$/u.test(text) ||
    node.style?.hyperlink ||
    Object.values(node.styleOverrideTable ?? {}).some((style) => style?.hyperlink) ||
    /标题|正文|文案|价格|金额|按钮|导航|输入|姓名|用户名|动态|业务|title|caption|label|button|price|amount|username|placeholder|input|link|action|count/i.test(
      node.name,
    ) ||
    /立即|点击|查看|购买|抢购|优惠|免费|领取|登录|详情|支付|提交|确认|取消|规则|出发|到达|申请|预订|搜索|下载|注册|咨询|更多|下一步|去看看|去问问|订单|buy|order|submit|sign in|login|click|more/i.test(
      text,
    )
  )
    return false;
  return (
    /^(?:[xX×某]{2,}(?:学校|大学|学院|公司|银行|市|路)|sample|demo|hi|hello|wow|yay|hey|样本|示例|嗨)[!！~～.。]*$/iu.test(
      text,
    ) ||
    /装饰字|装饰文字|示意字|插画文字|贴纸字|decorative[-_ ]?text|illustration[-_ ]?text/i.test(
      node.name,
    )
  );
}

/** The label must be a small detail inside the illustration, not a headline over a photo. */
function embeddedLabel(label: Node, box: Box) {
  const b = label.absoluteBoundingBox;
  return (
    !!b &&
    b.width > 0 &&
    b.height > 0 &&
    b.x >= box.x - 1 &&
    b.y >= box.y - 1 &&
    b.x + b.width <= box.x + box.width + 1 &&
    b.y + b.height <= box.y + box.height + 1 &&
    b.height <= box.height * 0.22 &&
    b.width <= box.width * 0.5 &&
    b.width * b.height <= box.width * box.height * 0.05 &&
    (label.style?.fontSize ?? b.height) <= 12
  );
}

/** Summarize once from the leaves. Unsafe ancestors never suppress eligible inner groups. */
export function analyzeArtwork(root: Node, supplemental?: { decorativeTextNodeId?: string }) {
  const groups = new Map<Node, 'icon' | 'art'>();
  const safe = new Set<Node>();
  function inspect(node: Node):
    | {
        parts: number;
        images: number;
        vectors: number;
        masks: number;
        regular: boolean;
        labels: Node[];
      }
    | undefined {
    const children = (node.children ?? []).filter((c) => c.visible !== false && c.opacity !== 0);
    const layers = children.map(inspect);
    const decorative = node.type === 'TEXT' && !children.length && decorativeLabel(node);
    if (!staticLayer(node, decorative)) return;

    const fills = (node.fills ?? []).filter((p) => p && p.visible !== false && p.opacity !== 0);
    const image = fills.some((p) => p?.type === 'IMAGE');
    const gradient = fills.some((p) => p?.type?.startsWith('GRADIENT_'));
    const vector = graphic.test(node.type!);
    const result = {
      parts: Number(!container.test(node.type!) || image || gradient),
      images: Number(image),
      vectors: Number(vector),
      masks: Number(!!node.isMask),
      labels: decorative ? [node] : [],
      regular: gradient && !node.isMask && (!vector || !!regularVector(node)),
    };
    for (const layer of layers) {
      if (!layer) return;
      result.parts += layer.parts;
      result.images += layer.images;
      result.vectors += layer.vectors;
      result.masks += layer.masks;
      result.regular ||= layer.regular;
      result.labels.push(...layer.labels);
      if (result.labels.length > 3) return;
    }
    // A rejected text-bearing group must not slip into gradient-only export via safe.
    if (!result.labels.length) safe.add(node);
    const box = node.absoluteBoundingBox;
    if (
      (node === root && !supplemental) ||
      !container.test(node.type!) ||
      node.isMask ||
      !box ||
      !fits(node, box) ||
      children.length < 2 ||
      result.parts < 2 ||
      result.images > 1 ||
      (!result.images && !result.masks && result.regular)
    )
      return result;
    const explicit = node === root && supplemental?.decorativeTextNodeId;
    if (explicit && (result.labels.length !== 1 || result.labels[0].id !== explicit)) return result;
    if (
      result.labels.length &&
      ((!result.images && result.vectors < 2) ||
        (!explicit && !result.labels.every((label) => embeddedLabel(label, box))))
    )
      return result;
    const small = Math.max(box.width, box.height) <= 64;
    const icon = small && result.vectors > 0 && !result.images;
    const sticker = node === root && !!supplemental && result.vectors >= 1 && !result.regular;
    if (
      (icon || result.images || result.masks || result.vectors >= 2 || sticker) &&
      connected(children)
    )
      groups.set(node, icon ? 'icon' : 'art');
    return result;
  }
  inspect(root);
  return { groups, safe };
}

/** Preserve instance-local IDs. Only share before export if the complete geometry agrees. */
export function artworkIdentity(root: Node) {
  const coveredNodeIds: string[] = [];
  const decorativeTextNodeIds: string[] = [];
  const origin = root.absoluteBoundingBox!;
  let complete = true;
  function relative(b: Node['absoluteBoundingBox']) {
    if (!b) return b;
    return { ...b, x: b.x - origin.x, y: b.y - origin.y };
  }
  function describe(node: Node): unknown {
    const {
      id,
      name,
      children,
      absoluteBoundingBox,
      absoluteRenderBounds,
      relativeTransform,
      ...paint
    } = node;
    if (node !== root) coveredNodeIds.push(id);
    if (node.type === 'TEXT') decorativeTextNodeIds.push(id);
    const paths = node.fillGeometry?.length ? node.fillGeometry : node.vectorPaths;
    if (
      !absoluteBoundingBox ||
      (node.type === 'VECTOR' && (!paths?.length || paths.some((p) => !p.path && !p.data))) ||
      node.fills?.some((p) => p?.type === 'IMAGE' && !p.imageRef)
    )
      complete = false;
    const transform =
      node === root ? relativeTransform?.map((row) => row.slice(0, 2)) : relativeTransform;
    return [
      paint,
      relative(absoluteBoundingBox),
      relative(absoluteRenderBounds),
      transform,
      children?.filter((c) => c.visible !== false && c.opacity !== 0).map(describe),
    ];
  }
  const geometry = describe(root);
  return {
    coveredNodeIds,
    ...(decorativeTextNodeIds.length ? { decorativeTextNodeIds } : {}),
    ...(complete
      ? { visualKey: createHash('sha256').update(JSON.stringify(geometry)).digest('hex') }
      : {}),
  };
}

/** Only a complete, validated design tree can promote a supplemental PNG to a merged asset. */
export function supplementalArtwork(root: Node, nodeId: string, decorativeTextNodeId?: string) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.visible === false || node.opacity === 0 || /^(?:x|img|bg)(?:-|$)/i.test(node.name))
      continue;
    if (node.id !== nodeId) {
      for (const child of node.children ?? []) pending.push(child);
      continue;
    }
    if (node === root || !container.test(node.type ?? '')) return;
    if (!analyzeArtwork(node, { decorativeTextNodeId }).groups.has(node)) return;
    const { coveredNodeIds, decorativeTextNodeIds } = artworkIdentity(node);
    return {
      coveredNodeIds,
      decorativeTextNodeIds,
      bboxWidth: node.absoluteBoundingBox!.width,
      bboxHeight: node.absoluteBoundingBox!.height,
      ...(decorativeTextNodeId ? { decorativeTextNodeId } : {}),
    };
  }
}

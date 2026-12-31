import type { PreviewInspectionOptions } from '../../preview/interaction';

type Action = NonNullable<PreviewInspectionOptions['actions']>[number];
type Expectation = Extract<Action, { type: 'expect' }>;

/** 只对明确要求两次点击往返的任务收紧验收，普通跨页签点击仍按原计划检查。 */
export function requiresClickReturn(text: string) {
  return (
    /(?:点击|点按|点).{0,12}(?:两|二|2)\s*(?:次|下)|(?:两|二|2)\s*次点击|(?:click|tap).{0,16}twice/iu.test(
      text,
    ) &&
    /(?:回到|回归|返回|恢复|回到原|还原|切回|回到最初|恢复到).{0,8}(?:初|原|开始)|往返|来回|(?:return|back|restore).{0,24}(?:initial|original|start)/iu.test(
      text,
    )
  );
}

/** 一次点击仅承认按钮本身或明确限定在该按钮内的稳定标记，拒绝其他元素和组合选择器。 */
function belongsToButton(selector: string, button: string) {
  if (selector === button) return true;
  if (!selector.startsWith(button) || /[,~+]/u.test(selector)) return false;
  return /^(?:\s+|>)/u.test(selector.slice(button.length));
}

/** 可比较的值必须与浏览器断言一致，显隐合并为同一个布尔状态。 */
function expectedState(action: Expectation) {
  switch (action.state) {
    case 'visible':
    case 'hidden':
      return action.state === 'visible';
    case 'text':
      return action.text;
    case 'checked':
    case 'attribute':
    case 'value':
      return action.value;
    default:
      return undefined;
  }
}

/** 计划和真实回执使用相同的三段边界。每个状态独立比较，不能跨属性或跨对象拼接。 */
export function clickReturnEvidence(actions: Action[], steps?: unknown[]) {
  const clicks = actions.filter((action) => action?.type === 'click');
  const button = clicks[0]?.selector;
  if (!button || clicks.length !== 2 || clicks[1].selector !== button) return false;
  const histories = new Map<string, (string | boolean)[]>();
  let phase = 0;
  for (const [index, action] of actions.entries()) {
    if (!action) return false;
    const step = steps?.[index] as
      | { type?: string; passed?: boolean; step?: number; observed?: unknown }
      | undefined;
    if (
      steps &&
      (step?.passed !== true ||
        step.type !== action.type ||
        (step.step !== undefined && step.step !== index + 1))
    )
      return false;
    if (action.type === 'click') {
      phase++;
      continue;
    }
    if (action.type !== 'expect') return false;
    const value = expectedState(action);
    if (value === undefined) continue;
    if (steps && step?.observed !== value) return false;
    if (!belongsToButton(action.selector, button)) continue;
    const key = JSON.stringify([
      action.selector,
      ['visible', 'hidden'].includes(action.state) ? 'visibility' : action.state,
      action.state === 'attribute' ? action.attribute : '',
    ]);
    const values = histories.get(key) ?? [];
    if (values[phase] !== undefined && values[phase] !== value) return false;
    values[phase] = value;
    histories.set(key, values);
  }
  return [...histories.values()].some(
    ([initial, middle, final]) =>
      initial !== undefined && middle !== undefined && initial !== middle && final === initial,
  );
}

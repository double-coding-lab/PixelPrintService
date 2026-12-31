/** 仅去除完整的保留约束分句；混合修改要求和未知表达仍参与范围判断。 */
export function followupScopeText(text: string) {
  return text
    .toLowerCase()
    .replace(/https?:\/\/[^\s，。；！？]+/gu, '')
    .split(/[，,。；;!！]|并且|同时|然后/gu)
    .filter(
      (part) =>
        !/^(?:请)?(?:不|不用|无需|不要|不需要)(?:接|接入|调用|对接)(?:真实|实际|线上|后端)?接口$/u.test(
          part.trim(),
        ) &&
        !/^(?:其余|其他)(?:布局|样式|功能|交互|素材|(?:原有)?[\p{L}\d]{0,12}状态)(?:[、与和及](?:其他|原有)?(?:布局|样式|功能|交互|素材|[\p{L}\d]{0,12}状态))*保持不变$/u.test(
          part.trim(),
        ) &&
        !/^(?:请)?(?:保持|保留|维持)(?:当前|现有|原有|原来的|其余|其他|原)?(?:布局|样式|素材|功能|文字|文案|交互)(?:[和、与及](?:布局|样式|素材|功能|文字|文案|交互))*(?:不变)?$/u.test(
          part.trim(),
        ) &&
        !/^(?:请)?(?:不要|无需|不用|不需要|不)(?:修改|改动|改变|调整|改|动)(?:当前|现有|原有|原来的|原)?(?:布局|样式|素材|功能)$/u.test(
          part.trim(),
        ) &&
        !/^(?:keep|preserve|maintain) (?:the )?(?:(?:existing|current|original) )?(?:layout|style|appearance)(?: unchanged)?$/iu.test(
          part.trim(),
        ),
    )
    .join(' ')
    .trim();
}

/** 已有区块的可变尺寸或多状态还原，可能需要对照多个节点判断视觉细节。 */
export function localDesignChange(scope: string) {
  return (
    scope.length <= 1200 &&
    /(?:区块|卡片|背景图|按钮|优惠券|组件|card|button|background)/iu.test(scope) &&
    /(?:九宫格|(?:背景|卡片|background|card).{0,36}(?:拉伸|stretch)|随.{0,12}(?:数量|内容|高度).{0,8}(?:变化|调整|撑开)|(?:[二两三四五六多2-9](?:种|个)?(?:按钮|显示|视觉)?(?:状态|态))|nine[- ]slice|multiple states)/iu.test(
      scope,
    ) &&
    /(?:补|改|加|调整|还原|参考|支持|实现|根据|需要|应该|修复|随|restore|adjust|fix|support|update)/iu.test(
      scope,
    ) &&
    !/(?:整页|全页|只(?:讨论|解释|分析)|不要(?:修改|执行)|整个页面|所有组件|全部组件|所有按钮|重新生成|重构|跨模块|接口|后端|数据库|登录|支付|权限|路由|whole page|backend|refactor)/iu.test(
      scope,
    )
  );
}

/** 解释、分析不触发交互补验或强制保存。 */
function consultation(scope: string) {
  return /^(?:请帮我|请|帮我)?(?:解释|说明|为什么|如何|怎么|告诉我|请问|介绍|分析)|只(?:讨论|分析|解释)|^(?:what|why|how|explain|describe)\b/iu.test(
    scope,
  );
}

/** 先区分纯核验、明确开发和仅描述操作的请求。修改后再验证仍然需要本轮写入。 */
export function interactionIntent(text: string) {
  const scope = followupScopeText(text);
  if (
    /(?:不要|无需|不用|先不)(?:再)?(?:修改|改动|改写|改)(?:代码|源码|文件)|^(?:请|帮我|请帮我)?(?:只|仅)(?:做|进行)?(?:验收|验证|检查|测试|复测|确认)|\b(?:verify|check|test) only\b/iu.test(
      scope,
    )
  )
    return 'verify';
  const edit =
    /实现|改|调整|修复|修好|新增|添加|增加|加上|补上|做到|做成|替换|换成|设置为|加粗|增大|减小|\b(?:implement|fix|change|add|update|enable|make|rename)\b/iu.test(
      scope,
    );
  if (
    !edit &&
    /^(?:请|帮我|请帮我)?(?:验收|验证|检查|测试|复测|确认)|^(?:verify|test|check)\b/iu.test(scope)
  )
    return 'verify';
  return edit ||
    /支持|需要|应该|无法|不能|没反应|不生效|不起作用|失效|不工作|(?:点击|轻触|按下|click|tap).{0,40}(?:打开|关闭|弹出|显示|隐藏|弹窗|对话框|面板|dialog|modal)/iu.test(
      scope,
    )
    ? 'change'
    : 'action';
}

/** 组件名和引号内的目标文案本身不构成操作要求。混合需求保留真实动作验收。 */
export function presentationOnly(text: string) {
  const scope = followupScopeText(text).replace(/「[^」]*」|“[^”]*”|"[^"]*"/gu, '');
  return (
    !consultation(scope) &&
    !/不要改|无需改|不用改|先不改|不要修改|无需修改|不用修改|先不修改|只读|只看|不执行/u.test(
      scope,
    ) &&
    /标题|文案|文字|名称|命名|样式|颜色|字号|字体|字色|间距|背景色|圆角|宽度|高度|title|label|font|color/iu.test(
      scope,
    ) &&
    /改|替换|换成|调整|设置|变成|增大|减小|加粗|修改|update|change|rename/iu.test(scope) &&
    !/点击|轻触|滑动|拖动|拖拽|滚动|勾选|切换|交互|展开|收起|打开|关闭|弹出|显隐|显示|隐藏|动画|动效|click|tap|toggle|open|close|swipe|scroll/iu.test(
      scope,
    )
  );
}

/** 局部循环只适用于既有页面；跨模块、后端和整页工作保持完整流程。 */
export function localInteractionChange(text: string, hasSourceFiles: boolean) {
  const scope = followupScopeText(text);
  return (
    hasSourceFiles &&
    scope.length > 0 &&
    scope.length <= 600 &&
    !presentationOnly(text) &&
    !consultation(scope) &&
    !/(?:整页|全页|全量|(?:整个|所有|全部)(?:的)?(?:页面|界面|模块|组件|项目|功能|交互|布局|设计稿)|重新生成|重做|重构|重建|响应式|适配|架构|状态管理|接口|后端|数据库|登录|支付|权限|路由|跨(?:文件|模块|组件)|多个(?:文件|模块|组件)|(?:新增|创建|生成|开发|搭建|实现).{0,12}(?:页面|网站)|\b(?:all|whole|entire)\s+(?:the\s+)?(?:pages?|modules?|components?|project|layout|interactions?)\b|布局|\b(?:layout|responsive|architecture|backend|database|auth|payment|routing|refactor)\b|cross[- ]|multi[- ])/iu.test(
      scope,
    ) &&
    (/点击|滑动|拖拽|拖动|滚动|轮播|交互|弹窗|复选|勾选|click|tap|swipe|drag|scroll|carousel|interaction|checkbox/iu.test(
      scope,
    ) ||
      /(?:展开|收起|切换|关闭|打开).{0,12}(?:菜单|面板|列表|页签|标签|选项|按钮|对话框|tab)|(?:菜单|面板|列表|页签|标签|选项|按钮|对话框|tab).{0,12}(?:展开|收起|切换|关闭|打开)/iu.test(
        scope,
      ))
  );
}

/** 用户明确要求保留外观时才强制建立改前基线；Agent仍可按需要主动截图。 */
export function needsFollowupVisualBaseline(text: string) {
  return /(?:保持|保留|维持|不要(?:修改|改变)|不改|不得改变).{0,20}(?:外观|视觉|样式|布局|间距|尺寸|颜色|设计)|(?:外观|视觉|样式|布局).{0,12}(?:不变|一致)|(?:keep|preserve|maintain).{0,32}(?:appearance|style|layout|visual)/iu.test(
    text,
  );
}

/** 默认主任务完成局部修改；依赖、失败或用户明确扩展范围时再增加工作。 */
export const followupExecutionPrompt =
  '增量修改执行约定：以本次用户要求为验收清单，主Agent先定位相关组件、状态和样式，合并独立读取，一批完成关联修改。沿用现有入口、素材和未涉及功能；已知文件及最新摘要直接复用。已有规则资料先用outline定位相关章节，缺少依赖或具体证据再补读，完整历史引用始终可回查。简单修改默认由主Agent执行，不为修改一个交互重新安排全稿扫描或区块实现；用户明确要求委派或确有跨模块依赖时可扩大。修改后验证当前修订及本次要求，必要检查继续执行；旧失败保持可见。通过后交付，只有新的具体缺陷或缺失依赖才继续扩展，不以固定模型次数截断。';

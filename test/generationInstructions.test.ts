import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createGenerationInstructions } from '../src/functions/d2c/run/instructions';

/** 验证可执行约束和能力边界，允许周围说明改写，不匹配整段或整句提示词。 */
function assertExecutionContract(prompt: string) {
  const rules: Array<[string, RegExp]> = [
    ['单条结果汇总', /每轮结束只给一条.*一至三句.*没有验证的效果不能宣称成功/],
    ['会话文件读取', /read_file\(resource=false\)[^\n]*pp-d2c\.config\.json/],
    ['固定资源读取', /read_file\(resource=true\)/],
    ['讨论与生成区分', /讨论[^\n]*不主动改文件/],
    ['首次生成前置工具', /verify-token[^\n]*cache-check[^\n]*fetch-node[^\n]*prepare_slices/],
    ['切图复用与当轮检查', /复用[^\n]*已有切图[^\n]*merge[^\n]*不以旧规则报告/],
    ['允许的额外导出', /export-image[^\n]*补切[^\n]*扫描范围外[^\n]*零星/],
    ['不伪造用户答复', /模型不得伪造用户答复/],
    ['对话确认策略', /slice\.confirmBeforeContinue=false[^\n]*不表示人类批准/],
    ['凭据保护', /Token[^\n]*不得索要、输出或写入产物/],
    ['整页验收范围', /首次生成、结构变化或整页验收[^\n]*check_rules\(mode=merge\)/],
    ['换肤轻量验收', /纯图片\/颜色换肤[^\n]*不默认重扫全页或重跑merge/],
    ['视觉能力缺口', /视觉验收能力[^\n]*报告阻塞/],
    ['受控执行限制', /不运行任意 shell[^\n]*不安装依赖[^\n]*不运行生成代码/],
    ['禁止伪造结果', /不得伪造[^\n]*工具结果/],
    ['对话确认无需审批', /用户回复“确认”[^\n]*不要求额外按钮/],
  ];
  for (const [name, pattern] of rules) assert.match(prompt, pattern, name);
}

for (const target of ['h5', 'rn'] as const) {
  test(`${target} 指令使用对应固定 Skill，配置统一读取会话副本并保留执行约束`, () => {
    const url = 'https://www.figma.com/design/example?node-id=1-2';
    const prompt = createGenerationInstructions(target, url);
    const skill = target === 'h5' ? 'pp-d2c' : 'pp-d2c-rn';
    assert.ok(prompt.includes(`templates/skills/${skill}/SKILL.md`));
    assert.ok(prompt.includes(`固定目标：${target}`));
    assert.ok(prompt.includes(url));
    assertExecutionContract(prompt);
  });
}

test('未绑定设计稿时说明唯一目标恢复与多稿显式选择，允许补参数继续', () => {
  const prompt = createGenerationInstructions('h5', null);
  assert.match(prompt, /会话设计稿：未设置/);
  assert.match(prompt, /首次明确的唯一有效设计链接恢复空会话绑定/);
  assert.match(prompt, /多稿或缺失[^\n]*补齐figmaUrl后继续/);
  assert.match(prompt, /不能用最近读取顺序切换主稿/);
});

for (const target of ['h5', 'rn'] as const) {
  test(`${target} 服务端提供默认路径参数，保持既有产物和硬规则边界`, () => {
    const prompt = createGenerationInstructions(target, null);
    assert.match(prompt, /优先沿用用户已明确指定的目录及当前会话已有产物目录/);
    assert.match(prompt, /默认slug使用page/);
    assert.match(prompt, /config\.output\.dir\/page\//);
    assert.match(prompt, /config\.images\.assetsDir\/theme-page\//);
    assert.match(prompt, /prepare_slices返回[^\n]*以返回清单和URL为准/);
    assert.match(prompt, /不再询问代码\/图片分别放哪里/);
    assert.match(prompt, /list_files[^\n]*实际文件/);
    assert.match(prompt, /已有产物[^\n]*沿用原路径[^\n]*不改名搬迁/);
    assert.match(prompt, /首次新建[^\n]*停止并询问冲突处理/);
    assert.match(prompt, /一个会话默认交付一个独立页面/);
    assert.match(prompt, /其他会话不属于本页面工程/);
    assert.match(prompt, /切图确认按平台对话策略处理[^\n]*其他硬规则保持原契约/);
    assertExecutionContract(prompt);
  });
}

for (const target of ['h5', 'rn'] as const) {
  test(`${target} 清单路径来自切图返回，缺文件先纠错而不伪造产物`, () => {
    const prompt = createGenerationInstructions(target, null);
    assert.match(prompt, /成功后[^\n]*manifest[^\n]*read_file\(resource=false\)/);
    assert.match(prompt, /\.d2c-cache\/<fileKey>\/slice-manifest-<slug>\.json/);
    assert.match(prompt, /切图失败不能假定清单已产生/);
    assert.match(prompt, /FILE_NOT_FOUND[^\n]*不是空文件或读取成功/);
    assert.match(prompt, /先 list_files[^\n]*不重复读取[^\n]*不创建占位清单/);
  });
}

for (const target of ['h5', 'rn'] as const) {
  test(`${target} 区分规则扫描和区块委派，图片使用完整地址`, () => {
    const prompt = createGenerationInstructions(target, null);
    assert.match(prompt, /delegate_agent\(role=rule_scan\)[^\n]*Rule-Scan/);
    assert.match(prompt, /delegate_agent\(role=ui\)[^\n]*区块生成/);
    assert.match(prompt, /writePaths[^\n]*精确相对文件路径/);
    assert.match(prompt, /主Agent维护清单[^\n]*check_rules\(mode=block\)/);
    assert.match(prompt, /回读[^\n]*rule-hits\.json[^\n]*assets\.txt[^\n]*merge/);
    assert.match(prompt, /无sub-[^\n]*Rule-Scan/);
    assert.match(prompt, /无sub-[^\n]*主Agent直接生成[^\n]*禁止[^\n]*UI子Agent/);
    assert.match(prompt, /虚拟block只用于扫描/);
    assert.match(prompt, /不得[^\n]*空 hits[^\n]*虚构两次扫描失败/);
    assert.match(prompt, /RN使用完整uri字面量/);
    assert.match(prompt, /不自行猜测前缀、文件名或上传目录/);
  });
}

test('H5/RN区块物理目录使用英文别名，节点映射与历史路径迁移分开处理', () => {
  for (const target of ['h5', 'rn'] as const) {
    const prompt = createGenerationInstructions(target, null);
    assert.match(prompt, /blocks\/\{sub\}\/[^\n]*英文物理目录别名/);
    assert.match(prompt, /派发 Rule-Scan\/UI 之前先确定目录/);
    assert.match(prompt, /记录 nodeId、原图层名和英文目录的映射/);
    assert.match(prompt, /\.d2c-cache\/block-paths\.json/);
    assert.match(prompt, /不重建旧中文目录/);
    assert.match(prompt, /物理目录不再添加 sub- 前缀/);
  }
});

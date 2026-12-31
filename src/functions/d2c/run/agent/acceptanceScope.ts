import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import path, { posix } from 'node:path';
import { parse } from 'postcss-scss';
import ts from 'typescript';
import { copyEditNodes } from '../ruleScan/copyEdit';
import { guardedMemberPositions } from './acceptanceStatic';

type File = { path: string; content?: string | null; sha256?: string; kind?: string };
export type AcceptanceScopeInput = {
  /** 完整当前清单，脚本、CSS 和 SCSS 需带正文。 */
  files: readonly File[];
  /** 完整保存前清单。仅有摘要时按文件比较，有旧正文时额外定位行和文案节点。 */
  baseline?: readonly File[];
  /** 无基线时由调用方提供本轮真实写入及删除路径。 */
  changed?: Iterable<string>;
  entries?: readonly string[];
};

type Change = {
  path: string;
  kind: 'added' | 'modified' | 'deleted' | 'written';
  category: 'copy' | 'script' | 'style' | 'data';
  lines?: { start: number; beforeEnd: number; afterEnd: number };
  nodeIds?: string[];
};

export type AcceptanceDiagnostic = {
  kind: 'syntax' | 'type' | 'dependency' | 'scope';
  code: string;
  path: string;
  line?: number;
  column?: number;
  message: string;
};

export type AcceptanceScope = {
  /** checked 仅说明本地静态检查完成，不能代替构建、外部包校验、规则或交互验收。 */
  status: 'checked' | 'failed' | 'incomplete' | 'unchanged';
  changes: Change[];
  changedFiles: string[];
  affectedFiles: string[];
  affectedEntries: string[];
  checkedFiles: string[];
  externalDependencies: string[];
  diagnostics: AcceptanceDiagnostic[];
  /** 已核对基线且不会阻断本轮的历史类型提示，单独限量，避免挤掉当前错误。 */
  historicalDiagnostics?: AcceptanceDiagnostic[];
};

const script = /\.[cm]?[jt]sx?$/i;
const style = /\.(?:s?css|sass|less)$/i;
const source = (name: string) => script.test(name) || style.test(name);
const relevant = (name: string) =>
  !name.startsWith('.') &&
  !/(^|\/)rule-hits\.json$/.test(name) &&
  (source(name) || /\.(?:json|png|jpe?g|svg|webp|gif|avif|woff2?|ttf|mp4)$/i.test(name));
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const root = '/workspace/';
const maxFiles = 256;
const maxBytes = 2 * 1024 * 1024;
const maxDiagnostics = 32;

/** 线性比较共同前后缀，返回覆盖全部差异的单个行区间，不分配逐行编辑矩阵。 */
function diffLines(before: string, after: string) {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0,
    i = a.length,
    j = b.length;
  while (start < i && start < j && a[start] === b[start]) start++;
  while (i > start && j > start && a[i - 1] === b[j - 1]) {
    i--;
    j--;
  }
  return { start: start + 1, beforeEnd: i, afterEnd: j };
}

/** 图中保留删除路径；反向找使用方，正向只补齐诊断依赖，不把兄弟页面一起传播。 */
function closure(seeds: Iterable<string>, graph: Map<string, Set<string>>) {
  const result = new Set(seeds);
  for (const name of result) for (const next of graph.get(name) ?? []) result.add(next);
  return result;
}

/** 解析字面量导入，动态路径不能作为已覆盖的依赖边。 */
function imports(tree: ts.SourceFile, add: (value: string | undefined, line: number) => void) {
  function visit(node: ts.Node) {
    let spec: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
    else if (ts.isExternalModuleReference(node)) spec = node.expression;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      spec = node.argument.literal;
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      spec = node.arguments[0] ?? node;
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isMetaProperty(node.expression.expression) &&
      node.expression.name.text.startsWith('glob')
    )
      spec = node;
    if (spec)
      add(
        ts.isStringLiteralLike(spec) ? spec.text : undefined,
        tree.getLineAndCharacterOfPosition(spec.getStart(tree)).line + 1,
      );
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

/** 与预览的目录入口、JS 到 TS 替代、web 入口及 Sass 局部文件约定对齐。 */
function candidates(base: string, fromStyle: boolean) {
  const extensions = fromStyle
    ? ['.scss', '.css', '.sass', '.less']
    : [
        '.web.tsx',
        '.web.ts',
        '.web.jsx',
        '.web.js',
        '.ts',
        '.tsx',
        '.js',
        '.jsx',
        '.mts',
        '.cts',
        '.mjs',
        '.cjs',
        '.json',
        '.d.ts',
      ];
  const names = [base];
  if (fromStyle) names.push(posix.join(posix.dirname(base), '_' + posix.basename(base)));
  const stem = base.replace(/\.[cm]?jsx?$/i, '');
  for (const ext of extensions) {
    names.push(stem + ext, base + '/index' + ext);
    if (fromStyle) names.push(names[1] + ext, base + '/_index' + ext);
  }
  return new Set(names);
}

/** 两份快照分别按各自目录结构解析相同的导入语法。 */
function localCandidates(name: string, spec: string, alias: string) {
  const base = spec.startsWith('@/')
    ? posix.normalize(alias + spec.slice(2))
    : posix.join(posix.dirname(name), spec);
  return candidates(base, style.test(name));
}

/** 以当前检查范围内的既有脚本为根，补齐旧的传递依赖。只有摘要一致才可借用当前正文。 */
function baselineScripts(
  trees: Map<string, ts.SourceFile>,
  previous: Map<string, File>,
  current: Map<string, File>,
) {
  const names = new Set(
    [...trees.keys()].map((key) => key.slice(root.length)).filter((name) => previous.has(name)),
  );
  const oldTrees = new Map<string, ts.SourceFile>();
  const links = new Map<string, Map<string, string>>();
  const alias = [...previous.keys()].some((name) => name.startsWith('src/')) ? 'src/' : '';
  let edges = 0;
  for (const name of names) {
    if (names.size > 96) return;
    const old = previous.get(name)!;
    const file = current.get(name);
    const content =
      old.content ?? (old.sha256 && old.sha256 === file?.sha256 ? file?.content : undefined);
    if (typeof content !== 'string') return;
    const tree = ts.createSourceFile(root + name, content, ts.ScriptTarget.ES2022, true);
    oldTrees.set(root + name, tree);
    const resolved = new Map<string, string>();
    links.set(name, resolved);
    let ambiguous = false;
    imports(tree, (value) => {
      if (++edges > 4096 || !value) return;
      const spec = value.split(/[?#]/)[0];
      if (!spec.startsWith('@/') && !/^\.{1,2}(?:\/|$)/.test(spec)) return;
      const matches = [...localCandidates(name, spec, alias)].filter((p) => previous.has(p));
      if (matches.length > 1) ambiguous = true;
      if (matches.length === 1 && script.test(matches[0])) {
        names.add(matches[0]);
        resolved.set(value, matches[0]);
      }
    });
    if (ambiguous || edges > 4096) return;
  }
  return { trees: oldTrees, links };
}

type TypeIssue = { key: string; diagnostic: AcceptanceDiagnostic };

/** 仅把内存中的项目文件及 TypeScript 自带标准库交给编译器，不读取宿主项目或加载第三方代码。 */
function checkTypes(
  trees: Map<string, ts.SourceFile>,
  links: Map<string, Map<string, string>>,
  external: Set<string>,
  report: (diagnostic: AcceptanceDiagnostic, start?: number, key?: string) => void,
) {
  if (!trees.size) return;
  const options: ts.CompilerOptions = {
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    allowJs: true,
    checkJs: true,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    types: [],
    moduleDetection: ts.ModuleDetectionKind.Force,
  };
  const lib = ts.getDefaultLibFilePath(options);
  const isLib = (file: string) =>
    path.dirname(file) === path.dirname(lib) && /^lib[.\w-]*\.d\.ts$/.test(path.basename(file));
  const standard = ts.createCompilerHost(options);
  const globals = '/ambient.d.ts';
  const ambient = ts.createSourceFile(
    globals,
    'declare function require(id: string): any;',
    options.target!,
  );
  const host: ts.CompilerHost = {
    getCurrentDirectory: () => root,
    getDefaultLibFileName: () => lib,
    getCanonicalFileName: (name) => name,
    getNewLine: () => '\n',
    useCaseSensitiveFileNames: () => true,
    writeFile: () => {},
    fileExists: (name) =>
      trees.has(name) || name === globals || (isLib(name) && standard.fileExists(name)),
    readFile: (name) => (isLib(name) ? standard.readFile(name) : trees.get(name)?.text),
    getSourceFile: (name, version) =>
      name === globals
        ? ambient
        : isLib(name)
          ? standard.getSourceFile(name, version)
          : trees.get(name),
    resolveModuleNames: (names, from) =>
      names.map((name) => {
        const resolved = links.get(from.slice(root.length))?.get(name);
        return resolved && trees.has(root + resolved)
          ? { resolvedFileName: root + resolved }
          : undefined;
      }),
  };
  const program = ts.createProgram([...trees.keys(), globals], options, host);
  if (program.getGlobalDiagnostics().some((d) => d.category === ts.DiagnosticCategory.Error))
    report({
      kind: 'scope',
      code: 'TYPE_ENVIRONMENT',
      path: '',
      message: '标准库不完整，无法完成类型检查。',
    });
  for (const [name, tree] of trees) {
    const syntax = program.getSyntacticDiagnostics(tree);
    for (const d of syntax.length ? syntax : program.getSemanticDiagnostics(tree)) {
      // 本地缺失由依赖图单独报告。外部包、样式、资源的类型声明不在工作区快照内。
      if (d.category !== ts.DiagnosticCategory.Error || [2307, 2882].includes(d.code)) continue;
      // React 自动 JSX 运行时允许不导入 React 的值，命名空间由预览模板的类型包提供。
      if (
        d.code === 2503 &&
        d.start !== undefined &&
        /^(React|JSX)$/.test(tree.text.slice(d.start, d.start + (d.length ?? 0)))
      ) {
        external.add('@types/react');
        continue;
      }
      const pos = tree.getLineAndCharacterOfPosition(d.start ?? 0);
      const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      // 用完整消息和精确跨度区分同码错误，展示用的截断文本不能用于基线匹配。
      const key =
        syntax.length || d.start === undefined
          ? undefined
          : hash(JSON.stringify([name, d.code, d.start, d.length, message]));
      report(
        {
          kind: syntax.length ? 'syntax' : 'type',
          code: 'TS' + d.code,
          path: name.slice(root.length),
          line: pos.line + 1,
          column: pos.character + 1,
          message: message.slice(0, 300),
        },
        d.start,
        key,
      );
    }
  }
}

/** 默认无有效检查证据，只有完成分析后才更新状态。 */
function emptyScope(): AcceptanceScope {
  return {
    status: 'incomplete',
    changes: [],
    changedFiles: [],
    affectedFiles: [],
    affectedEntries: [],
    checkedFiles: [],
    externalDependencies: [],
    diagnostics: [],
  };
}

/** 自身不访问工作区。主线程应使用异步入口，避免解析和类型检查阻塞事件循环。 */
export function analyzeAcceptanceScope(input: AcceptanceScopeInput): AcceptanceScope {
  const result = emptyScope();
  let incomplete = false;
  function report(d: AcceptanceDiagnostic) {
    if (d.kind === 'scope') incomplete = true;
    if (result.diagnostics.length < maxDiagnostics) result.diagnostics.push(d);
  }
  function gap(code: string, message: string, file = '') {
    report({ kind: 'scope', code, message, path: file });
    return result;
  }
  try {
    if (input.files.length > 4096 || (input.baseline?.length ?? 0) > 4096)
      return gap('LIMIT', '文件清单超出增量分析预算。');
    const current = new Map<string, File>(),
      previous = new Map<string, File>();
    let bytes = 0;
    for (const [files, index] of [
      [input.files, current],
      [input.baseline ?? [], previous],
    ] as const) {
      let count = 0;
      for (const file of files) {
        const name = file.path;
        if (file.kind === 'internal' || !relevant(name)) continue;
        if (
          index.has(name) ||
          name.startsWith('../') ||
          name.length > 1024 ||
          name.includes('\\') ||
          posix.isAbsolute(name) ||
          posix.normalize(name) !== name
        )
          return gap('INVALID_PATH', '快照文件路径重复或无效。', name);
        if (source(name) && ++count > maxFiles) return gap('LIMIT', '源码数量超出增量分析预算。');
        let digest = file.sha256;
        if (typeof file.content === 'string') {
          bytes += Buffer.byteLength(file.content);
          if (file.content.length > 512000 || bytes > maxBytes)
            return gap('LIMIT', '正文超出增量分析预算。', name);
          const actual = hash(file.content);
          if (digest !== undefined && digest !== actual)
            return gap('STALE', '文件摘要与正文不一致。', name);
          digest = actual;
        }
        index.set(name, { ...file, sha256: digest });
      }
    }
    if (!input.baseline && !input.changed)
      return gap('NO_BASELINE', '缺少保存前清单或本轮写入路径。');
    const paths = input.baseline
      ? new Set([...current.keys(), ...previous.keys()])
      : new Set(input.changed);
    for (const name of [...paths].sort()) {
      if (!relevant(name)) continue;
      const old = previous.get(name),
        file = current.get(name);
      if (old && file) {
        if (!old.sha256 || !file.sha256) return gap('NO_DIGEST', '无法比较文件版本。', name);
        if (old.sha256 === file.sha256) continue;
      }
      const change: Change = {
        path: name,
        kind: !file ? 'deleted' : !input.baseline ? 'written' : !old ? 'added' : 'modified',
        category: style.test(name) ? 'style' : script.test(name) ? 'script' : 'data',
      };
      if (typeof old?.content === 'string' && typeof file?.content === 'string') {
        change.lines = diffLines(old.content, file.content);
        const nodes = copyEditNodes(name, old.content, file.content);
        if (nodes) {
          change.category = 'copy';
          change.nodeIds = nodes;
        }
      }
      result.changes.push(change);
      result.changedFiles.push(name);
    }
    if (!result.changes.length) return { ...result, status: 'unchanged' };
    const forward = new Map<string, Set<string>>(),
      reverse = new Map<string, Set<string>>();
    const links = new Map<string, Map<string, string>>();
    const trees = new Map<string, ts.SourceFile>();
    const issues: AcceptanceDiagnostic[] = [];
    const external = new Map<string, Set<string>>();
    const alias = [...current.keys()].some((name) => name.startsWith('src/')) ? 'src/' : '';
    const deleted = new Set(result.changedFiles.filter((name) => !current.has(name)));
    let edges = 0;
    for (const [name, file] of current) {
      if (!source(name)) continue;
      if (typeof file.content !== 'string')
        return gap('MISSING_CONTENT', '缺少依赖分析所需的文件正文。', name);
      const deps = new Set<string>(),
        packages = new Set<string>();
      const resolved = new Map<string, string>();
      forward.set(name, deps);
      links.set(name, resolved);
      external.set(name, packages);
      function add(value: string | undefined, line: number) {
        if (++edges > 4096) return;
        if (!value || value.includes('#{')) {
          gap('DYNAMIC_IMPORT', '依赖路径需在实际构建中确认。', name);
          return;
        }
        const spec = value.split(/[?#]/)[0];
        const local = spec.startsWith('@/') || /^\.{1,2}(?:\/|$)/.test(spec);
        if (!local && (!style.test(name) || /^(?:[\w-]+:|[~/@])/.test(spec))) {
          packages.add(value);
          return;
        }
        const choices = localCandidates(name, spec, alias);
        const matches = [...choices].filter((p) => current.has(p));
        for (const dep of choices) {
          if (!current.has(dep) && !deleted.has(dep)) continue;
          deps.add(dep);
          if (!reverse.has(dep)) reverse.set(dep, new Set());
          reverse.get(dep)!.add(name);
        }
        if (matches.length > 1) gap('AMBIGUOUS_IMPORT', '存在多个本地依赖候选。', name);
        else if (matches.length === 1) resolved.set(value, matches[0]);
        else if (local || [...choices].some((p) => deleted.has(p)))
          issues.push({
            kind: 'dependency',
            code: 'MODULE_NOT_FOUND',
            path: name,
            line,
            message: '缺少本地依赖 ' + value.slice(0, 200),
          });
        else packages.add(value);
      }
      if (script.test(name)) {
        const tree = ts.createSourceFile(root + name, file.content, ts.ScriptTarget.ES2022, true);
        trees.set(root + name, tree);
        imports(tree, add);
        if (/^\s*\/\/\s*@ts-nocheck\b/m.test(file.content))
          gap('TYPE_CHECK_DISABLED', '源码关闭了类型检查。', name);
        if (!file.content.trim())
          issues.push({ kind: 'syntax', code: 'EMPTY_SOURCE', path: name, message: '源码为空。' });
      } else if (/\.(?:sass|less)$/i.test(name))
        gap('UNSUPPORTED_STYLE', '该样式语法需由实际构建检查。', name);
      else {
        try {
          const sheet = parse(file.content);
          sheet.walkAtRules(/^(import|use|forward)$/i, (rule) => {
            const refs = rule.params.matchAll(/(?:^|,\s*)(?:url\(\s*)?['"]([^'"]+)['"]/g);
            const line = rule.source?.start?.line ?? 1;
            let found = false;
            for (const ref of refs) {
              found = true;
              add(ref[1], line);
            }
            if (!found) add(undefined, line);
          });
          sheet.walkDecls((decl) => {
            for (const url of decl.value.matchAll(/url\(\s*['"]?((?:\.\.?\/|@\/)[^'")\s]+)/gi))
              add(url[1], decl.source?.start?.line ?? 1);
          });
        } catch (error) {
          const e = error as { line?: number; column?: number };
          issues.push({
            kind: 'syntax',
            code: 'STYLE_SYNTAX',
            path: name,
            line: e.line,
            column: e.column,
            message: '样式无法解析。',
          });
        }
      }
      if (edges > 4096) return gap('LIMIT', '依赖数超出增量分析预算。');
    }
    const affected = closure(result.changedFiles, reverse);
    result.affectedFiles = [...affected].sort();
    const entries =
      input.entries ??
      [...current.keys()].filter((name) =>
        /^(?:(?:src\/)?pages\/[^/]+\/(?:index|App|Page)|(?:src\/)?(?:App|index|Page))\.[jt]sx$/i.test(
          name,
        ),
      );
    result.affectedEntries = entries.filter((name) => affected.has(name)).sort();
    const check = closure(affected, forward);
    const selected = [...check].filter((name) => current.has(name) && source(name)).sort();
    if (selected.length > 96) return gap('LIMIT', '受影响文件及其依赖超出类型检查预算。');
    if (!selected.length) return gap('NO_SOURCE', '没有可验证的当前源码。');
    const packages = new Set(selected.flatMap((name) => [...(external.get(name) ?? [])]));
    for (const issue of issues) if (check.has(issue.path)) report(issue);
    for (const name of trees.keys()) if (!check.has(name.slice(root.length))) trees.delete(name);
    // 改过的文件、其反向使用方以及所有语法和依赖错误仍阻断验收。只有纯文案
    // 变更可沿用未受影响依赖的旧类型诊断。执行路径可能变化时逐处证明 JS 访问受保护。
    const copyOnly = result.changes.every((change) => change.category === 'copy');
    const pending: TypeIssue[] = [];
    const guards = new Map<string, Set<number>>();
    checkTypes(trees, links, packages, (diagnostic, start, key) => {
      const name = diagnostic.path;
      if (!key || start === undefined || affected.has(name) || !previous.has(name))
        return report(diagnostic);
      if (!copyOnly) {
        if (diagnostic.code !== 'TS2339' || !/\.[cm]?jsx?$/i.test(name)) return report(diagnostic);
        if (!guards.has(name)) guards.set(name, guardedMemberPositions(trees.get(root + name)!));
        if (!guards.get(name)!.has(start)) return report(diagnostic);
      }
      pending.push({ key, diagnostic });
    });
    if (pending.length) {
      const baseline = baselineScripts(trees, previous, current);
      const counts = new Map<string, number>();
      let valid = !!baseline;
      if (baseline)
        checkTypes(baseline.trees, baseline.links, new Set(), (diagnostic, _, key) => {
          if (diagnostic.kind === 'scope') valid = false;
          if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
        });
      for (const { key, diagnostic } of pending) {
        const remaining = counts.get(key) ?? 0;
        if (!valid || remaining === 0) {
          report(diagnostic);
          continue;
        }
        counts.set(key, remaining - 1);
        const history = (result.historicalDiagnostics ??= []);
        if (history.length < maxDiagnostics) history.push(diagnostic);
      }
    }
    result.externalDependencies = [...packages].sort();
    result.checkedFiles = selected.filter((name) => !/\.(?:sass|less)$/i.test(name));
    result.status = incomplete ? 'incomplete' : result.diagnostics.length ? 'failed' : 'checked';
    return result;
  } catch {
    return gap('ANALYSIS_ERROR', '静态分析未完成，请执行完整检查。');
  }
}

const workerName = 'd2c-acceptance-scope';
let activeWorkers = 0;

if (!isMainThread && workerData?.job === workerName) {
  parentPort!.postMessage(analyzeAcceptanceScope(workerData.input));
}

/** 不向上游泄漏线程异常、源码或运行环境。 */
function unavailable(code: string, message: string): AcceptanceScope {
  const result = emptyScope();
  result.diagnostics.push({ kind: 'scope', path: '', code, message });
  return result;
}

/** 在结构化克隆之前限制请求大小，只复制快照所需字段，避免把工作区对象带入线程。 */
function workerInput(input: AcceptanceScopeInput): AcceptanceScopeInput | undefined {
  if (
    input.files.length > 4096 ||
    (input.baseline?.length ?? 0) > 4096 ||
    (input.entries?.length ?? 0) > 4096
  )
    return;
  const changed: string[] = [];
  if (!input.baseline && input.changed) {
    for (const name of input.changed) {
      if (changed.length >= 4096 || name.length > 1024) return;
      changed.push(name);
    }
  }
  if (input.entries?.some((name) => name.length > 1024)) return;
  let chars = 0;
  for (const files of [input.files, input.baseline ?? []]) {
    let count = 0;
    for (const file of files) {
      if (
        file.path.length > 1024 ||
        (file.sha256?.length ?? 0) > 64 ||
        (file.kind?.length ?? 0) > 64
      )
        return;
      if (source(file.path) && ++count > maxFiles) return;
      chars += file.content?.length ?? 0;
      if (chars > maxBytes) return;
    }
  }
  const pick = ({ path, content, sha256, kind }: File) => ({ path, content, sha256, kind });
  return {
    files: input.files.map(pick),
    baseline: input.baseline?.map(pick),
    entries: input.entries,
    changed: input.changed ? changed : undefined,
  };
}

/** 线程一次一用。按进程限制并发，满载时交回完整检查，不在主线程降级执行。取消按调用方信号拒绝。 */
export async function analyzeAcceptanceScopeAsync(
  input: AcceptanceScopeInput,
  signal?: AbortSignal,
): Promise<AcceptanceScope> {
  signal?.throwIfAborted();
  if (activeWorkers >= 2) return unavailable('WORKER_BUSY', '分析线程繁忙。');
  const snapshot = workerInput(input);
  if (!snapshot) return unavailable('LIMIT', '快照超出线程输入预算。');
  signal?.throwIfAborted();
  const dev = import.meta.url.endsWith('.ts');
  let worker: Worker;
  try {
    worker = new Worker(
      new URL(dev ? './acceptanceScope.ts' : './acceptanceScope.js', import.meta.url),
      {
        name: workerName,
        execArgv: dev ? ['--import', 'tsx'] : [],
        workerData: { job: workerName, input: snapshot },
        resourceLimits: {
          maxOldGenerationSizeMb: 192,
          maxYoungGenerationSizeMb: 16,
          stackSizeMb: 4,
        },
      },
    );
  } catch {
    return unavailable('WORKER_START', '分析线程未能启动。');
  }
  activeWorkers++;
  return new Promise<AcceptanceScope>((resolve, reject) => {
    let result: AcceptanceScope | undefined;
    const stop = () => {
      void worker.terminate();
    };
    const timer = setTimeout(() => {
      result = unavailable('WORKER_TIMEOUT', '静态分析超时。');
      stop();
    }, 5000);
    signal?.addEventListener('abort', stop, { once: true });
    worker.once('message', (value: AcceptanceScope) => {
      result ??= value;
    });
    worker.once('error', () => {
      result ??= unavailable('WORKER_ERROR', '分析线程运行失败。');
    });
    worker.once('exit', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      activeWorkers--;
      if (signal?.aborted) reject(signal.reason);
      else if (result && (code === 0 || result.status === 'incomplete')) resolve(result);
      else resolve(unavailable('WORKER_EXIT', '分析线程异常退出。'));
    });
  });
}

// 计算器插件
// 演示如何安全地执行数学表达式
//
// v1.1.0 新增：
//   - 幂运算：x ^ y（在 calculate 的 expression 里用 ^，内部转成 **）
//   - 平方根：sqrt(x)（在 calculate 的 expression 里直接用）
//   - 进制转换：新增 base_convert 工具（十进制与二/八/十六进制互转）
// 原有 calculate 工具的 id 与参数结构（expression）保持不变，四则运算行为不变。

const MAX_EXPR_CHARS = 500;
const MAX_VALUE_CHARS = 1000;

/** 从 start 处的 '(' 找到配对的 ')'，返回下标；找不到返回 -1。 */
function matchParen(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 把"一元负号 + 底数 + ^"改写成可被 JS 解析的等价形式。
 * 2026-12-13（K2）：正则无法处理任意层嵌套括号；这里用括号配对扫描。
 * - `-2^2` / `-sqrt(((16)))^2` → `(-1)*(底数)^...`
 * - `4/-2^2` → `4/(-1)/(底数)^...`
 * - `4%-2^2` → `4%(底数)^...`（JS 余数符号跟被除数）
 * - `(-2)^2` 的负号紧跟在 '(' 后，属于负底数，不改写。
 */
function rewriteUnaryPower(expr) {
  let out = '';
  let i = 0;
  while (i < expr.length) {
    if (expr[i] === '-') {
      let p = i - 1;
      while (p >= 0 && /\s/.test(expr[p])) p -= 1;
      const prev = p >= 0 ? expr[p] : '';
      const unary = prev === '' || '+*/%,-'.includes(prev);
      if (unary) {
        let j = i + 1;
        while (j < expr.length && /\s/.test(expr[j])) j += 1;
        let baseStart = j;
        let baseEnd = -1;
        if (expr.startsWith('sqrt', j)) {
          let k = j + 4;
          while (k < expr.length && /\s/.test(expr[k])) k += 1;
          if (expr[k] === '(') {
            const end = matchParen(expr, k);
            if (end >= 0) baseEnd = end + 1;
          }
        } else if (expr[j] === '(') {
          const end = matchParen(expr, j);
          if (end >= 0) baseEnd = end + 1;
        } else {
          let k = j;
          while (k < expr.length && /[0-9.]/.test(expr[k])) k += 1;
          if (k > j) baseEnd = k;
        }
        if (baseEnd > baseStart) {
          let k = baseEnd;
          while (k < expr.length && /\s/.test(expr[k])) k += 1;
          if (expr[k] === '^') {
            const base = expr.slice(baseStart, baseEnd);
            if (prev === '/') out += `(-1)/(${base})`;
            else if (prev === '%') out += `(${base})`;
            else out += `(-1)*(${base})`;
            i = baseEnd;
            continue;
          }
        }
      }
    }
    out += expr[i];
    i += 1;
  }
  return out;
}

export function register(api) {
  // ── 工具 1：calculate（原有工具，签名不变）────────────────────────────
  // 在原有 + - * / % 括号 的基础上，额外支持 ^（幂）与 sqrt()（平方根）。
  // 原来的合法表达式仍是合法表达式，行为完全一致。
  api.registerTool({
    id: 'calculate',
    name: '计算',
    description: '计算一个数学表达式（支持 + - * / % 括号，以及 ^ 幂运算和 sqrt() 平方根）。适用：群友问"1+1等于几"、"帮我算一下 123*456"、"2的10次方"、"sqrt(144)"。',
    category: 'system',
    icon: '🧮',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: '数学表达式（如：1+2*3、2^10、sqrt(16)）' }
      },
      required: ['expression']
    },
    async execute(ctx, args) {
      const expr = String(args.expression ?? '').trim();
      if (!expr) return { content: '错误：请提供要计算的表达式', isError: true };
      if (expr.length > MAX_EXPR_CHARS) {
        return { content: `错误：表达式太长（${expr.length} 字符），最多 ${MAX_EXPR_CHARS} 字符`, isError: true };
      }

      // 安全检查：只允许数字、运算符、括号、小数点，以及 sqrt 这几个字母。
      // 2026-11-28 修（审查 P3）：白名单原来放行半角逗号 —— "1,2" 是合法的
      // JS 序列表达式，求值得 2 而不是报错（全角逗号反而被拒，两种输入行为
      // 不一致）。把逗号移出白名单，与描述和报错文案对齐。
      if (!/^[\d\s+\-*/%().^a-z]+$/.test(expr)) {
        return { content: '错误：表达式包含不允许的字符（只允许数字和 + - * / % ( ) ^，以及 sqrt）', isError: true };
      }
      // 只允许 sqrt 这一个标识符，防止 Function 里塞入其它代码
      if (/[a-z]+/.test(expr.replace(/sqrt/g, ''))) {
        return { content: '错误：表达式包含不支持的函数或字母（目前只支持 sqrt）', isError: true };
      }
      // 幂运算：把 ^ 换成 JS 的 **。
      // 2026-11-24 修（P3）：JS 禁止一元负号直接出现在 ** 的底数前（-2**2、-(2)**2 都是
      //   SyntaxError），`-2^2`、`3*-2^2` 原先直接报英文计算失败。按前置语境改写：
      //   · 起始/+/*/- 链/, 后：`(-1)*(底数)^指数` —— * 优先级低于 **，无论指数多长
      //     都等价 -(底数^指数)（-2² = -(2²) = -4，与 Google/Python 一致）；
      //   · `/` 后：4/-2^2 ≡ 4/(-1)/(2²)，写成 /(-1)/(底数)^ —— 前置乘法在除号后
      //     会先被除掉（4/(-1)*4=-16，数学真值 -1）；除以 (-1) 再除，次序不变结果不变；
      //   · `%` 后：JS 余数符号跟被除数（截断语义下 X % -Y === X % Y 恒成立），直接去负号；
      //   · `(-2)^2` 的负号是括号组首字符、整组就是底数，不匹配不改写（(-2)**2 = 4 语义不变）；
      //   · `2^-3` 的负号在指数位，JS 本就合法，也不动。
      //   2026-11-24 复审修：最初版对 / 与 % 也用前置乘法，4/-2^2 被算成 -16（真值 -1），
      //   静默错答 —— 改为按语境分流（上方三种形式）。
      // 2026-12-13（K2）：用括号配对扫描替代有限层正则。`-sqrt(((16)))^2`
      // 这种任意嵌套的括号都能找到底数；只在一元负号后面确实跟 `^` 时改写，
      // `(-2)^2`（负底数）保持原样。改完再把 ^ 换成 **。
      const jsExpr = rewriteUnaryPower(expr).replace(/\^/g, '**');

      try {
        // 使用 Function 构造器（比 eval 安全一点，但仍需输入校验）
        const result = new Function('sqrt', `return (${jsExpr})`)(Math.sqrt);
        if (typeof result !== 'number' || !Number.isFinite(result)) {
          throw new Error('计算结果无效');
        }
        return {
          content: JSON.stringify({
            expression: expr,
            result,
            note: `${expr} = ${result}`
          }, null, 1)
        };
      } catch (error) {
        return { content: `计算失败：${error.message}`, isError: true };
      }
    }
  });

  // ── 工具 2：base_convert（v1.1.0 新增）──────────────────────────────
  api.registerTool({
    id: 'base_convert',
    name: '进制转换',
    description: '把数字在十进制与二/八/十六进制之间互转。适用：群友问"255 转成十六进制是多少"、"二进制 1010 是十进制的几"。',
    category: 'system',
    icon: '🔢',
    parameters: {
      type: 'object',
      properties: {
        value: { type: 'string', description: '要转换的数字，如 "255" 或 "1010"' },
        fromBase: { type: 'integer', description: '源进制，只能是 2、8、10、16，默认 10', enum: [2, 8, 10, 16] },
        toBase: { type: 'integer', description: '目标进制，只能是 2、8、10、16', enum: [2, 8, 10, 16] }
      },
      required: ['value', 'toBase']
    },
    async execute(ctx, args) {
      const input = String(args.value ?? '').trim();
      if (input.length > MAX_VALUE_CHARS) {
        return { content: `错误：数字太长（${input.length} 字符），最多 ${MAX_VALUE_CHARS} 字符`, isError: true };
      }
      // 2026-11-23 修（P2）：旧实现把 `0b/0o/0x` 前缀剥掉后仍按默认 10 进制解析，
      //   `base_convert("0b1010", toBase:10)` 会返回 1010（正确是 10），且负数
      //   `-0b1010` 因为前缀没剥掉直接报格式错误。现在前缀参与定源进制；
      //   显式 fromBase 与前缀冲突时如实报错，不静默给错答案。
      const prefixMatch = input.match(/^(-?)0([bBoOxX])/);
      const prefixBase = prefixMatch
        ? (/[bB]/.test(prefixMatch[2]) ? 2 : /[oO]/.test(prefixMatch[2]) ? 8 : 16)
        : 0;
      let fromBase = (args.fromBase === undefined || args.fromBase === null || args.fromBase === '')
        ? 0
        : Number(args.fromBase);
      if (!Number.isFinite(fromBase)) fromBase = 0;
      if (prefixBase) {
        if (fromBase && fromBase !== prefixBase) {
          return { content: `错误：前缀 0${prefixMatch[2]} 表示 ${prefixBase} 进制，但 fromBase 填的是 ${fromBase}`, isError: true };
        }
        fromBase = prefixBase;
      } else if (!fromBase) {
        fromBase = 10;
      }
      const raw = prefixMatch ? input.replace(/^(-?)0[bBoOxX]/, '$1') : input;
      const toBase = Number(args.toBase);
      const allowed = [2, 8, 10, 16];

      if (!raw) return { content: '错误：请提供要转换的数字', isError: true };
      if (!allowed.includes(toBase)) {
        return { content: '错误：目标进制只支持 2、8、10、16', isError: true };
      }
      if (!allowed.includes(fromBase)) {
        return { content: '错误：源进制只支持 2、8、10、16', isError: true };
      }

      // 负数支持：-FF、-1010 等
      const negative = raw.startsWith('-');
      const digits = negative ? raw.slice(1) : raw;
      if (!digits || !/^[0-9a-fA-F]+$/.test(digits)) {
        return { content: '错误：数字格式不合法（只允许 0-9 与 A-F）', isError: true };
      }

      // 校验每一位都在源进制范围内（如二进制里不能出现 2）
      for (const ch of digits) {
        if (parseInt(ch, 16) >= fromBase) {
          return { content: `错误：${ch} 不是合法的 ${fromBase} 进制数字`, isError: true };
        }
      }
      // 2026-11-24 修（P3）：parseInt 按 double 解析，超过 2^53（十进制 ≥16 位、
      //   十六进制 ≥13 位）静默丢精度，低位全错且无提示。改 BigInt 逐位解析。
      let parsedBig = 0n;
      const baseBig = BigInt(fromBase);
      for (const ch of digits) parsedBig = parsedBig * baseBig + BigInt(parseInt(ch, 16));

      const result = (negative ? '-' : '') + parsedBig.toString(toBase).toUpperCase();
      return {
        content: JSON.stringify({
          value: (negative ? '-' : '') + digits.toUpperCase(),
          fromBase,
          toBase,
          result,
          note: `${fromBase} 进制 ${(negative ? '-' : '') + digits.toUpperCase()} = ${toBase} 进制 ${result}`
        }, null, 1)
      };
    }
  });
}

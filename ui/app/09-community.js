// 〔社区：提示/上传/发送配置/活跃设置/市场〕——M9 拆分第 10 段
'use strict';
/* ══════════════════════════════════════════════════════════════
   社区功能：意见收集 + 金句上传
   ══════════════════════════════════════════════════════════════
   数据流向：浏览器 → https://kondius.cn/qq-agent/api（作者自建的公开
   收件箱，静态站之外的一个小型接收服务）。不经过本地后端 ——
   本地后端只服务本机，碰不到作者的服务器；分发版用户也是这个地址
   （意见和金句本来就是发给作者看的）。
*/
const COMMUNITY_API = 'https://kondius.cn/qq-agent/api';

/** 统一的提示小模态框（替代 alert —— 原生对话框与 UI 风格割裂）。 */
function showNoticeModal(title, text) {
  const overlay = modelModalShell({
    head: title,
    body: `<div class="hint" style="font-size:13.5px;line-height:1.7">${esc(text)}</div>`,
    foot: `<button class="btn btn-primary" id="notice-ok">知道了</button>`
  });
  overlay.querySelector('#notice-ok').addEventListener('click', () => closeModelModal(overlay));
}

/**
 * 上传成功浮框（右上角）：不自动消失，只能手动关闭，带目标网址。
 * 意见收集 / 金句上传成功后调用。
 */
function showUploadToast(title, url, { onClose } = {}) {
  // 同类型只留一个（连着传两次不堆叠）
  document.querySelectorAll('.upload-toast').forEach((el) => el.remove());
  const el = document.createElement('div');
  el.className = 'upload-toast';
  el.innerHTML = `
    <div class="ut-head">
      <span class="ut-title">${esc(title)}</span>
      <button class="ut-close" type="button" aria-label="关闭" title="关闭">×</button>
    </div>
    <a class="ut-link" href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>`;
  // 2026-11-19 修（首轮 P3）：href 过滤协议 —— esc() 防住属性逃逸但不防
  // javascript: 伪协议。来源是可信后端的 /api/update-check，风险低，防御性收口：
  // 只放行 http(s)，否则不渲染链接只显示纯文本。
  if (!/^https?:\/\//i.test(String(url || ''))) {
    el.querySelector('.ut-link').outerHTML = `<span class="ut-link">${esc(url)}</span>`;
  }
  document.body.appendChild(el);
  el.querySelector('.ut-close').addEventListener('click', () => { el.remove(); onClose?.(); });
  // 2026-12-06：调用方（更新检查）要用返回的节点打 data-update-version；
  // 旧实现没有 return，导致“同版本已显示”判断永远匹配不到，toast 仍每小时重建。
  return el;
}

/**
 * 「信息发送配置」模态框（2026-09-18 改版）：收纳
 * 防抖聚批窗口 / 批次间隔 / 并发会话数 / 失败重试次数 / 发送间隔与限流
 * + 从模型 API 移来的 温度 / 单次运行最大工具轮数 / 思考强度。
 * 按字数附加间隔 与 QQ 硬限制切分 已按需求删除（不再收集，旧配置忽略）。
 * 保存 = 直接 POST 对应 patch（api 三件套 + chat 节奏 + send 限流）。
 */
function openSendConfigModal() {
  const c = state.config || {};
  const overlay = modelModalShell({
    head: '信息发送配置',
    closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
    body: `
      <div class="field-row">
        <div class="field"><label>温度</label><input type="number" id="sc-temperature" step="0.1" min="0" max="2" value="${esc(c.api?.temperature ?? 0.8)}" /></div>
        <div class="field"><label>单次运行最大工具轮数</label><input type="number" id="sc-maxrounds" min="1" max="40" value="${esc(c.api?.maxRounds ?? 12)}" /></div>
      </div>
      <div class="field"><label>思考强度</label>
        <div style="display:flex;gap:8px;align-items:center">
          <select id="sc-thinking-effort" style="max-width:220px">
            ${[
              ['off', '关（不思考，明确关闭）'],
              ['', '默认（跟随模型/网关）'],
              ['low', '低（快、省 token）'],
              ['medium', '中'],
              ['high', '高（慢、细致）']
            ].map(([v, l]) => {
              const eff = c.api?.thinkingEffort || '';
              const mode = c.api?.thinkingMode || 'auto';
              const sel = mode === 'off' ? 'off' : eff;
              return `<option value="${v}" ${sel === v ? 'selected' : ''}>${l}</option>`;
            }).join('')}
          </select>
        </div>
        <div class="hint">由「思考模式适配」插件落成各厂商参数；档位仅对应渠道生效。</div></div>
      <div class="checkbox-row"><input type="checkbox" class="sw" id="sc-thinking-route" ${c.api?.thinkingRoute === true ? 'checked' : ''} />
        <label for="sc-thinking-route">按消息类型分流思考档（默认关闭）</label></div>
      <div class="hint" style="margin:-2px 0 12px">
        不勾选时所有请求都按模型 / 网关的默认思考强度走。勾选后才按消息轻重分流 ——
        拍一拍 / 纯表情 / 极短附和 → 不思考；常规对话 → 低强度；长文本与明确任务 → 保持默认。
        只在上面选<b>「默认」</b>时生效 —— 选了关/低/中/高就是全局强制，不再分流。
      </div>
      <div class="checkbox-row"><input type="checkbox" class="sw" id="sc-thinking-route-allowoff" ${c.api?.thinkingRouteAllowOff !== false ? 'checked' : ''} />
        <label for="sc-thinking-route-allowoff">允许「不思考」档（关掉则只降档、不关思考）</label></div>
      <div class="hint" style="margin:-2px 0 12px">
        关掉它可做灰度：拍一拍、短附和这类也不再彻底关思考，只降到最低档，回复更稳一些，省得少一点。
      </div>
      <div class="field-row">
        <div class="field"><label>防抖聚批窗口（毫秒）</label><input type="number" id="sc-wakedelay" min="0" value="${esc(c.wakeDelayMs)}" /></div>
        <div class="field"><label>批次间隔（毫秒）</label><input type="number" id="sc-draindelay" min="0" value="${esc(c.drainDelayMs)}" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>同时处理几个会话</label><input type="number" id="sc-maxruns" min="1" max="8" value="${esc(c.maxConcurrentRuns)}" /></div>
        <div class="field"><label>失败自动重试次数</label><input type="number" id="sc-sessionretry" min="0" max="5" value="${esc(c.sessionRetryAttempts ?? 2)}" />
          <div class="hint">0 = 关闭。已发出过消息的会话绝不自动重试。</div></div>
      </div>
      <div class="checkbox-row"><input type="checkbox" class="sw" id="sc-imagesend" ${c.security?.imageSend?.enabled === true ? 'checked' : ''} />
        <label for="sc-imagesend">允许机器人发送网图</label></div>
      <div class="hint" style="margin:-2px 0 12px">
        这是 send_image（发送网图）与 search_images（搜索网图）的<b>安全总开关</b>，
        与「工具与技能」里那两个工具的开关不是一回事：后者只决定模型能不能看见工具，
        真正放行执行的是这里。关掉时两个工具都会直接拒绝执行。
      </div>
      <div class="field-row">
        <div class="field"><label>相邻消息最小间隔（毫秒）</label><input type="number" id="sc-mingap" min="200" value="${esc(c.send?.minGapMs ?? 1000)}" /></div>
        <div class="field"><label>最大间隔（毫秒）</label><input type="number" id="sc-maxgap" min="500" value="${esc(c.send?.maxGapMs ?? 3000)}" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>每分钟最多发送</label><input type="number" id="sc-maxpermin" min="1" value="${esc(c.send?.maxPerMinute ?? 80)}" /></div>
        <div class="field"><label>每小时最多发送</label><input type="number" id="sc-maxperhour" min="1" value="${esc(c.send?.maxPerHour ?? 500)}" /></div>
      </div>`,
    foot: `<button class="btn" id="sc-cancel">取消</button>
           <button class="btn btn-primary" id="sc-save">保存</button>`
  });
  overlay.querySelector('#sc-cancel').addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#sc-save').addEventListener('click', async () => {
    const g = (id) => overlay.querySelector('#' + id)?.value ?? '';
    const effort = String(g('sc-thinking-effort')).trim();
    const num = (id, fallback) => {
      // ⚠️（2026-10-10 r86 修）不要用 `Number(g(id)) || fallback`：
      //    `||` 会吞掉合法的 0（温度 0 = 完全确定性输出，是有效配置），
      //    而输入框 min="0" 明确允许它。
      const raw = String(g(id)).trim();
      if (raw === '') return fallback;
      const n = Number(raw);
      return Number.isFinite(n) ? n : fallback;
    };
    const patch = {
      api: {
        temperature: Math.min(2, Math.max(0, num('sc-temperature', 0.8))),
        maxRounds: Math.min(40, Math.max(1, Number(g('sc-maxrounds')) || 12)),
        thinkingMode: effort === 'off' ? 'off' : (['low', 'medium', 'high'].includes(effort) ? 'on' : 'auto'),
        thinkingEffort: ['low', 'medium', 'high'].includes(effort) ? effort : '',
        // 分流开关（2026-11-12）。两者都只在 thinkingMode==='auto' 时起作用：
        // 上面选了关/低/中/高，编排器会直接把分流标记成 passthrough。
        thinkingRoute: !!overlay.querySelector('#sc-thinking-route')?.checked,
        thinkingRouteAllowOff: !!overlay.querySelector('#sc-thinking-route-allowoff')?.checked
      },
      // 2026-10-23 修复：这一组此前全用 `Number(x) || 默认值`，把合法的 0 当成空值
      // （0 = 关闭限流 / 立即发送），界面显示 0、后端存默认值。改用本函数内已有的
      // num()（判空串 + isFinite），与 temperature 同一口径。
      wakeDelayMs: num('sc-wakedelay', 2000),
      drainDelayMs: num('sc-draindelay', 1200),
      maxConcurrentRuns: Math.min(8, Math.max(1, num('sc-maxruns', 2))),
      sessionRetryAttempts: Math.min(5, Math.max(0, num('sc-sessionretry', 0))),
      send: {
        minGapMs: num('sc-mingap', 1000),
        maxGapMs: num('sc-maxgap', 3000),
        maxPerMinute: num('sc-maxpermin', 80),
        maxPerHour: num('sc-maxperhour', 500)
        // byLengthMs / hardSplitAt 已按需求删除：不写 = deepMerge 保留旧值，
        // 运行端 sender.js 仍按旧值兜底（无碍）；想彻底清理可手删 config.json 字段。
      },
      security: {
        // 2026-10-20 补：此前 security.imageSend.enabled 只有配置项、没有界面入口，
        //   用户只能手改 data/config.json，失败时文案还指向一个不存在的页面。
        //   这里只写总开关的 enabled —— updateConfig 对对象做 deepMerge，
        //   requirePreview / maxPerRun / maxBytesMB 等阈值不会被打回默认值。
        imageSend: {
          enabled: overlay.querySelector('#sc-imagesend')?.checked === true
        }
      }
    };
    try {
      await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      closeModelModal(overlay);
      loadSettings();
    } catch (e) {
      qaAlert(`保存失败：${e.message}`);
    }
  });
}

/**
 * 「安全开关」模态框（2026-10-20 新增）：把 security 命名空间下三个
 * **有配置项、此前没有任何界面入口**的闸门集中收进来。
 *
 * 为什么单开一个框而不是塞进设置页：
 *   · 设置页的 saveConfig() 是按 section 逐字段收集的，新加一个 section 要动
 *     那套分支；模态框自带 patch + POST，改动面小得多，与「信息发送配置」同构。
 *   · 这三项都是「默认关闭才安全、开了要自己担风险」的高级闸门，
 *     不该和日常设置混在一屏里被顺手打开。
 *
 * 三个字段（全部在 config.security 下）：
 *   browseLock.enabled / browseLock.hosts / browseLock.siteSearchUrl
 *                                   —— 浏览锁定：fetch 与发图逐跳校验域名白名单
 *   allowPrivateImageHosts          —— 允许图片下载走内网地址（自建图床 / 本地测试）
 *   externalHosts                   —— 外部链接额外放行的主机
 *
 * ⚠️ deepMerge 对**数组**是整体替换：这里每次都提交完整列表，不做增量。
 */
function openSecurityModal() {
  const sec = (state.config || {}).security || {};
  const lock = sec.browseLock || {};
  const hostLines = (arr) => (Array.isArray(arr) ? arr.join('\n') : '');
  const overlay = modelModalShell({
    head: '安全开关',
    closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
    body: `
      <div class="checkbox-row"><input type="checkbox" class="sw" id="sec-lock-enabled" ${lock.enabled === true ? 'checked' : ''} />
        <label for="sec-lock-enabled">浏览锁定：只允许访问下面的域名</label></div>
      <div class="hint" style="margin:-2px 0 10px">
        开启后 web_fetch 与发图下载都会<b>逐跳</b>校验域名（含重定向每一跳），
        不在清单内的地址一律拒绝。
      </div>
      <div class="field"><label>允许访问的域名（每行一个，支持子域）</label>
        <textarea id="sec-lock-hosts" rows="4" placeholder="zh.wikipedia.org&#10;example.com">${esc(hostLines(lock.hosts))}</textarea>
        <div class="hint">写裸域名即可：填 <code>example.com</code> 会同时放行 <code>a.example.com</code>。不要带 http:// 或路径。</div>
      </div>
      <div class="field"><label>站内搜索模板（可选）</label>
        <input type="text" id="sec-lock-search" value="${esc(lock.siteSearchUrl || '')}" placeholder="https://example.com/search?q={query}" />
        <div class="hint">{query} 会被替换成搜索词；填了它，模型才知道在被锁的站里怎么搜。</div>
      </div>
      <div class="hint" id="sec-lock-warn" style="color:var(--red);display:none"></div>

      <div class="checkbox-row" style="margin-top:14px"><input type="checkbox" class="sw" id="sec-private-image" ${sec.allowPrivateImageHosts === true ? 'checked' : ''} />
        <label for="sec-private-image">允许图片下载访问内网地址（127.0.0.1 / 10.x / 192.168.x …）</label></div>
      <div class="hint" style="margin:-2px 0 10px">
        默认关闭，这是一层 SSRF 防护。只有自建图床、本地测试这类场景才需要打开；
        开启后机器人可能被诱导去访问你内网的 HTTP 服务。
      </div>

      <div class="field"><label>外部链接额外放行的主机（每行一个）</label>
        <textarea id="sec-external-hosts" rows="3" placeholder="docs.mycompany.com">${esc(hostLines(sec.externalHosts))}</textarea>
        <div class="hint">内置名单（官网 / GitHub / 各供应商后台）已在代码里，这里只填额外要放行的，比如公司内网门户。</div>
      </div>`,
    foot: `<button class="btn" id="sec-cancel">取消</button>
           <button class="btn btn-primary" id="sec-save">保存</button>`
  });
  const q = (id) => overlay.querySelector('#' + id);
  /** 把多行文本规范成裸域名：去掉协议、路径、端口，小写，去重。 */
  const parseHosts = (raw) => {
    const out = [];
    String(raw || '').split(/\r?\n/).forEach((line) => {
      let h = line.trim().toLowerCase();
      if (!h) return;
      h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');   // 去掉 scheme
      h = h.split('/')[0].split('?')[0];               // 去掉 path / query
      h = h.replace(/:\d+$/, '');                      // 去掉端口（匹配只比域名）
      if (h && !out.includes(h)) out.push(h);
    });
    return out;
  };
  q('sec-cancel').addEventListener('click', () => closeModelModal(overlay));
  q('sec-save').addEventListener('click', async () => {
    const lockOn = q('sec-lock-enabled').checked === true;
    const hosts = parseHosts(q('sec-lock-hosts').value);
    // 空清单 + 开启 = 全部拒绝。这是"彻底断网"的合法用法，但十有八九是误操作：
    // 就地拦下并说明，不弹二次确认框（两个 modal 叠着会互抢滚动锁）。
    const warn = q('sec-lock-warn');
    if (lockOn && hosts.length === 0) {
      warn.textContent = '⚠️ 已勾选「浏览锁定」，但域名清单是空的 —— 这会让所有联网请求都被拒绝。请至少填一个域名，或取消勾选后再保存。';
      warn.style.display = '';
      q('sec-lock-hosts').focus();
      return;
    }
    warn.style.display = 'none';
    const patch = {
      security: {
        browseLock: {
          enabled: lockOn,
          hosts,
          siteSearchUrl: String(q('sec-lock-search').value || '').trim()
        },
        allowPrivateImageHosts: q('sec-private-image').checked === true,
        externalHosts: parseHosts(q('sec-external-hosts').value)
      }
    };
    try {
      await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      closeModelModal(overlay);
      loadSettings();
    } catch (e) {
      qaAlert(`保存失败：${e.message}`);
    }
  });
}

/**
 * 「活跃设置」模态框（2026-09-18 改版）：收纳
 * 响应档位整块 / 被召唤后持续参与 / 活跃期时长 / 峰谷切换 / 指令禁言。
 * 峰谷改版：双点滑条（高峰点 + 低谷点，高档=低谷 低档=高峰），
 * 低谷时段字段删除（高峰外=低谷）；预设改为 workbuddy / deepseek / 自定义。
 * 档位参数（各档条数+关键词表）收进内部「档位设置」子模态框。
 * 保存 = 直接 POST store/commandMute/chatActive patch。
 */
/**
 * 「活跃设置」模态框（2026-09-19 改版）：收纳
 * 响应档位整块 / 峰谷切换 / 指令禁言。
 *
 * 布局：左侧一条**竖向**档位滑条（1 档在下、4 档在上，轨道下蓝上黄渐变），
 *       右侧是开关与参数。统一/分群**共用同一条滑条** —— 分群模式下它编辑
 *       当前选中的群（群按钮列表选择，替代旧下拉框），从结构上消灭了
 *       "两套滑条 id + 按元素存在性猜象限"这一类 bug。
 * 峰谷：同一条滑条上两颗珠 —— 上面那颗（档位更高）= 低谷时段档位，
 *       下面那颗 = 高峰时段档位，互不交叉；两珠之间画一条半透明区间带。
 * 档位参数（各档条数 + 关键词表 + 被召唤后持续参与 + 活跃期时长）
 * 收进内部「档位设置」子模态框。
 * 保存 = 直接 POST store/commandMute patch（chatActive 由子模态框自己保存）。
 *
 * r35（2026-10-09）：签名改为 openActiveConfigModal(opts)，opts.focusGid = 打开时
 * 预选中的群 id（字符串）。「会话设置」页的 ⚡ 按钮会带上当前群 —— 分群模式下
 * 滑条与群按钮立刻聚焦该群，不再要用户在列表里二次点选。统一档位模式下
 * 群区本来就隐藏，focusGid 留着无害（用户在弹窗里关掉统一开关后立即生效）。
 */
function openActiveConfigModal(opts) {
  // 历史白名单可能残留 group:123；后端 storeConfigForChat 按裸群号查表。
  const bareGid = (v) => String(v ?? '').replace(/^(?:group|private):/, '');
  const focusGid = opts && opts.focusGid ? bareGid(opts.focusGid) : '';
  const clampNum = (v, fb) => { const n = Number(v); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : fb; };
  const c = state.config || {};
  const st = c.store || {};
  const B = TIER_SLIDER_BANDS;
  const ps = st.peakSchedule || {};
  const unified0 = st.unifiedTier !== false;
  const peakOn0 = ps.enabled === true;
  const globalPos = sliderToTierUI_tierToSlider(st);

  // ── 草稿（闭包工作副本；保存时整体提交，取消即弃）──
  let dContextPos = globalPos;
  let dPeak = {
    start: String(ps.peak?.start || '09:00'),
    end: String(ps.peak?.end || '18:00'),
    peakPos: clampNum(ps.peak?.sliderPos, 10),     // 高峰（安静）档位点
    valleyPos: clampNum(ps.valley?.sliderPos, 100) // 低谷（活跃）档位点
  };
  // 分群两张图：拷贝时剔除 __ 开头的内部键（旧版 __preview 草稿残留一并清掉，不再随图往返）
  const stripInternal = (m) => Object.fromEntries(Object.entries(m || {})
    .filter(([k]) => !String(k).startsWith('__'))
    .map(([k, v]) => [bareGid(k), v]));
  const dGroupPos = stripInternal(st.groupSliderPos);
  const dGroupPeak = stripInternal(st.groupPeakPos);
  // r35：支持从「会话设置」带群进来（分群模式下滑条/群按钮直接聚焦该群）
  let activeGid = focusGid;

  // 峰谷时段字段 + 预设（峰谷开关控制显隐；DOM 常驻，切换开关不重建弹窗）
  const peakFieldsHtml = `
    <div id="ac-peak-fields" class="fold-sub${peakOn0 ? '' : ' folded'}"><div class="fold-sub-inner">
      <div class="field-row">
        <div class="field"><label>高峰时段（开始 ~ 结束，所有群共享）</label>
          <div style="display:flex;gap:6px;align-items:center">
            <input type="time" id="cfg-peak-start" value="${esc(dPeak.start)}" />
            <span class="muted">~</span>
            <input type="time" id="cfg-peak-end" value="${esc(dPeak.end)}" />
          </div>
          <div class="hint">时段支持跨零点；高峰之外的时间一律视为低谷（用低谷档位）。</div></div>
        <div class="field"><label>预设方案</label>
          <select id="cfg-peak-preset">
            <option value="">— 选择预设 —</option>
            ${peakPresetOptions(ps).map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}
          </select>
          <div class="hint" id="peak-preset-hint" style="margin-top:4px">选预设自动填充时段与两个档位点（套用到当前编辑的滑条）。</div></div>
      </div>
    </div></div>
    <div class="field"><button class="btn btn-small" id="peak-preset-save-btn" type="button">保存当前方案为「自定义」</button>
      <div class="hint">把当前时段与两个档位点存成「自定义」预设；若「启用峰谷切换」还没勾选，点保存会自动勾上。</div></div>`;

  // 横向四段刻度（r34 起照原型 v2 第 1826-1834 行）：滑条"1 档在左、4 档在右"，
  // 刻度段宽度按 band 比例（仅艾特/关键词/全响应窄，+随机宽＝可微调概率）。
  const tier0 = sliderToTierUI(peakOn0 ? dPeak.valleyPos : globalPos).tier;
  const peakTier0 = peakOn0 ? sliderToTierUI(dPeak.peakPos).tier : -1;
  const segHtml = (n, label, flex) => {
    const on = n === tier0 ? ' on' : '';
    const semi = peakOn0 && n === peakTier0 && n !== tier0 ? ' semi' : '';
    return `<span class="tier-seg seg${n}${on}${semi}" data-seg="${n}" style="flex:${flex}">${label}</span>`;
  };
  const scaleHtml = `
      <div class="tier-scale tier-scale-h" id="ac-tier-scale">
        ${segHtml(1, '仅艾特', B.tier1End)}
        ${segHtml(2, '+关键词', B.tier2End - B.tier1End)}
        ${segHtml(3, '+随机', B.tier3End - B.tier2End)}
        ${segHtml(4, '全响应', 100 - B.tier3End)}
      </div>`;

  const overlay = modelModalShell({
    head: '活跃设置',
    closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
    body: `
      <div class="ac-body ac-body-v">
        <div class="ac-left">
          <div class="hint ac-target" id="ac-target"></div>
          <div class="ac-slider-row">
            <div class="vslider2" id="ac-slider" data-dual="${peakOn0 ? '1' : '0'}"></div>
          </div>
          ${scaleHtml}
          <div class="hint" id="ac-tier-note" style="text-align:center"></div>
        </div>
        <div class="ac-right">
          <div class="checkbox-row"><input type="checkbox" class="sw" id="ac-unifiedtier" ${unified0 ? 'checked' : ''} />
            <label for="ac-unifiedtier">统一设置全部响应档位（关掉就能给每个白名单群聊单独拖档位）</label></div>
          <div class="checkbox-row"><input type="checkbox" class="sw" id="ac-peak-enabled" ${peakOn0 ? 'checked' : ''} />
            <label for="ac-peak-enabled">启用峰谷切换（高峰时段用高峰档，其余时间用低谷档）</label></div>
          ${peakFieldsHtml}
          <div class="field"><button class="btn" id="ac-tier-params-btn">⚙ 档位设置（各档条数 / 关键词表 / 活跃期）</button></div>
          <div id="ac-group-area"${unified0 ? ' style="display:none"' : ''}>
            <div class="field"><label>选择要单独设置的群聊（来自白名单，点击切换）</label>
              <div class="ac-group-buttons" id="ac-group-buttons"></div></div>
            <div style="margin-top:6px">
              <button class="btn btn-small btn-danger" id="tier-group-clear-btn" type="button">清除所选群的单独设置</button>
            </div>
          </div>
          <h3 class="usage-h3" style="margin-top:10px">指令禁言</h3>
          <div class="field-row">
            <div class="field"><label>禁言指令（需与 @机器人 同条消息）</label>
              <input type="text" id="ac-cmdmute-command" value="${esc(c.commandMute?.command || '/安静')}" placeholder="如 /安静" /></div>
            <div class="field"><label>禁言时长（分钟，0 = 直到手动解除）</label>
              <input type="number" id="ac-cmdmute-duration" min="0" value="${esc(Number(c.commandMute?.durationMin ?? 30))}" /></div>
          </div>
          <div class="checkbox-row"><input type="checkbox" class="sw" id="ac-cmdmute-enabled" ${c.commandMute?.enabled !== false ? 'checked' : ''} />
            <label for="ac-cmdmute-enabled">启用指令禁言</label></div>
        </div>
      </div>`,
    foot: `<button class="btn" id="ac-cancel">取消</button>
           <button class="btn btn-primary" id="ac-save">保存</button>`
  });

  const chkUnified = overlay.querySelector('#ac-unifiedtier');
  const chkPeak = overlay.querySelector('#ac-peak-enabled');
  const noteEl = overlay.querySelector('#ac-tier-note');
  const targetEl = overlay.querySelector('#ac-target');

  // ── 自定义竖向滑条（指针驱动，单/双珠同轨道）──
  // 值的真正持有者是下面的草稿变量（dContextPos / dPeak / dGroup*），
  // 滑条只是"把草稿画出来 + 让用户改草稿"的视图。
  const vsl = createVSlider({
    mount: overlay.querySelector('#ac-slider'),
    dual: peakOn0,
    low: peakOn0 ? dPeak.valleyPos : globalPos,
    high: dPeak.peakPos,
    onChange: ({ low, high }) => {
      const unified = chkUnified?.checked !== false;
      const peakOn = chkPeak?.checked === true;
      if (peakOn) {
        if (unified) { dPeak.peakPos = high; dPeak.valleyPos = low; }
        else if (activeGid) dGroupPeak[activeGid] = { peak: high, valley: low };
      } else {
        if (unified) dContextPos = low;
        else if (activeGid) dGroupPos[activeGid] = low;
      }
      refreshAfterValueChange(peakOn);
    }
  });
  activeVSlider = vsl;
  // 弹窗关闭（取消/保存/Esc/点遮罩都走 closeModelModal → overlay.remove()）时
  // 摘掉 window 级 pointer 监听：观察 overlay 从 DOM 摘除的一瞬。
  const mo = new MutationObserver(() => {
    if (!overlay.isConnected) {
      if (activeVSlider === vsl) activeVSlider = null;
      vsl?.destroy();
      mo.disconnect();
    }
  });
  mo.observe(document.body, { childList: true });

  const allowGroupIds = () => (c.allow?.groups || []).map((x) => bareGid(x)).map(String);
  const extraGroupIds = () => [...Object.keys(dGroupPos), ...Object.keys(dGroupPeak)]
    .filter((id) => !id.startsWith('__') && !allowGroupIds().includes(id));

  // ── 群按钮列表（替代旧下拉框）──
  function renderGroupButtons() {
    const box = overlay.querySelector('#ac-group-buttons');
    if (!box) return;
    const allowIds = allowGroupIds();
    const extraIds = extraGroupIds();
    const ids = [...allowIds, ...extraIds];
    box.innerHTML = ids.length
      ? ids.map((id) => {
        const title = formatChatTitle(`group:${id}`, chatNameOf(`group:${id}`));
        const hasOwn = dGroupPos[id] !== undefined || dGroupPeak[id] !== undefined;
        return `<button type="button" class="ac-group-btn${id === activeGid ? ' active' : ''}" data-gid="${esc(id)}">`
          + `${esc(title)}${hasOwn ? '<span class="ac-dot" title="该群有单独设置"></span>' : ''}`
          + `${extraIds.includes(id) ? '<span class="muted">（已不在白名单）</span>' : ''}</button>`;
      }).join('')
      : '<div class="hint">（白名单为空——先在「白名单」设置里添加群聊，再回来分群设置）</div>';
  }
  overlay.querySelector('#ac-group-buttons')?.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('.ac-group-btn');
    if (!btn) return;
    activeGid = String(btn.dataset?.gid || '');
    renderGroupButtons();
    syncSliderUI();
  });
  // 2026-10-23：清除分群单独设置是破坏性操作（回落到全局），补二次确认 ——
  // 与同弹窗内「删除模型」等 danger:true 的处理保持一致。
  overlay.querySelector('#tier-group-clear-btn')?.addEventListener('click', async () => {
    if (!activeGid) return;
    const ok = await qaConfirm({
      danger: true,
      confirmText: '清除设置',
      message: '确定清除这个群的单独档位设置？\n\n清除后该群回落到全局档位（峰谷设置也会一并清除）。'
    });
    if (!ok) return;
    delete dGroupPos[activeGid];
    delete dGroupPeak[activeGid];
    renderGroupButtons();
    syncSliderUI();
  });

  // ── 刻度 / 说明 ──
  function syncScale(tier, peakTier) {
    overlay.querySelectorAll('#ac-tier-scale .tier-seg').forEach((el) => {
      const n = Number(el.dataset.seg);
      el.classList.toggle('on', n === tier);
      el.classList.toggle('semi', peakTier >= 1 && n === peakTier && n !== tier);
    });
  }
  function setNote(html) { if (noteEl) noteEl.innerHTML = html; }

  /** 当前象限该读哪组值（分群未单独设置 → 跟随全局）。 */
  function currentTargets() {
    const unified = chkUnified?.checked !== false;
    const peakOn = chkPeak?.checked === true;
    if (unified) return peakOn ? { hi: dPeak.peakPos, lo: dPeak.valleyPos } : { single: dContextPos };
    if (peakOn) {
      const gp = activeGid ? dGroupPeak[activeGid] : null;
      return gp ? { hi: clampNum(gp.peak, dPeak.peakPos), lo: clampNum(gp.valley, dPeak.valleyPos) } : { hi: dPeak.peakPos, lo: dPeak.valleyPos };
    }
    const gp = activeGid ? dGroupPos[activeGid] : undefined;
    return { single: (gp !== undefined && gp !== null) ? clampNum(gp, dContextPos) : dContextPos };
  }

  /** 把当前象限的值装回滑条 + 刷新刻度/说明/目标提示（外部装值，不写草稿）。 */
  function syncSliderUI() {
    const unified = chkUnified?.checked !== false;
    const peakOn = chkPeak?.checked === true;
    if (targetEl) {
      targetEl.textContent = unified
        ? (peakOn ? '当前编辑：全局峰谷双点' : '当前编辑：全局档位')
        : (activeGid ? `当前编辑：${formatChatTitle('group:' + activeGid, chatNameOf('group:' + activeGid))}` : '当前编辑：（未选择群）');
    }
    if (!vsl) return;
    const none = !unified && !activeGid;   // 分群模式但白名单为空：滑条只读
    vsl.setDisabled(none);
    vsl.setDual(peakOn);
    const t = currentTargets();
    if (peakOn) {
      vsl.setValues(t.lo, t.hi);
      syncScale(sliderToTierUI(t.lo).tier, sliderToTierUI(t.hi).tier);
      setNote(`高峰：${sliderDescText(t.hi)}<br>低谷：${sliderDescText(t.lo)}`);
    } else {
      vsl.setValues(t.single, t.single);
      syncScale(sliderToTierUI(t.single).tier, -1);
      setNote(sliderDesc(t.single));
    }
  }

  /** 值变化后的联动刷新（滑条已是新值，只刷刻度/说明/群按钮小圆点）。 */
  function refreshAfterValueChange(peakOn) {
    const v = vsl?.values || { low: 0, high: 0 };
    if (peakOn) {
      syncScale(sliderToTierUI(v.low).tier, sliderToTierUI(v.high).tier);
      setNote(`高峰：${sliderDescText(v.high)}<br>低谷：${sliderDescText(v.low)}`);
    } else {
      syncScale(sliderToTierUI(v.low).tier, -1);
      setNote(sliderDesc(v.low));
    }
    renderGroupButtons();   // "有单独设置"的小圆点可能变了
  }

  /** 开关切换：只切显隐 + 重载滑条值，不重建弹窗。 */
  function applyQuadrantUI() {
    const unified = chkUnified?.checked !== false;
    const peakOn = chkPeak?.checked === true;
    const fields = overlay.querySelector('#ac-peak-fields');
    // 折叠（CSS grid 1fr↔0fr 动画）而不是 display:none：平滑收起/展开
    if (fields) fields.classList.toggle('folded', !peakOn);
    const garea = overlay.querySelector('#ac-group-area');
    if (garea) garea.style.display = unified ? 'none' : '';
    if (!unified && !activeGid) {
      const ids = [...allowGroupIds(), ...extraGroupIds()];
      activeGid = ids[0] || '';   // 自动选中第一个群，滑条立刻有编辑对象
    }
    renderGroupButtons();
    syncSliderUI();
  }
  chkUnified?.addEventListener('change', applyQuadrantUI);
  chkPeak?.addEventListener('change', applyQuadrantUI);

  // 预设套用：写当前在场的滑条（applyPeakPreset 设值后派发 input，联动自动刷新）
  const peakPreset = overlay.querySelector('#cfg-peak-preset');
  if (peakPreset) peakPreset.addEventListener('change', () => {
    if (peakPreset.value) {
      // 峰谷没开就选预设 = 一定想用这套峰谷作息 → 自动勾选并展开，
      // 否则单珠滑条上看不出预设套用了（用户看到的就是"不生效"）。
      if (chkPeak && chkPeak.checked !== true) { chkPeak.checked = true; applyQuadrantUI(); }
      applyPeakPreset(peakPreset.value);
    }
    peakPreset.value = '';
  });

  // 保存「自定义」预设（读当前滑条上的值）
  const peakSaveBtn = overlay.querySelector('#peak-preset-save-btn');
  if (peakSaveBtn) peakSaveBtn.addEventListener('click', async () => {
    // 同上：峰谷没开就存自定义 = 一定想用峰谷 → 自动勾选并展开。
    // （按钮原本在折叠区内，峰谷关闭时既点不到、hint 也看不见，
    //   用户点了"没反应"、保存成功也看不到提示 —— "没法保存"的实感来源。）
    if (chkPeak && chkPeak.checked !== true) { chkPeak.checked = true; applyQuadrantUI(); }
    const s = overlay.querySelector('#cfg-peak-start')?.value || '09:00';
    const e = overlay.querySelector('#cfg-peak-end')?.value || '18:00';
    const v = vsl?.values || { low: 100, high: 10 };
    const cu = {
      peak: { start: s, end: e, sliderPos: v.high },
      valley: { start: e, end: s, sliderPos: v.low }
    };
    try {
      const r = await api('/api/config', { method: 'POST', body: JSON.stringify({ store: { peakSchedule: { custom: cu } } }) });
      // 主弹窗的 storePatch 还会展开打开时的 ps；这里同步 custom，否则已有
      // 自定义预设会被旧快照覆盖（用户刚保存的新方案静默消失）。
      ps.custom = cu;
      if (r?.config) state.config = r.config;
      // 当前弹窗不会重建；把刚保存的方案同步进现有原生 select。
      // 自绘下拉会在下一次展开时对比 options 快照并刷新菜单，避免用户必须关闭重开。
      const presetSelect = overlay.querySelector('#cfg-peak-preset');
      if (presetSelect) {
        let customOption = Array.from(presetSelect.options).find((option) => option.value === 'custom');
        if (!customOption) {
          customOption = presetSelect.ownerDocument.createElement('option');
          customOption.value = 'custom';
          presetSelect.appendChild(customOption);
        }
        customOption.textContent = `自定义（峰 ${s}~${e} @${cu.peak.sliderPos} / 其余时间 @${cu.valley.sliderPos}）`;
      }
      const hint = overlay.querySelector('#peak-preset-hint');
      if (hint) hint.textContent = `已保存「自定义」（峰 ${s}~${e} @${cu.peak.sliderPos} / 其余 @${cu.valley.sliderPos}）`;
    } catch (e2) {
      qaAlert(`保存自定义失败：${e2.message}`);
    }
  });

  // 档位参数子模态框（各档条数 + 关键词表 + 被召唤后持续参与 + 活跃期时长）
  overlay.querySelector('#ac-tier-params-btn')?.addEventListener('click', () => {
    const cNow = state.config || {};
    const stNow = cNow.store || {};
    // 行式布局：档位名 + 数字框（窄）+ 说明同一行，扫一眼就能对上（2026-09-19 调整）。
    const tpRow = (id, label, value, hint) => `
      <div class="tp-row">
        <span class="tp-name">${label}</span>
        <input type="number" id="${id}" min="0" max="500" value="${esc(value)}" class="tp-num" />
        <span class="tp-hint">${hint}</span>
      </div>`;
    const sub = modelModalShell({
      head: '档位设置（各档条数 / 关键词表 / 活跃期）',
      closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
      body: `
        <h4 class="tp-h">各档位读取的已读历史条数（发未读 + N 条已读）</h4>
        ${tpRow('tp-atcount', '① 被艾特', stNow.atCount ?? 20, '任何档位下被艾特都会响应')}
        ${tpRow('tp-kwcount', '② 命中关键词', stNow.keywordCount ?? 15, '命中下方关键词表时')}
        ${tpRow('tp-randcount', '③ 随机命中', stNow.randomCount ?? 8, '随机档掷中时')}
        ${tpRow('tp-allcount', '④ 其余情况', stNow.allCount ?? 80, '4 档全响应的上限')}
        <div class="field"><label>② 的关键词表（每行一个，不区分大小写）</label>
          <textarea id="tp-keywords" rows="4" placeholder="小鲸鱼&#10;bot">${esc((stNow.keywords || []).join('\n'))}</textarea></div>
        <h3 class="usage-h3" style="margin-top:12px">被召唤后持续参与</h3>
        <div class="checkbox-row"><input type="checkbox" class="sw" id="tp-chatactive" ${cNow.chatActive?.enabled === true ? 'checked' : ''} />
          <label for="tp-chatactive">被召唤后可持续参与话题（1/2/3 档触发时生效）</label></div>
        <div class="field"><label>活跃期最长持续（分钟，到期自动潜水）</label>
          <input type="number" id="tp-chatactive-ttl" min="1" max="240" value="${esc(Number(cNow.chatActive?.ttlMinutes ?? 30))}" style="max-width:160px" /></div>`,
      foot: `<button class="btn" id="tp-cancel">取消</button>
             <button class="btn btn-primary" id="tp-save">保存</button>`
    });
    sub.querySelector('#tp-cancel').addEventListener('click', () => closeModelModal(sub));
    sub.querySelector('#tp-save').addEventListener('click', async () => {
      const patch = {
        store: {
          atCount: clampInt(sub.querySelector('#tp-atcount')?.value, 1, 500, 20),
          keywordCount: clampInt(sub.querySelector('#tp-kwcount')?.value, 1, 500, 15),
          keywords: String(sub.querySelector('#tp-keywords')?.value || '').split('\n').map((x) => x.trim()).filter(Boolean),
          randomCount: clampInt(sub.querySelector('#tp-randcount')?.value, 1, 500, 8),
          allCount: clampInt(sub.querySelector('#tp-allcount')?.value, 1, 500, 80)
        },
        chatActive: {
          ...(cNow.chatActive || {}),
          enabled: sub.querySelector('#tp-chatactive')?.checked === true,
          ttlMinutes: Math.min(240, Math.max(1, Number(sub.querySelector('#tp-chatactive-ttl')?.value) || 30))
        }
      };
      try {
        const r = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
        if (r?.config) state.config = r.config;   // 回写：主弹窗期间再开子弹窗能看到刚保存的值
        closeModelModal(sub);
        const hintEl = overlay.querySelector('#ac-tier-note');
        if (hintEl) hintEl.innerHTML = '档位参数已保存 ✓';
      } catch (e) {
        qaAlert(`保存档位参数失败：${e.message}`);
      }
    });
  });

  // 初始装填（刻度/说明/群按钮/滑条值）
  applyQuadrantUI();

  overlay.querySelector('#ac-cancel')?.addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#ac-save')?.addEventListener('click', async () => {
    const g = (id) => overlay.querySelector('#' + id)?.value ?? '';
    const chkv = (id, fb) => overlay.querySelector('#' + id)?.checked ?? fb;
    const unifiedSave = chkv('ac-unifiedtier', unified0);
    const peakOnSave = chkv('ac-peak-enabled', peakOn0);
    const storePatch = { unifiedTier: unifiedSave };
    if (peakOnSave) {
      // 峰谷开：存双点；contextSliderPos 同步写低谷值，保证之后关峰谷不跳档
      storePatch.contextSliderPos = dPeak.valleyPos;
      storePatch.peakSchedule = {
        ...ps, enabled: true,
        peak: { start: g('cfg-peak-start') || dPeak.start, end: g('cfg-peak-end') || dPeak.end, sliderPos: dPeak.peakPos },
        // 2026-10-23 修复：valley.start 应取"峰结束"（低谷 = 峰窗口的补集，见本文件 573 行
        // 「保存自定义预设」的正确写法）。原先 start/end 都读 cfg-peak-start，
        // 落盘成 09:00~09:00 的零长度低谷，与另一条保存路径写出不一致的数据。
        valley: { start: g('cfg-peak-end') || dPeak.end, end: g('cfg-peak-start') || dPeak.start, sliderPos: dPeak.valleyPos }
      };
    } else {
      storePatch.contextSliderPos = dContextPos;
      storePatch.peakSchedule = { ...ps, enabled: false };
    }
    // 分群两张图整体替换（__ 开头内部键已在装填时剔除，不会写回配置）
    storePatch.groupSliderPos = { __replace__: dGroupPos };
    storePatch.groupPeakPos = { __replace__: dGroupPeak };
    const durRaw = String(g('ac-cmdmute-duration')).trim();
    const durNum = durRaw === '' ? NaN : Number(durRaw);
    const durMin = Number.isFinite(durNum) ? Math.max(0, durNum) : Number(c.commandMute?.durationMin ?? 30);
    const patch = {
      store: storePatch,
      commandMute: {
        ...(c.commandMute || {}),
        enabled: chkv('ac-cmdmute-enabled', c.commandMute?.enabled !== false),
        command: String(g('ac-cmdmute-command')).trim() || '/安静',
        durationMin: durMin
      }
    };
    try {
      await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      closeModelModal(overlay);
      loadSettings();
    } catch (e) {
      qaAlert(`保存失败：${e.message}`);
    }
  });
}

/**
 * 「创建技能 / 创建插件」引导模态框（技能页与插件页标题旁的 ＋ 按钮）。
 *
 * 定位：**引导**而不是代写 —— 控制台无法安全地往磁盘写任意代码，这个弹窗
 * 把用户带到正确的三样东西上：项目自带的脚手架脚本、开发文档、AI 桌面工具
 * 工作流。技能（LLM 型）与插件（确定性型）的文档路径不同，按 kind 切换。
 */
/* ═══ 社区市场：添加模态框 + 上传流程 + 口令安装 ═══
   2026-09-19 新增。所有网络请求走本地后端代理（/api/market/*），
   浏览器不直连官网（CORS 边界 + 凭据不进前端 localStorage）。 */

/** 拉本地已保存的账号凭据列表（{username, savedAt}）。 */
async function fetchMarketAccounts() {
  try {
    const r = await api('/api/market/accounts');
    return r.accounts || [];
  } catch { return []; }
}

/* ═══ 本地导入：把 zip / 文件夹拖进来就装 ═══════════════════════════════════
   2026-09-21 新增。之前装东西只有两条路：市场口令、自己写代码 ——
   别人塞给你的一个 zip、你自己备份的技能文件夹，都得手工找到 skills/ 目录
   再点刷新。现在支持拖进页面直接装（或点按钮选）。

   两条取内容的路子：
     · Electron 里：拖放的 File 能反查出磁盘真实路径（webUtils.getPathForFile），
       只把路径发给后端 —— 大文件夹不用在前端读成字节。
     · 浏览器/远程打开：拿不到路径，退化为读 zip 的 base64 上传。
   落地、校验、重扫全部在后端 /api/skills/import，前端不碰文件系统。 */

/**
 * 把一个 File 变成后端能吃的入参。
 * @returns {Promise<{ paths?: string[], zipBase64?: string, zipName?: string }>}
 */
async function modulePayloadFromFile(file) {
  const bridge = window.qqaDesktop;
  if (bridge && typeof bridge.pathForFile === 'function') {
    try {
      const r = await bridge.pathForFile(file);
      if (r?.ok && r.path) return { paths: [r.path] };
    } catch { /* 反查失败（沙箱/旧版）→ 走下面的 base64 退路 */ }
  }
  // 退路：只在 zip 时可用（文件夹在浏览器里读不出目录结构，明确报出来）
  if (!/\.zip$/i.test(file.name || '')) {
    throw new Error(`「${file.name}」不是 zip 包；文件夹请在使用桌面端时直接拖进来`);
  }
  const buf = await file.arrayBuffer();
  if (buf.byteLength > 8 * 1024 * 1024) throw new Error(`「${file.name}」超过 8MB 上限`);
  let binary = '';
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return { zipBase64: btoa(binary), zipName: file.name };
}

/**
 * 导入一批 File（拖放或文件选择框来的），装完自动刷新两个页签。
 * @param {'skill'|'plugin'} kind 默认落点（真类型由包内容决定）
 * @param {FileList|File[]} files
 * @param {(text:string)=>void} [onProgress]
 */
/**
 * 导入进度提示条（2026-12-04 C5）。
 *
 * 原来 importModuleFiles 定义了 say() 阶段文案（"正在读取 1/N"），但三个调用方
 * 都没传 onProgress —— 用户导入一个大包时界面完全静止，只能干等。
 * 这里给一个常驻的右下角提示条：调用方没提供 onProgress 时兜底使用，结束时移除。
 */
function showImportProgress(text) {
  let el = document.getElementById('qa-import-progress');
  if (!el) {
    el = document.createElement('div');
    el.id = 'qa-import-progress';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:9999;max-width:340px;padding:10px 14px;'
      + 'border-radius:10px;background:var(--bg-elev,#1f2126);border:1px solid var(--line,#3a3d44);'
      + 'color:var(--fg,#e9eaec);font-size:12.5px;line-height:1.5;box-shadow:0 6px 20px rgba(0,0,0,.28)';
    document.body.appendChild(el);
  }
  el.textContent = text;
  return el;
}

function hideImportProgress() {
  document.getElementById('qa-import-progress')?.remove();
}

async function importModuleFiles(kind, files, onProgress) {
  const list = Array.from(files || []);
  if (!list.length) return null;
  // 导入前的 id 快照：后端 allocateDir 是"永不覆盖"策略（同名会装成 x_1），
  // 靠它才能在结果里说清"这次是重复安装、没有覆盖原版"（C5）。
  const before = new Set((state.skills || []).map((s) => s.id));
  const say = (t) => {
    if (typeof onProgress === 'function') { onProgress(t); return; }
    showImportProgress(t);
  };
  const installed = [];
  const errors = [];
  try {
    for (let i = 0; i < list.length; i++) {
      const file = list[i];
      say(`正在读取 ${i + 1}/${list.length}：${file.name || ''}…`);
      try {
        const payload = await modulePayloadFromFile(file);
        const r = await api('/api/skills/import', {
          method: 'POST',
          body: JSON.stringify({ kind, ...payload })
        });
        if (r?.skills) state.skills = r.skills;
        if (r?.summary) state.skillsSummary = r.summary;
        for (const it of r?.installed || []) installed.push(it);
        for (const e of r?.errors || []) errors.push(e);
      } catch (e) {
        errors.push({ source: file.name || '(未命名)', error: String(e?.message ?? e) });
      }
    }
    // 装完立刻重扫两个页签：包里可能是 plugin.json 而被归到另一页
    if (installed.length) {
      say('正在刷新列表…');
      await loadModulePage('skill', { rescan: true }).catch(() => {});
      await loadModulePage('plugin', { rescan: true }).catch(() => {});
    }
  } finally {
    if (typeof onProgress !== 'function') hideImportProgress();
  }
  return { installed, errors, before };
}

/** 导入结果的汇总文案（用于提示框）。
 *  2026-12-04（C5）：后端导入是"永不覆盖"策略（同名会装成 x_1），所以这里要把
 *  "这是重复安装、原版没被覆盖"说明白，否则用户会以为覆盖失败或凭空多出一条。
 */
function describeImportResult({ installed, errors, before }) {
  const lines = [];
  const seen = before instanceof Set ? before : null;
  const dupOf = (id) => {
    if (!seen) return '';
    const m = /^(.*)_(\d+)$/.exec(String(id || ''));
    return m && seen.has(m[1]) ? m[1] : '';
  };
  for (const it of installed || []) {
    const dup = dupOf(it.id);
    lines.push(`${it.kind === 'plugin' ? '插件' : '技能'}「${it.id}」已装好（${it.files} 个文件）`);
    if (dup) {
      lines.push(`　⚠️ 同名的「${dup}」已经装过了：本次没有覆盖它，而是并存装成了「${it.id}」。`
        + '如果不想留两份，请删掉多余的那条。');
    }
  }
  for (const e of errors || []) lines.push(`${e.source}：${e.error}`);
  return lines.join('\n');
}

/**
 * 「导入本地文件」按钮：优先走原生对话框（能选文件夹），
 * 桌面桥不可用时退回 <input type="file">。
 */
function pickAndImportModules(kind) {
  const bridge = window.qqaDesktop;
  if (bridge && typeof bridge.pickModuleFiles === 'function') {
    return pickWithDesktopBridge(kind, bridge);
  }
  // 浏览器/远程：只能选 zip（文件夹选不了，说明清楚）
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.zip,application/zip';
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', () => {
      const files = input.files;
      input.remove();
      resolve(importModuleFiles(kind, files));
    });
    // 现代浏览器没有可靠的"取消"事件，靠下一次任意点击清理掉这个隐藏 input
    window.addEventListener('pointerdown', function cleanup() {
      window.removeEventListener('pointerdown', cleanup);
      if (document.body.contains(input)) input.remove();
    });
    input.click();
  });
}

/** 原生对话框路径（Electron）：拿到的是路径数组，逐个交给后端导入。 */
async function pickWithDesktopBridge(kind, bridge) {
  const picked = await bridge.pickModuleFiles();
  if (!picked?.ok) return null;                       // 用户取消
  const installed = [];
  const errors = [];
  const before = new Set((state.skills || []).map((s) => s.id));   // C5：重复安装判定
  const paths = picked.paths || [];
  try {
    for (let i = 0; i < paths.length; i++) {
      const p = paths[i];
      const name = String(p).split(/[\\/]/).pop() || p;
      // 2026-12-04（C5）：原生对话框这条路同样要进度 —— 原来界面上什么都不显示
      showImportProgress(`正在导入 ${i + 1}/${paths.length}：${name}…`);
      try {
        const r = await api('/api/skills/import', {
          method: 'POST',
          body: JSON.stringify({ kind, paths: [p] })
        });
        if (r?.skills) state.skills = r.skills;
        if (r?.summary) state.skillsSummary = r.summary;
        for (const it of r?.installed || []) installed.push(it);
        for (const e of r?.errors || []) errors.push(e);
      } catch (e) {
        errors.push({ source: name, error: String(e?.message ?? e) });
      }
    }
  } finally {
    hideImportProgress();
  }
  if (installed.length) {
    await loadModulePage('skill', { rescan: true }).catch(() => {});
    await loadModulePage('plugin', { rescan: true }).catch(() => {});
  }
  return { installed, errors, before };
}

/**
 * 「添加技能 / 添加插件」入口模态框：三条来路。
 *
 * ⚠️（2026-10-10 r87）「看看市场」从**跳外链**改成**进应用内市场页**：
 *    此前它 window.open 官网 + 顺带弹出口令输入框 —— 用户反馈原话是
 *    「下载很难用」：到了网页不知道该装什么，回来还得复制口令再粘贴校验。
 *    现在直接 switchTab 到应用内市场页（左栏分类 / 搜索 / 筛选 / 卡片列表 /
 *    一键安装，见 16-market.js），口令安装作为次入口保留给老用户习惯。
 */
function openAddModuleModal(kind) {
  const isSkill = kind === 'skill';
  const name = isSkill ? '技能' : '插件';
  const marketTab = isSkill ? 'skillmarket' : 'pluginmarket';
  const overlay = modelModalShell({
    head: `添加${name}`,
    closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
    body: `
      <div class="hint" style="margin-bottom:12px">三种来路：从市场捞现成的、把 zip 或文件夹丢进来、或者自己造一个。<span class="muted">（也可以直接把文件拖到${name}页里，会自动装）</span></div>
      <div class="addmod-stack">
        <button class="addmod-big addmod-market" id="addmod-market">
          <span class="addmod-label">逛逛${name}市场</span>
          <span class="addmod-hover-label">${isSkill ? '一百多个技能，点一下就能装' : '一百多个插件，点一下就能装'}</span>
        </button>
        <button class="addmod-big addmod-import" id="addmod-import">
          <span class="addmod-label">导入本地文件</span>
          <span class="addmod-hover-label">zip 或文件夹</span>
        </button>
        <button class="addmod-big addmod-diy" id="addmod-diy">
          <span class="addmod-label">自己造个${name}</span>
          <span class="addmod-hover-label">我去牛逼</span>
        </button>
      </div>
      <div class="hint" style="margin-top:12px">
        有安装口令？<span class="linklike" id="addmod-code">点这里贴口令安装</span>
      </div>`,
    foot: `<button class="btn" id="addmod-cancel">算了</button>`
  });
  overlay.querySelector('#addmod-market')?.addEventListener('click', () => {
    closeModelModal(overlay);
    // 进应用内市场页（懒加载由 16-market.js 包裹的 switchTab 负责）
    try {
      if (typeof switchTab === 'function') switchTab(marketTab);
      else throw new Error('switchTab 不可用');
    } catch (e) {
      // 兜底：极端情况下（脚本未加载）退回打开官网，至少不是死路
      window.open(`https://www.kondius.cn/qq-agent/${isSkill ? 'skill-market' : 'plugin-market'}/`, '_blank', 'noopener');
    }
  });
  overlay.querySelector('#addmod-import')?.addEventListener('click', async () => {
    closeModelModal(overlay);
    const r = await pickAndImportModules(kind);
    if (!r) return;                                   // 用户取消了选择
    const text = describeImportResult(r) || '没有可导入的内容';
    showNoticeModal(r.installed?.length ? '导入完成' : '导入失败', text);
  });
  overlay.querySelector('#addmod-diy')?.addEventListener('click', () => {
    closeModelModal(overlay);
    openCreateModuleGuide(kind);
  });
  // 口令安装（保留给习惯老流程的用户）——先关当前弹窗再开，避免叠层
  overlay.querySelector('#addmod-code')?.addEventListener('click', () => {
    closeModelModal(overlay);
    setTimeout(() => openInstallCodeModal(), 420);
  });
  overlay.querySelector('#addmod-cancel')?.addEventListener('click', () => closeModelModal(overlay));
  return overlay;
}

/**
 * 把一页（技能页 / 插件页）整块变成放置区：文件拖进来即装。
 *
 * 为什么绑在整页容器上而不是卡片网格里：空列表时也要能拖（那时还没有网格），
 * 而且"随便往这页一扔就行"比"必须瞄准某个小方块"好操作得多。
 * 高亮态挂在容器上的 .module-drop-hot，离开/放下即撤。
 */
function bindModuleDropZone(kind, boxEl) {
  if (!boxEl || boxEl.dataset.dropBound === '1') return;
  boxEl.dataset.dropBound = '1';
  let depth = 0;   // dragenter/leave 会在子元素间冒泡，用计数抵消，避免闪烁

  const setHot = (on) => boxEl.classList.toggle('module-drop-hot', on);

  boxEl.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    depth++;
    setHot(true);
  });
  boxEl.addEventListener('dragover', (e) => {
    if (!e.dataTransfer) return;
    // 必须 preventDefault 才允许 drop；不带文件（拖选中的文字）不高亮
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setHot(true);
  });
  boxEl.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) setHot(false);
  });
  boxEl.addEventListener('drop', async (e) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    depth = 0;
    setHot(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (!files.length) return;
    const r = await importModuleFiles(kind, files);
    if (!r) return;
    const text = describeImportResult(r) || '没有可导入的内容';
    showNoticeModal(r.installed?.length ? '导入完成' : '导入失败', text);
  });
}

/**
 * 口令安装模态框：逐行输入口令，失焦校验；
 * 「就这些吧」批量下载解压到对应目录（类型由服务器决定）。
 */
function openInstallCodeModal() {
  // 行对象：{ rowId, code, status: 'idle'|'checking'|'ok'|'bad', entry, pending, focusAfter }
  // rowId 是稳定键（旧实现用数组下标 + code 比对，异步返回时同 code 的新行会吃到旧结果）。
  let codeRows = [];
  let rowSeq = 0;
  const overlay = modelModalShell({
    head: '口令安装',
    body: `
      <div class="hint" style="margin-bottom:10px">
        在市场页找到想要的技能/插件，点「复制口令！」，把得到的口令填进来。
        每行一个；填完一行会自动校验。输完点「就这些吧」批量安装。
        <span class="muted">（技能口令和插件口令都行 —— 类型由服务器决定，会装进各自的页签）</span>
      </div>
      <div id="ic-rows"></div>
      <div class="hint" id="ic-status" style="margin-top:10px"></div>`,
    foot: `
      <button class="btn btn-primary" id="ic-confirm">就这些吧</button>
      <button class="btn" id="ic-cancel">算了算了</button>`
  });
  const rowsBox = overlay.querySelector('#ic-rows');
  const statusBox = overlay.querySelector('#ic-status');

  const mkRow = (code = '', status = 'idle', entry = null) =>
    ({ rowId: ++rowSeq, code, status, entry, pending: null, pendingToken: null, focusAfter: false });
  const findRow = (rowId) => codeRows.find((r) => r.rowId === rowId) || null;

  const rowHtml = (r) => {
    const ord = codeRows.indexOf(r) + 1;
    const cls = r.status === 'ok' ? ' ok' : (r.status === 'bad' ? ' bad' : (r.status === 'checking' ? ' checking' : ''));
    const dim = r.status === 'ok' ? ' dim' : '';
    const badge = r.status === 'ok'
      ? `<span class="ic-check">✅</span><span class="ic-meta">${esc(r.entry?.name || '')}<span class="muted"> · ${esc(r.entry?.author || '')} · ${r.entry?.type === 'plugin' ? '插件' : '技能'}</span></span>`
      : '';
    return `<div class="ic-row${cls}${dim}" data-row-id="${r.rowId}">
        <input type="text" class="ic-input" data-row-id="${r.rowId}" value="${esc(r.code)}"
          placeholder="${r.status === 'ok' ? '已匹配' : '输入 6 位口令'}"
          autocomplete="off" spellcheck="false" ${r.status === 'ok' ? 'readonly' : ''} />
        <button class="ic-del" data-row-id="${r.rowId}" title="删除这行" aria-label="删除第 ${ord} 行">🗑</button>
        ${badge}
      </div>`;
  };

  /**
   * 只替换一行的 DOM（2026-11-16 审查修复）。
   * 旧实现每次失焦校验都 renderRows() 整表重建，多行场景下第 1 行的异步校验返回时
   * 用户已在第 2 行打字 —— 整表 innerHTML 全换让焦点掉回 body，随后又被 refocusIdx
   * 强行拽回第 1 行，字符输错行甚至丢失。现在状态变化只重绘那一行，
   * 其他行（含用户正在输入的那行）的 DOM 与焦点完全不动。
   */
  const updateRow = (rowId) => {
    const row = findRow(rowId);
    const el = rowsBox.querySelector(`.ic-row[data-row-id="${rowId}"]`);
    if (!row || !el) return;
    const holder = document.createElement('div');
    holder.innerHTML = rowHtml(row);
    const fresh = holder.firstElementChild;
    if (fresh) el.replaceWith(fresh);
  };

  /** 追加一行（只 insertAdjacentHTML，不整表重建）。 */
  const appendRow = (row) => {
    rowsBox.insertAdjacentHTML('beforeend', rowHtml(row));
  };

  /**
   * 整表重建：只在初始渲染 / 删除行时用（这两处本来就要重排）。
   * 焦点归还带守卫：重建前焦点若已不在行内（用户点到了弹窗别处），不抢。
   */
  const renderRows = (refocusRowId = null) => {
    const activeBefore = document.activeElement;
    const wasInside = !activeBefore || activeBefore === document.body || rowsBox.contains(activeBefore);
    rowsBox.innerHTML = codeRows.map(rowHtml).join('');
    if (refocusRowId == null || !wasInside) return;
    // 重建后焦点若已被用户点到别处（新输入框 / 弹窗按钮），就别拽回来
    if (document.activeElement !== document.body) return;
    let target = rowsBox.querySelector(`.ic-input[data-row-id="${refocusRowId}"]`);
    if (!target || target.readOnly) {
      target = Array.from(rowsBox.querySelectorAll('.ic-input')).find((el) => !el.readOnly);
    }
    try { target?.focus({ preventScroll: true }); } catch { /* ignore */ }
  };

  /**
   * 校验一行口令。
   * 返回的 Promise 挂在 row.pending 上 ——「就这些吧」批量安装前会 await 所有 pending：
   * 用户填完口令立刻点确认时，blur 触发的校验还没返回，只读缓存状态会误判成
   * "还没有成功对接的口令"（2026-11-16 审查修复）。
   */
  const checkRow = (rowId, code) => {
    const row = findRow(rowId);
    if (!row) return Promise.resolve();
    row.code = code;
    row.status = 'checking';
    row.entry = null;
    updateRow(rowId);
    // 本次校验的令牌：同一行可能被连续校验两次（改了口令 / 又失焦一次），
    // 先回来的那次不能把后一次的 pending 清掉，否则「就这些吧」会漏等。
    const token = {};
    const task = (async () => {
      try {
        const r = await api('/api/market/verify', { method: 'POST', body: JSON.stringify({ codes: [code] }), timeoutMs: 20000 });
        const hit = (r.results || [])[0];
        const cur = findRow(rowId);
        if (!cur || cur.code !== code) return;   // 期间被删/改过，丢弃结果
        if (hit?.ok) {
          cur.status = 'ok';
          cur.entry = hit;
          // 失焦且有内容 → 下一行出现（只在没有空行时追加，且只追加、不整表重建）
          if (!codeRows.some((x) => !x.code)) {
            const nr = mkRow();
            codeRows.push(nr);
            appendRow(nr);
          }
        } else {
          cur.status = 'bad';
          cur.entry = null;
        }
      } catch (e) {
        const cur = findRow(rowId);
        if (cur && cur.code === code) { cur.status = 'bad'; cur.entry = null; }
        statusBox.textContent = `校验失败：${e?.message || e}`;
      } finally {
        const cur = findRow(rowId);
        if (cur && cur.pendingToken === token) { cur.pending = null; cur.pendingToken = null; }
        // ⚠️ 用户可能已经回到这一行继续改字：此时它的 DOM 里装着焦点，
        //    重绘会把输入框连同光标一起换掉（字符丢失）。正在编辑就跳过重绘，
        //    下次失焦时自然会按最新状态重画。
        const el = rowsBox.querySelector(`.ic-row[data-row-id="${rowId}"]`);
        const editing = !!el && el.contains(document.activeElement);
        if (!editing) updateRow(rowId);
        // Enter 触发的校验：这一行变只读后焦点已无处可去，交给下一个可编辑行，
        // 这样"粘贴 → 回车 → 粘贴"能连着走。用户自己点到别处时不抢焦点。
        if (cur && cur.focusAfter) {
          cur.focusAfter = false;
          if (document.activeElement === document.body) {
            const next = Array.from(rowsBox.querySelectorAll('.ic-input')).find((e2) => !e2.readOnly);
            try { next?.focus({ preventScroll: true }); } catch { /* ignore */ }
          }
        }
      }
    })();
    row.pendingToken = token;
    row.pending = task;
    return task;
  };

  // ── 事件全部走 #ic-rows 上的委托（一次性绑定，行被替换后无需重绑）──
  // 用 focusout 而不是 blur：blur 不冒泡，focusout 会冒泡到容器。
  rowsBox.addEventListener('focusout', (e) => {
    const inp = e.target.closest?.('.ic-input');
    if (!inp || !inp.isConnected) return;
    const rowId = Number(inp.dataset.rowId);
    const row = findRow(rowId);
    if (!row) return;
    const code = String(inp.value || '').trim().toUpperCase();
    if (!code) return;
    if (row.code === code && (row.status === 'ok' || row.status === 'checking')) return;
    checkRow(rowId, code);
  });

  // Enter 直接当"填完了"：旧实现压根没绑 Enter，粘贴完敲回车什么都不发生。
  rowsBox.addEventListener('keydown', (e) => {
    // 中文输入法用 Enter 选候选词时不要当作"填完了"（会 blur、打断组字）
    if (e.key !== 'Enter' || e.isComposing) return;
    const inp = e.target.closest?.('.ic-input');
    if (!inp) return;
    e.preventDefault();   // 别让回车冒泡成"提交/关闭弹窗"
    const row = findRow(Number(inp.dataset.rowId));
    if (row) row.focusAfter = true;   // 校验完成后把焦点交给下一个可编辑行
    inp.blur();                       // 沿用失焦校验这一条路径，不另写一套
  });

  rowsBox.addEventListener('click', (e) => {
    const del = e.target.closest?.('.ic-del');
    if (!del) return;
    const i = codeRows.findIndex((r) => r.rowId === Number(del.dataset.rowId));
    if (i < 0) return;
    codeRows.splice(i, 1);
    if (!codeRows.length) codeRows.push(mkRow());
    // 焦点归还到落在同一位置的那一行（该行若已只读，内部顺延到第一个可编辑行）
    const next = codeRows[Math.min(i, codeRows.length - 1)];
    renderRows(next ? next.rowId : null);
  });

  codeRows.push(mkRow());
  renderRows();

  let installAbort = null;
  const closeInstall = () => {
    try { installAbort?.abort(new Error('窗口已关闭')); } catch { /* ignore */ }
    closeModelModal(overlay);
  };
  overlay.querySelector('#ic-cancel')?.addEventListener('click', closeInstall);
  // × / Esc / 遮罩关闭也走同一条取消路径（closeModelModal 会调用 __onClose）。
  overlay.__onClose = () => {
    try { installAbort?.abort(new Error('窗口已关闭')); } catch { /* ignore */ }
  };
  // 2026-11-11（操作逻辑审查 P1-4）：装完不再 1.2 秒自动关窗 —— 见下方收尾处。
  let icFinished = false;
  overlay.querySelector('#ic-confirm')?.addEventListener('click', async () => {
    const btn = overlay.querySelector('#ic-confirm');
    // 装完后再点这颗钮 = 关闭。否则会拿着同一批口令再跑一遍安装（又下一份、又建草稿）。
    if (icFinished) { closeModelModal(overlay); return; }
    // 先把还在「校验中」的行等完：用户填完口令马上点确认时，mousedown 触发的 blur
    // 刚发出校验请求、还没回来，此时只读缓存会误判成"还没有成功对接的口令"。
    // pending 就是校验 Promise（见 checkRow），等它 settle 后再判断。
    const pendings = codeRows.filter((r) => r.pending).map((r) => r.pending);
    if (pendings.length) {
      btn.disabled = true;
      statusBox.textContent = '正在校验口令…';
      await Promise.all(pendings.map((p) => Promise.resolve(p).catch(() => {})));
      btn.disabled = false;
      // 校验期间用户可能已关窗：不再继续批量安装。
      if (overlay._closingDone || !overlay.isConnected) return;
    }
    // 2026-11-25 修（P2）：同一口令填两行会重复下载；先按 code 去重。
    const ready = [];
    {
      const seenCodes = new Set();
      for (const r of codeRows) {
        if (r.status !== 'ok' || !r.entry) continue;
        const code = String(r.code || '');
        if (!code || seenCodes.has(code)) continue;
        seenCodes.add(code);
        ready.push(r);
      }
    }
    if (!ready.length) {
      statusBox.textContent = '还没有成功对接的口令（先把口令填对，等它变绿带 ✅）。';
      return;
    }
    btn.disabled = true;
    let installed = 0;
    let staged = 0;
    let aborted = false;
    let firstStaged = '';   // 批量里第一个进了暂存区的草稿 —— 装完直接送它去适配
    const notes = [];
    const installAc = new AbortController();
    installAbort = installAc;
    for (const r of ready) {
      // 2026-11-23 修（P2）：关窗（×/Esc/取消确认丢弃）后不要继续往下装 ——
      //   旧实现会把剩余包静默下载进暂存区，界面却已经没了。
      if (overlay._closingDone || !overlay.isConnected || installAc.signal.aborted) { aborted = true; break; }
      // 2026-11-25 修（P2）：批量开始后用户仍可能点行内 🗑 删除。原实现用循环前的
      //   快照继续装，已删除的口令照样下载/建草稿。每轮复查该行是否还在。
      const live = findRow(r.rowId);
      if (!live || live.status !== 'ok' || !live.entry) {
        notes.push(`${r.entry?.name || r.code} 已跳过（该行已被删除或失效）`);
        continue;
      }
      statusBox.textContent = `正在下载 ${installed + staged + 1}/${ready.length}：${r.entry?.name || r.code}…`;
      try {
        const res = await api('/api/market/install', {
          method: 'POST',
          body: JSON.stringify({ code: r.code, entry: r.entry }),
          // 与单条安装路径（16-market.js）一致：大包下载可能到分钟级
          timeoutMs: 120000,
          signal: installAc.signal
        });
        // 2026-11-22 修（P2）：`{ok:false}` 不能被计成 installed++（后端拒绝时仍是 200）。
        if (res && res.ok === false) {
          notes.push(`${r.entry?.name || r.code} 安装失败：${res.error || '包被拒绝'}`);
          continue;
        }
        // 2026-10-22：下载 ≠ 安装。包先进锻造台暂存区并过闸，等人工确认才落盘。
        if (res?.pending) {
          staged++;
          if (!firstStaged) firstStaged = res.draftId || '';
          const g = res.gate || {};
          notes.push(`${res.name || r.entry?.name || r.code} 已下载到锻造台（${g.ok ? '闸门通过' : `闸门阻断 ${g.blocking || 0} 项`}），待你确认`);
          continue;
        }
        installed++;
        // 兼容性回执（2026-10-19）：后端落地后已真实加载过，把结果分档写进notes
        // —— 加载失败的包不再伪装成纯粹的"已安装"。
        const k = res.kind === 'plugin' ? '插件' : '技能';
        const ld = res?.load;
        if (ld && ld.ok === false) {
          notes.push(`${k} ${res.id} 安装后加载失败：${ld.error || '原因未知'}`);
        } else if (ld && ld.ok) {
          notes.push(`${k} ${res.id} 已安装${ld.active ? '并生效' : (ld.enabled ? '（已加载）' : '（当前为关闭状态）')}`);
        } else {
          notes.push(`${k} ${res.id} 已安装`);
        }
      } catch (e) {
        if (installAc.signal.aborted) { aborted = true; break; }
        notes.push(`${r.entry?.name || r.code} 安装失败：${e?.message || e}`);
      }
    }
    installAbort = null;
    if (aborted) {
      // 用户已关窗：不再推动界面（节点已移除），也不再刷新页面。
      if (overlay.isConnected) {
        statusBox.textContent = `已中止（窗口已关闭）：已安装 ${installed} 个，待确认 ${staged} 个，剩余未处理。`
          + (notes.length ? `\n${notes.join('；')}` : '');
      }
      return;
    }
    statusBox.textContent = (installed || staged)
      ? `处理完成：已安装 ${installed} 个，待你确认 ${staged} 个。${notes.join('；')}`
        + (staged ? '　→ 待确认的包都在暂存区，点下面的「去锻造台确认安装」继续。' : '')
      : `全部失败。${notes.join('；')}`;
    // 2026-11-25 审修（P2）：按钮重新启用原先放在两次 await 之前，而 icFinished
    // 闸门在 await 之后才置位 —— 中间窗口二次点击会重入整批安装（重复下载+重复
    // 暂存）。现在统一挪到所有 await 之后，并与 icFinished 同处一段，消除窗口。
    if (installed) {
      // 刷新两个页签（安装的类型可能在另一页）
      await loadModulePage('skill', { rescan: true }).catch(() => {});
      await loadModulePage('plugin', { rescan: true }).catch(() => {});
    }
    // 不自动关窗（2026-11-11，审查 P1-4）：结果清单里带着每个包的成功/失败原因，
    // 原来 1.2 秒后连弹窗一起关掉，用户想确认"到底哪个失败了、为什么"已无处可查。
    // 2026-11-25：收尾对所有结果生效，避免"全部失败"路径按钮永久禁用或再次重入。
    icFinished = true;
    btn.disabled = false;
    btn.textContent = '关闭';
    btn.classList.remove('btn-primary');
    if (installed || staged) {
      if (firstStaged) {
        const go = document.createElement('button');
        go.className = 'btn btn-primary';
        go.textContent = staged > 1 ? `去锻造台确认（还有 ${staged} 个在暂存区）` : '去锻造台确认安装';
        go.addEventListener('click', () => {
          closeModelModal(overlay);
          if (typeof forgeOpenAndAdapt === 'function') {
            forgeOpenAndAdapt(firstStaged).catch((err) => {
              // 弹窗已关，用市场页的轻提示兜底 —— 不能像原来那样空 catch 什么都不发生
              if (typeof marketToast === 'function') {
                marketToast(`没能自动打开锻造台（${err?.message || err}）。包已下载，可到「工具 → 自检 → 自创扩展」查看`, 'warn');
              }
            });
          }
        });
        btn.parentNode?.insertBefore(go, btn);
      }
    }
  });
  return overlay;
}

/**
 * 上传流程模态框（点卡片 ⬆ 钮进入）：
 *   第一步：无凭据 → 登录/注册；第二步：有凭据 → 列表选择；
 *   第三步：填展示名/简介 → 后端确认 id → 打包上传 → 待审核提示。
 */
async function openMarketUploadModal(kind, moduleId) {
  const isSkill = kind === 'skill';
  const name = isSkill ? '技能' : '插件';
  const s = (state.skills || []).find((x) => x.id === moduleId);
  const displayName0 = s?.name || moduleId;
  const desc0 = s?.description || '';

  const overlay = modelModalShell({
    head: `上传${name}到市场：${moduleId}`,
    closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
    body: `<div class="hint">正在读取本地账号…</div>`,
    foot: ''
  });
  const setBody = (html, foot = '') => {
    overlay.querySelector('.model-modal-body').innerHTML = html;
    const footBox = overlay.querySelector('.model-modal-foot');
    if (footBox) footBox.innerHTML = foot;
  };

  // ── 第一步：登录/注册（无凭据时） ──
  const renderLoginStep = (mode = 'login') => {
    const isLogin = mode === 'login';
    setBody(`
      <div class="hint" style="margin-bottom:10px">
        本机还没有 QQ Agent 账号凭据。上传${name}需要先登录（登录一次后会记住，以后不用再登）。
      </div>
      <div class="field"><label>登录 ID${isLogin ? '' : '（3~24 位，字母/数字/下划线）'}</label>
        <input type="text" id="mu-username" autocomplete="username" placeholder="如 kondius" /></div>
      ${isLogin ? '' : `
      <div class="field"><label>展示用户名（市场里显示的名字）</label>
        <input type="text" id="mu-displayname" maxlength="24" placeholder="如 康仔" /></div>`}
      <div class="field"><label>${isLogin ? '密码' : '设置密码（6~72 位）'}</label>
        <input type="password" id="mu-password" autocomplete="current-password" /></div>
      ${isLogin ? '' : `
      <div class="field"><label>确认密码</label>
        <input type="password" id="mu-password2" autocomplete="new-password" /></div>`}
      <div class="hint" id="mu-login-msg" style="min-height:18px"></div>
      <div class="hint" style="margin-top:6px">
        没有账号？<a href="https://www.kondius.cn/qq-agent/skill-market/" target="_blank" rel="noopener">前往官网注册</a>，
        或直接<span class="link" id="mu-switch-mode">${isLogin ? '在这里注册' : '在这里登录'}</span>。
      </div>`,
      `<button class="btn btn-primary" id="mu-login-go">${isLogin ? '登录' : '注册并登录'}</button>
       <button class="btn" id="mu-login-cancel">取消</button>`);
    const doLogin = async () => {
      // 2026-11-19 修（第三轮 P3）：按钮 disabled 后，密码框 Enter 路径原来
      // 不检查 —— 请求在途时连按 Enter 可触发并发登录请求。与 go.disabled
      // 的防连点口径对齐。
      const goBtn = overlay.querySelector('#mu-login-go');
      if (goBtn?.disabled) return;
      const loginIdInput = overlay.querySelector('#mu-username');
      const displayInput = overlay.querySelector('#mu-displayname');
      const passwordInput = overlay.querySelector('#mu-password');
      const password2Input = overlay.querySelector('#mu-password2');
      const loginId = loginIdInput?.value.trim() || '';
      const displayName = displayInput?.value.trim() || '';
      const password = passwordInput?.value || '';
      const password2 = password2Input?.value || '';
      const msg = overlay.querySelector('#mu-login-msg');
      if (!loginId || !password) {
        // 2026-12-10 复核：错误只留字段级提示，状态行清空，避免同一条错误出现两遍。
        msg.textContent = '';
        qaFieldError(!loginId ? loginIdInput : passwordInput, '登录 ID 和密码都要填，请补齐后再继续');
        return;
      }
      if (!isLogin) {
        if (!displayName) {
          msg.textContent = '';
          qaFieldError(displayInput, '展示用户名不能为空，请填写后再注册');
          return;
        }
        if (password !== password2) {
          msg.textContent = '';
          qaFieldError(password2Input, '两次输入的密码不一致，请重新输入确认密码');
          return;
        }
      }
      const go = overlay.querySelector('#mu-login-go');
      go.disabled = true;
      msg.textContent = isLogin ? '正在登录…' : '正在注册…';
      try {
        const payload = isLogin
          ? { loginId, password, mode: 'login' }
          : { loginId, displayName, password, mode: 'register' };
        await api('/api/market/login', { method: 'POST', body: JSON.stringify(payload) });
        msg.textContent = isLogin ? '登录成功' : '注册成功';
        await renderAccountPick();   // 进入第二步
      } catch (e) {
        msg.textContent = `${e?.message || e}`;
        go.disabled = false;
      }
    };
    overlay.querySelector('#mu-login-go')?.addEventListener('click', doLogin);
    overlay.querySelector('#mu-password')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && isLogin) doLogin();
    });
    overlay.querySelector('#mu-password2')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) doLogin();
    });
    overlay.querySelector('#mu-login-cancel')?.addEventListener('click', () => closeModelModal(overlay));
    overlay.querySelector('#mu-switch-mode')?.addEventListener('click', () => renderLoginStep(isLogin ? 'register' : 'login'));
  };

  // ── 第二步：选择账号 ──
  const renderAccountPick = async () => {
    const accounts = await fetchMarketAccounts();
    if (!accounts.length) { renderLoginStep(); return; }
    setBody(`
      <div class="hint" style="margin-bottom:10px">本机保存了这些账号，用哪个上传？</div>
      ${accounts.map((a) => `
        <button class="account-pick" data-username="${esc(a.username)}">
          <span class="ap-name">${esc(a.username)}</span>
          <span class="muted">保存于 ${fmtTime(a.savedAt)}</span>
        </button>`).join('')}
      <div class="hint" style="margin-top:8px">
        <span class="link" id="mu-use-other">使用其它账号密码登录（新增一个）</span>
        ${accounts.length > 1 ? ' · ' : ''}
        <span class="link" id="mu-remove-one" style="${accounts.length > 1 ? '' : 'display:none'}">移除一个保存的账号</span>
      </div>`);
    overlay.querySelectorAll('.account-pick').forEach((btn) => {
      btn.addEventListener('click', () => renderPublishStep(btn.dataset.username));
    });
    overlay.querySelector('#mu-use-other')?.addEventListener('click', () => renderLoginStep());
    overlay.querySelector('#mu-remove-one')?.addEventListener('click', async () => {
      const accounts2 = await fetchMarketAccounts();
      if (accounts2.length <= 1) return;
      const who = await qaSelect({ title: '移除账号', message: '要移除哪个账号？', options: accounts2.map((a) => a.username) });
      if (!who) return;
      const target = who;
      if (!accounts2.some((a) => a.username === target)) { qaAlert('没找到这个账号'); return; }
      await api('/api/market/logout', { method: 'POST', body: JSON.stringify({ username: target }) });
      await renderAccountPick();
    });
  };

  // ── 第三步：填信息 + 确认上传 ──
  const renderPublishStep = (accountUsername) => {
    setBody(`
      <div class="hint" style="margin-bottom:10px">
        以 <b>${esc(accountUsername)}</b> 的名义上传 <b>${esc(moduleId)}</b>。如果市场上已存在同 id 的条目，上传会被拒绝（换一个 id 再试）。
      </div>
      <div class="field"><label>展示名</label>
        <input type="text" id="mu-name" value="${esc(displayName0)}" maxlength="60" /></div>
      <div class="field field--wide"><label>简介</label>
        <textarea id="mu-desc" rows="3" maxlength="500">${esc(desc0)}</textarea></div>
      <div class="hint" id="mu-pub-msg" style="min-height:18px"></div>
      <div class="hint" style="margin-top:6px">
        ⚠️ 打包上传的是 <code>${isSkill ? 'skills' : 'plugins'}/${esc(moduleId)}/</code> 整个目录。
        请先确认里面没有 API Key、Cookie 等私密信息 —— 审核通过后所有人都能下载。
      </div>`,
      `<button class="btn btn-primary" id="mu-pub-go">打包上传</button>
       <button class="btn" id="mu-pub-cancel">取消</button>`);
    overlay.querySelector('#mu-pub-cancel')?.addEventListener('click', () => closeModelModal(overlay));
    overlay.querySelector('#mu-pub-go')?.addEventListener('click', async () => {
      const go = overlay.querySelector('#mu-pub-go');
      const msg = overlay.querySelector('#mu-pub-msg');
      const nameInput = overlay.querySelector('#mu-name');
      const displayName = nameInput?.value.trim() || '';
      const description = overlay.querySelector('#mu-desc')?.value.trim() || '';
      if (!displayName) {
        msg.textContent = '';
        qaFieldError(nameInput, '展示名不能为空，请填写后再打包上传');
        return;
      }
      go.disabled = true;
      // ── 人机验证（2026-10-17）：kondius.cn 发布端点强制校验 captchaVerifyParam
      //    （登录后仍要验），缺失一律 403「请先完成人机验证」。
      msg.textContent = '请完成人机验证…';
      let captchaVerifyParam;
      try {
        captchaVerifyParam = await window.__qqaCaptcha.verify();
      } catch (e) {
        msg.textContent = `人机验证未通过：${e?.message || e}`;
        go.disabled = false;
        return;
      }
      // 弹窗可能在验证码等待期间被取消/关闭（captcha 要先拉脚本，能等好几秒）。
      // 此时不该继续静默上传：用户已经反悔了，上传成功也只会写进已移除的 DOM，
      // 界面上没有任何提示（2026-11-20 修 P2）。
      if (overlay._closingDone || !overlay.isConnected) return;
      msg.textContent = '正在打包并上传…';
      // 2026-11-25 修（P2）：上传阶段关窗/取消要真正中止请求。原实现只在
      //   验证码阶段后判一次活，上传成功后仍会 setBody 到已移除的节点 ——
      //   用户以为取消了，实际包已进入待审核。
      const pubAc = new AbortController();
      overlay.__onClose = () => { try { pubAc.abort(new Error('窗口已关闭')); } catch { /* ignore */ } };
      try {
        await api('/api/market/publish', {
          method: 'POST',
          body: JSON.stringify({ kind, id: moduleId, displayName, description, accountUsername, captchaVerifyParam }),
          signal: pubAc.signal
        });
        if (pubAc.signal.aborted || overlay._closingDone || !overlay.isConnected) return;
        setBody(`
          <div class="hint" style="margin:8px 0">
            ✅ 上传完成！<b>${esc(moduleId)}</b> 已进入<b>待审核</b>状态 ——
            审核通过后才会出现在市场，并生成「复制口令！」按钮。
          </div>
          <div class="hint">可以关闭这个窗口，或去 <a href="https://www.kondius.cn/qq-agent/skill-market/" target="_blank" rel="noopener">市场页面</a> 看看进展。</div>`,
          `<button class="btn" id="mu-done">知道了</button>`);
        overlay.querySelector('#mu-done')?.addEventListener('click', () => closeModelModal(overlay));
      } catch (e) {
        if (pubAc.signal.aborted || overlay._closingDone || !overlay.isConnected) return;
        // 409（id 重复）等服务端错误直接显示人话文案
        msg.textContent = `${e?.message || e}`;
        go.disabled = false;
      } finally {
        overlay.__onClose = null;
      }
    });
  };

  // 入口分流
  const accounts = await fetchMarketAccounts();
  if (accounts.length) await renderAccountPick();
  else renderLoginStep();
  return overlay;
}

/**
 * 「自己造个技能/插件」引导（2026-09-19 零门槛版）。
 *
 * 面向完全非技术人员：没有命令行、不用找文件夹、不用懂"放进目录"。
 * 全部工作交给一段**复制出去的提示词**：用户把它粘进任意 AI 桌面工具
 * （ZCode / WorkBuddy / Qoder / DeepSeek Harness…），AI 会自己——
 *   ① 找到项目里的开发文档并读懂
 *   ② 通过提问确认用户想要什么、并判定该做成技能还是插件（多数人分不清）
 *   ③ 按文档规范生成 skill.json/plugin.json + index.js
 *   ④ 直接把文件写进 skills/<id>/ 或 plugins/<id>/（热重载自动生效）
 *
 * 提示词里写死了"三步自检"（类型判定 → 文档路径 → 落盘位置），
 * 用户不需要理解其中任何一个术语。
 */
/**
 * 从 /api/status 的 dataDir 推导项目根目录。
 * dataDir 形如 <根>/data 或 <根>/data-2（第二实例）——去掉末尾的 data 段。
 * 拿不到（status 未加载等）返回空串，提示词里走"询问用户"兜底。
 */
function detectProjectRoot() {
  const dir = String(state.status?.dataDir || '');
  if (!dir) return '';
  const norm = dir.replace(/[\\/]+$/, '');
  const m = /[\\/]data(-\d+)?$/i.exec(norm);
  return m ? norm.slice(0, m.index) : norm;
}

function buildModuleCreationPrompt(kind) {
  const isSkill = kind === 'skill';
  // 引导 AI 从"用户点的是技能页还是插件页"出发，但**允许 AI 推翻**——
  // 用户多数分不清两型，点错入口是常态；判定权交给读完了文档的 AI。
  const entryHint = isSkill
    ? '用户是从「技能」页点进来的（他大概率想要一个技能，但也可能点错了，需要你判定）'
    : '用户是从「插件」页点进来的（他大概率想要一个插件，但也可能点错了，需要你判定）';
  // 项目根：拿到了就直接给 AI 绝对路径（省掉 AI 全盘摸索）；拿不到就让 AI 问。
  const root = detectProjectRoot();
  const locateBlock = root
    ? `这个项目就安装在我电脑的这个文件夹里（直接用，不用再找）：
${root}
文档在它下面的 doc/extend_development/ 里，技能/插件目录分别是它下面的 skills/ 和 plugins/。`
    : `先问我一句"QQ Agent 装在哪个文件夹"（我不知道的话，就找桌面或开始菜单里的「QQ Agent」快捷方式 → 右键 → 打开文件所在位置）。拿到项目文件夹后再继续。`;
  return `我电脑上有一个叫「QQ Agent」的 QQ 机器人项目，我想给它加一个新功能，但我不会写代码。请你帮我从头到尾做完，包括把文件放到位。下面是给你的完整工作说明：

【第零步：定位项目】
${locateBlock}

【第一步：先读懂文档】
读取项目里 doc/extend_development/ 目录下的这些文档：
- skill-development.md（技能开发规范）
- plugin-development.md（插件开发规范）
- skill-reference.md（API 完整参考，必读）
- 如果要操作 QQ 本身（查群成员、发戳一戳、取图等），还要读 onebot-capabilities.md
先读完再动手。文档里写全了格式要求、API 用法和常见的坑，不按文档做的产物会静默失效（不报错、就是没反应）。

【第二步：搞清楚我要什么】
${entryHint}。
"技能"和"插件"是两种不同的东西（文档第 0 节有判定方法），大多数人分不清，所以：
- 先问清楚我想要这个功能做什么、什么时候触发、要不要机器人"动脑子"判断；
- 然后按文档的判定方法决定做成技能（skills/ 目录）还是插件（plugins/ 目录），并告诉我你的判定和理由；
- 我说不上来的时候，用文档里的"三问判断法"引导我。

【第三步：生成并落盘】
确定类型后：
1. 按对应文档的规范，生成完整可运行的文件（技能是 skills/<id>/skill.json + index.js，插件是 plugins/<id>/plugin.json + index.js）；
2. <id> 用一个简短的小写英文标识（如 my-weather），不要用中文；
3. 把文件直接写到项目对应的目录里去（技能 → skills/<id>/，插件 → plugins/<id>/）。这个项目开着热重载，文件落盘后会自动加载，不需要我重启或刷新；
4. 写完后告诉我：生成了什么、放在哪、回到 QQ Agent 的「技能」或「插件」页签应该看到什么。

【如果出了问题】
生成后如果 QQ Agent 控制台的技能/插件页显示加载失败，把页面上显示的错误原因原样发给我，我来贴给你修（文档里有常见失败对照表）。

现在开始：先简短地问我"你想让机器人学会什么"，然后按上面的流程走完全程。不要让我做任何技术操作。`;
}

function openCreateModuleGuide(kind) {
  const isSkill = kind === 'skill';
  const name = isSkill ? '技能' : '插件';
  const prompt = buildModuleCreationPrompt(kind);
  const overlay = modelModalShell({
    head: `自己造个${name}`,
    body: `
      <div class="hint" style="margin-bottom:12px">
        不会写代码？没问题。把下面这段提示词复制出来，粘贴到<b>任何</b>一个 AI 桌面工具里
        （ZCode、WorkBuddy、Qoder、DeepSeek Harness 之类的都行），
        然后告诉它你想要什么功能——它会问清楚需求、读文档、把做好的${name}直接放进项目里，
        你回到这个页面点「刷新」就能看到。<b>全程不需要你碰任何文件夹。</b>
      </div>
      <pre class="guide-code" id="cmg-prompt" style="max-height:220px;overflow:auto;user-select:all;white-space:pre-wrap;word-break:break-all">${esc(prompt)}</pre>
      <div class="hint" id="cmg-copied" style="min-height:18px;color:var(--green)"></div>`,
    foot: `<button class="btn btn-primary" id="cmg-copy">📋 一键复制提示词</button>
           <button class="btn" id="cmg-close">关闭</button>`
  });
  overlay.querySelector('#cmg-copy')?.addEventListener('click', async () => {
    // clipboard API 在 Electron 里稳；失败回落到选中文本让用户 Ctrl+C
    let ok = false;
    try {
      await navigator.clipboard.writeText(prompt);
      ok = true;
    } catch {
      const pre = overlay.querySelector('#cmg-prompt');
      if (pre) {
        const range = document.createRange();
        range.selectNodeContents(pre);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        ok = document.execCommand?.('copy') || false;
      }
    }
    const tip = overlay.querySelector('#cmg-copied');
    if (tip) tip.textContent = ok
      ? '✅ 已复制！现在打开你的 AI 工具（ZCode / WorkBuddy / Qoder…）直接粘贴发送。'
      : '复制失败——请手动选中上方文本框里的全部内容按 Ctrl+C 复制。';
  });
  overlay.querySelector('#cmg-close')?.addEventListener('click', () => closeModelModal(overlay));
}
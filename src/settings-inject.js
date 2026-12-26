'use strict'
/**
 * 把「快捷键」标签页注入网页自己的设置界面。
 *
 * 为什么这么做（而不是弹独立窗口、也不做 CRX）：
 *  - 你要的是像官方客户端那样，设置里有「快捷键」这一栏，全程一个窗口。
 *  - 网页设置页的标签是纯 JS 状态切换（.cmd-anchor-link 没有 href），
 *    所以我们追加一个同名结构的标签 + 一个内容面板，并在点击时接管显示。
 *  - 不需要 CRX：这个应用的内核是我们自己的，几十行注入就够，比打包扩展轻得多。
 *
 * 抗重渲染策略：
 *  - React 会重建设置页 DOM，所以我们用 MutationObserver 监听，
 *    一旦发现设置页出现了但我们的标签不在，就重新注入（幂等）。
 *  - 所有注入元素都打 data-nmw 标记，便于识别与去重。
 */

const INJECT_VERSION = 22
const INJECTED_FLAG = '__nmwShortcutTabInstalledV' + INJECT_VERSION

/** 页面内执行的注入脚本（字符串，通过 executeJavaScript 注入） */
const SCRIPT = `(() => {
  if (window.${INJECTED_FLAG}) {
    // 已注入过：确保标签还在（React 可能把它删了）
    if (!document.querySelector('.nmw-shortcut-tab')) {
      window.${INJECTED_FLAG} = false;
    } else {
      return 'already';
    }
  }
  window.${INJECTED_FLAG} = true;

  const TAB_TEXT = '快捷键';
  const PANEL_CLS = 'nmw-shortcut-panel';
  const TAB_CLS = 'nmw-shortcut-tab';

  /* ---------- 复刻官方标签样式 ---------- */

  /**
   * 红绿灯留白：窗口用 titleBarStyle:'hiddenInset'，红绿灯浮在内容左上角。
   * 网页顶部栏本身有 padding-left:40px，但侧栏 logo 在 left=34，会被红绿灯压住。
   * 这里把顶部栏与侧栏首项一起右移，给红绿灯（约 78px 宽）腾出空间。
   * 隐藏原生标题栏后，还要用 app-region 明确标出可拖动区域；
   * 搜索、按钮、链接等交互元素必须排除，否则收不到鼠标事件。
   */
  const TITLEBAR_STYLE_ID = 'nmw-titlebar-style';
  function ensureTitleBarStyle() {
    if (document.getElementById(TITLEBAR_STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = TITLEBAR_STYLE_ID;
    // 只移动 logo，不改变顶部栏尺寸和布局
    st.textContent = [
      '.Container_c1fll2um{position:relative;top:15px;}',
      /* 主界面顶栏、侧栏顶部和播放页顶部的空白处负责拖动窗口 */
      '#page_pc_main_nav,',
      '#contentContainer > :first-child,',
      '.page-header.draggable,',
      '.drag-header.draggable,',
      '.m-top{-webkit-app-region:drag;app-region:drag;}',
      /* 顶栏内的交互区域排除在拖拽区外 */
      '#page_pc_main_nav button,',
      '#page_pc_main_nav a,',
      '#page_pc_main_nav input,',
      '#page_pc_main_nav textarea,',
      '#page_pc_main_nav select,',
      '#page_pc_main_nav label,',
      '#page_pc_main_nav [role="button"],',
      '#page_pc_main_nav [tabindex],',
      '#page_pc_main_nav .cmd-icon,',
      '#page_pc_main_nav .cmd-badge,',
      '#page_pc_main_nav .cmd-button,',
      '#page_pc_main_nav .cmd-input-wrapper,',
      '#page_pc_main_nav div:has(> .cmd-icon),',
      '#contentContainer > :first-child #topArea,',
      '.page-header.draggable button,',
      '.page-header.draggable a,',
      '.page-header.draggable [tabindex],',
      '.page-header.draggable .cmd-button,',
      '.page-header.draggable .cmd-icon,',
      '.m-top a,',
      '.m-top button,',
      '.m-top input,',
      '.m-top label,',
      '.m-top .srchbg,',
      '.m-top .m-tophead{-webkit-app-region:no-drag;app-region:no-drag;}',
    ].join('');
    document.head.append(st);
  }

  const STYLE_ID = 'nmw-shortcut-style';
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    // 完全复用官方 .cmd-anchor-link-title 的字号/行高/颜色，
    // 这里只补两条：① 我们的节也要有灰色分隔线 ② 激活态与官方一致
    st.textContent = [
      /* 与官方 SECTION 一致的灰线（官方 = border-bottom 1px rgba(40,50,72,.06)） */
      '.nmw-shortcut-panel{border-bottom:1px solid rgba(40,50,72,.06);}',
      /* 官方激活态自带的红线由 .cmd-anchor-link-title-active::after 提供，
         我们复用同名 class，所以无需自定义 */
    ].join('');
    document.head.append(st);
  }

  /* ---------- 播放节：PAC 代理设置 ---------- */

  const PAC_ROW_ID = 'nmw-pac-row';

  /** 找「播放」这一节的内容容器 */
  const findPlaySection = () => {
    const h = [...document.querySelectorAll('h3')]
      .find(e => (e.textContent || '').trim() === '播放');
    if (!h) return null;
    const sec = h.closest('section') || h.parentElement;
    return sec && sec.children.length > 1 ? sec.children[1] : null;
  };

  /**
   * 把 PAC 输入项插到「播放」节末尾。
   * 复用官方的 item / H4.option / list-item 结构，视觉自动一致。
   */
  async function injectPacRow() {
    const playContent = findPlaySection();
    if (!playContent) return false;
    if (document.getElementById(PAC_ROW_ID)) return true;

    const item = document.createElement('section');
    item.id = PAC_ROW_ID;
    item.className = 'item list';
    item.setAttribute('data-nmw', '1');

    const label = document.createElement('h4');
    label.textContent = 'PAC 代理';
    item.append(label);

    // 输入行：输入框 + 保存按钮同一行，提示单独一行，避免被挤成竖排
    const rowWrap = document.createElement('span');
    rowWrap.className = 'list-item';
    rowWrap.style.cssText = 'display:flex;align-items:center;gap:10px;margin-top:10px;flex-wrap:nowrap;';

    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '例如 http://127.0.0.1:8080/proxy.pac（留空则直连）';
    input.style.cssText = [
      'flex:1 1 auto',
      'min-width:120px',
      'height:30px',
      'padding:1px 12px',
      'border:1px solid rgba(40,50,72,.16)',
      'border-radius:8px',
      'font-size:14px',
      'color:rgba(40,50,72,.9)',
      'background:#fff',
      'outline:none',
      'box-sizing:border-box'
    ].join(';');

    const saveBtn = document.createElement('button');
    saveBtn.textContent = '保存';
    saveBtn.style.cssText = [
      'height:30px',
      'padding:0 18px',
      'border:none',
      'border-radius:15px',
      'background:#ec4141',
      'color:#fff',
      'font-size:13px',
      'cursor:pointer',
      'flex:0 0 auto',
      'white-space:nowrap'
    ].join(';');

    const hint = document.createElement('span');
    hint.className = 'nmw-pac-hint';
    hint.style.cssText = 'font-size:12px;color:#999;white-space:nowrap;flex:0 0 auto;';
    hint.textContent = '重启后生效';

    rowWrap.append(input, saveBtn);
    item.append(rowWrap);

    // 提示独立一行，保证永远单行显示
    const hintRow = document.createElement('span');
    hintRow.className = 'list-item';
    hintRow.style.cssText = 'display:block;margin-top:6px;';
    hintRow.append(hint);
    item.append(hintRow);
    playContent.append(item);

    // 读当前值
    const st = await window.__nmwHotkeyBridge?.('get', {});
    if (st && st.ok && st.state) {
      input.value = st.state.pacUrl || '';
    }

    saveBtn.onclick = async () => {
      const hintEl = item.querySelector('.nmw-pac-hint');
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
      const r = await window.__nmwHotkeyBridge?.('set-pac', { pacUrl: input.value.trim() });
      saveBtn.disabled = false;
      if (r && r.ok) {
        saveBtn.textContent = '已保存';
        hintEl.textContent = '重启后生效';
        hintEl.style.color = '#52c41a';
        setTimeout(() => {
          saveBtn.textContent = '保存';
          hintEl.style.color = '#999';
        }, 2000);
      } else {
        saveBtn.textContent = '保存';
        hintEl.textContent = '保存失败：' + (r && r.error ? r.error : '未知错误');
        hintEl.style.color = '#ec4141';
      }
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveBtn.click();
    });

    return true;
  }

  const findAnchorBar = () => document.querySelector('.cmd-anchor-link-wrapper');

  /** 找「关于网易云音乐」这一节（它是最后一个 SECTION，我们要插在它前面） */
  const findAboutSection = () => {
    const h = [...document.querySelectorAll('h3')]
      .find(e => (e.textContent || '').trim() === '关于网易云音乐');
    return h ? h.closest('section') || h.parentElement : null;
  };

  /** 找各节所在的容器（about 的父级，也就是放所有 SECTION 的 MAIN） */
  const findSectionHost = () => {
    const about = findAboutSection();
    return about && about.parentElement ? about.parentElement : null;
  };

  /**
   * 找内容滚动容器。
   * 页面上有两个 scrollCss_s18cj33p：外层那个不滚（高度=内容高度），
   * 内层 StyledScrollContainer_spyptxt 才是真正滚动的那个。
   * 用 scrollHeight > clientHeight 判定，别按 class 猜。
   */
  const findContentArea = () => {
    const h = document.querySelector('[class*=Header_h9f37o]');
    if (h && h.parentElement) {
      for (const c of h.parentElement.children) {
        if (c === h || !c.querySelector) continue;
        if (c.scrollHeight > c.clientHeight + 10) return c;
        if (c.offsetHeight > 100) {
          // 再往里找一层可滚动的
          for (const inner of c.children) {
            if (inner.scrollHeight > inner.clientHeight + 10) return inner;
          }
          return c;
        }
      }
    }
    return document.querySelector('[class*=StyledScrollContainer_spyptxt]');
  };

  /* ---------- 面板内容 ---------- */

  function buildPanel() {
    const wrap = document.createElement('div');
    wrap.className = PANEL_CLS;
    wrap.setAttribute('data-nmw', '1');
    // 与官方 SECTION.Content_c1hxvhpe 一致：padding 30px 0 0，另留底部给播放条
    // 结构：纵向排列（标题在上，表格在下），留白由表格的第一列承担。
    // 这样"标题左对齐"与"表格左侧 132px 空白"同时成立。
    wrap.style.cssText = 'padding:30px 0;display:block;';

    // 这一节的标题，规格与官方 SECTION 内的 H3 完全一致
    // 节标题：字号/字重/颜色与官方 H3 一致，左对齐到节起点
    const h3 = document.createElement('h3');
    h3.textContent = '快捷键';
    h3.style.cssText =
      'font-size:16px;font-weight:600;color:rgba(40,50,72,.9);' +
      'margin:0 0 20px;padding:0;line-height:22px;';
    wrap.append(h3);

    const contentCol = document.createElement('div');

    // 列头（第一列留空）+ 数据行：空 | 功能说明 | 快捷键 | 全局快捷键
    const tableWrap = document.createElement('div');
    tableWrap.innerHTML = \`
      <table style="border-collapse:collapse;table-layout:fixed;width:934px;">
        <thead>
          <tr style="color:rgba(40,50,72,.9);">
            <th style="text-align:left;padding:0 0 12px;width:132px;"></th>
            <th style="text-align:left;padding:0 0 12px;width:200px;font-size:14px;font-weight:700;color:rgba(40,50,72,.9);">功能说明</th>
            <th style="text-align:left;padding:0 0 12px;width:280px;font-size:14px;font-weight:700;color:rgba(40,50,72,.9);">快捷键</th>
            <th style="text-align:left;padding:0 0 12px;width:322px;font-size:14px;font-weight:700;color:rgba(40,50,72,.9);">全局快捷键</th>
          </tr>
        </thead>
        <tbody class="nmw-rows"></tbody>
      </table>
      <div style="margin:22px 0 0 132px;display:flex;flex-direction:column;gap:14px;">
        <label style="display:flex;align-items:center;gap:9px;cursor:pointer;">
          <input type="checkbox" class="nmw-enabled" style="width:15px;height:15px;cursor:pointer;accent-color:#ec4141;">
          <span>启用全局快捷键<span style="color:#999;">(云音乐在后台时也能响应)</span></span>
        </label>
        <label style="display:flex;align-items:center;gap:9px;cursor:pointer;color:#999;">
          <input type="checkbox" disabled style="width:15px;height:15px;">
          <span>使用系统媒体快捷键<span style="font-size:12px;">(播放/暂停、上一首、下一首、停止)</span></span>
        </label>
      </div>
      <div style="margin:22px 0 8px 132px;display:flex;align-items:center;gap:14px;">
        <button class="nmw-reset" style="padding:7px 20px;border:1px solid #d9d9d9;border-radius:17px;background:#fff;color:#333;font-size:13px;cursor:pointer;">恢复默认</button>
        <button class="nmw-save" style="padding:7px 22px;border:none;border-radius:17px;background:#ec4141;color:#fff;font-size:13px;cursor:pointer;">保存</button>
        <span class="nmw-hint" style="font-size:12px;color:#999;"></span>
      </div>
    \`;
    contentCol.append(tableWrap);
    wrap.append(contentCol);
    return wrap;
  }

  /* ---------- 键位显示 ---------- */

  const MOD = { Command:'⌘', CommandOrControl:'⌘', Control:'⌃', Ctrl:'⌃', Alt:'⌥', Option:'⌥', Shift:'⇧' };
  const KEY = { Space:'空格', Left:'←', Right:'→', Up:'↑', Down:'↓', Return:'↩', Escape:'Esc', Backspace:'⌫', Delete:'⌦', Tab:'⇥' };

  window.__nmwFmtAccel = (accel) => {
    if (!accel) return '';
    const parts = accel.split('+').map(p => p.trim());
    const mods = [];
    let key = '';
    for (const p of parts) {
      if (MOD[p]) mods.push(MOD[p]);
      else key = KEY[p] || p;
    }
    // macOS 顺序：⌃⌥⇧⌘
    const order = ['⌃','⌥','⇧','⌘'];
    mods.sort((a,b) => order.indexOf(a) - order.indexOf(b));
    return mods.join('') + (mods.length ? ' ' : '') + key;
  };

  /* ---------- 状态 ---------- */

  // 由 preload 桥接过来的主进程数据
  let state = null;
  let recording = null;

  const renderRows = () => {
    const panel = document.querySelector('.' + PANEL_CLS);
    if (!panel || !state) return;
    const tbody = panel.querySelector('.nmw-rows');
    const enabled = panel.querySelector('.nmw-enabled');
    enabled.checked = !!state.enabled;

    // 按 order 排序，与官方客户端表格顺序一致
    const actions = [...(state.actions || [])].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));

    tbody.innerHTML = '';
    for (const a of actions) {
      const tr = document.createElement('tr');

      // 列1：与官方一致，留空
      const cellBase = 'padding:7px 0;vertical-align:middle;font-size:14px;';

      // 列1：留空（固定 132px，不随窗口缩放）
      const blankCell = document.createElement('td');
      blankCell.style.cssText = cellBase + 'width:132px;';

      // 列2：功能说明（官方正文色 rgba(40,50,72,.9)）
      const nameCell = document.createElement('td');
      nameCell.style.cssText = cellBase + 'color:rgba(40,50,72,.9);';
      nameCell.textContent = a.label;

      // 列3：应用内快捷键
      const appCell = document.createElement('td');
      appCell.style.cssText = cellBase;
      appCell.append(makeKeyBox(a.id, 'app'));

      // 列4：全局快捷键
      const globalCell = document.createElement('td');
      globalCell.style.cssText = cellBase;
      globalCell.append(makeKeyBox(a.id, 'global'));

      tr.append(blankCell, nameCell, appCell, globalCell);
      tbody.append(tr);
    }
  };

  /** 生成一个可点击的键位胶囊 */
  function makeKeyBox(actionId, scope) {
    const val = (scope === 'global' ? state.global : state.app)[actionId] || '';
    const box = document.createElement('div');
    box.textContent = val ? window.__nmwFmtAccel(val) : '点击录制';
    box.style.cssText =
      'display:inline-block;min-width:132px;padding:7px 18px;border-radius:16px;' +
      'background:' + (val ? 'rgba(40,50,72,.06)' : 'rgba(40,50,72,.03)') + ';' +
      'color:' + (val ? 'rgba(40,50,72,.9)' : 'rgba(40,50,72,.35)') + ';' +
      'text-align:center;cursor:pointer;font-size:14px;user-select:none;' +
      'transition:background .12s;';
    box.dataset.scope = scope;
    box.dataset.action = actionId;
    box.dataset.nmw = '1';
    box.className = 'nmw-keybox';
    return box;
  }

  /* ---------- 事件 ---------- */

  async function initState() {
    const r = await window.__nmwHotkeyBridge?.('get', {});
    if (r?.ok && r.state) {
      state = r.state;
      renderRows();
    }
  }

  function bindPanel(panel) {
    if (panel.dataset.nmwBound) return;
    panel.dataset.nmwBound = '1';
    initState();

    /**
     * 结束录制：把录制态与界面都复位。
     * silent=true 时由调用方负责重绘（切到另一个键位时避免闪一下）。
     */
    async function endRecording({ silent } = {}) {
      if (!recording) return;
      const prev = recording;
      recording = null;
      await window.__nmwHotkeyBridge?.('stop', { scope: prev.scope, action: prev.action });
      // 若该框此刻仍显示录制中的文案，先还原成真实值
      if (prev.box && prev.box.isConnected) {
        const val = (prev.scope === 'global' ? state?.global : state?.app)?.[prev.action] || '';
        prev.box.textContent = val ? window.__nmwFmtAccel(val) : '点击录制';
        prev.box.style.background = val ? 'rgba(40,50,72,.06)' : 'rgba(40,50,72,.03)';
        prev.box.style.color = val ? 'rgba(40,50,72,.9)' : 'rgba(40,50,72,.35)';
      }
      if (!silent) renderRows();
    }

    panel.addEventListener('click', async (e) => {
      const box = e.target.closest('.nmw-keybox');
      if (box) {
        const scope = box.dataset.scope;
        const action = box.dataset.action;

        // 点自己 → 取消录制
        if (recording && recording.box === box) {
          await endRecording();
          return;
        }

        // 点别的键位 → 先把上一个录制态收干净（否则多个框同时显示"按下快捷键…"）
        if (recording) await endRecording({ silent: true });

        recording = { box, scope, action };
        box.textContent = '按下快捷键…';
        box.style.background = '#ffe8e8';
        box.style.color = '#ec4141';
        await window.__nmwHotkeyBridge?.('start', { scope, action });
        return;
      }
      if (e.target.closest('.nmw-save')) {
        const hint = panel.querySelector('.nmw-hint');
        hint.textContent = '保存中…';
        const r = await window.__nmwHotkeyBridge?.('save', {});
        if (r?.ok && r.state) { state = r.state; renderRows(); }
        hint.textContent = r?.ok ? '已保存并生效' : ('保存失败：' + (r?.error || ''));
        setTimeout(() => { hint.textContent = ''; }, 2500);
        return;
      }
      if (e.target.closest('.nmw-reset')) {
        const r = await window.__nmwHotkeyBridge?.('reset', {});
        if (r?.ok && r.state) { state = r.state; renderRows(); }
        return;
      }
    });

    panel.addEventListener('change', async (e) => {
      if (e.target.classList.contains('nmw-enabled')) {
        const r = await window.__nmwHotkeyBridge?.('toggle', { enabled: e.target.checked });
        if (r?.ok && r.state) { state = r.state; renderRows(); }
      }
    });
  }

  /* ---------- 注入 ---------- */

  function injectTab() {
    const anchorBar = findAnchorBar();
    const content = findContentArea();
    if (!anchorBar || !content) return false;
    ensureStyle();
    ensureTitleBarStyle();

    const scroller = content;
    let panel = document.querySelector('.' + PANEL_CLS);

    if (!panel) {
      panel = buildPanel();
      bindPanel(panel);
    }

    // 关键：面板必须插在「关于网易云音乐」之前，否则滚动顺序与标签顺序不一致
    const about = findAboutSection();
    const host = findSectionHost();
    if (about && about.parentElement === host) {
      if (panel.parentElement !== host || panel.nextElementSibling !== about) {
        host.insertBefore(panel, about);
      }
      // 套用与官方 SECTION 相同的外层样式，保证间距一致
      panel.classList.add('nmw-section');
    } else if (!panel.parentElement) {
      scroller.append(panel);
    }

    /* ---------- 标签：插在「消息与隐私」和「关于网易云音乐」之间 ---------- */
    // 清掉旧版本残留（它们是自造结构，样式不一致）
    anchorBar.querySelectorAll('.' + TAB_CLS).forEach(el => el.remove());

    let tab = null;
    const aboutTab = [...anchorBar.children].find(
      el => (el.textContent || '').trim() === '关于网易云音乐');

    tab = document.createElement('div');
    tab.className = 'cmd-anchor-link ' + TAB_CLS;
    tab.setAttribute('role', 'listitem');
    tab.setAttribute('data-nmw', '1');

    // 关键：用官方 class，字号/行高/颜色/红线全部由网页样式提供
    const title = document.createElement('div');
    title.className = 'cmd-anchor-link-title';
    title.setAttribute('role', 'link');
    title.setAttribute('tabindex', '0');
    title.setAttribute('aria-disabled', 'false');
    title.setAttribute('title', TAB_TEXT);
    title.textContent = TAB_TEXT;
    tab.append(title);

    const list = document.createElement('div');
    list.setAttribute('role', 'list');
    tab.append(list);

    // 跟在「消息与隐私」之后、「关于网易云音乐」之前
    if (aboutTab) anchorBar.insertBefore(tab, aboutTab);
    else anchorBar.append(tab);

    const setActive = (on) => {
      title.classList.toggle('cmd-anchor-link-title-active', on);
      if (on) title.setAttribute('aria-details', 'active');
      else title.removeAttribute('aria-details');
    };

    // 真实滚动容器（面板在 MAIN 内，容器是其可滚动的祖先）
    const realScroller = () => {
      let n = panel.parentElement;
      while (n && n !== document.body) {
        if (n.scrollHeight > n.clientHeight + 10) return n;
        n = n.parentElement;
      }
      return content;
    };

    const scrollToPanel = () => {
      const sc = realScroller();
      const delta = panel.getBoundingClientRect().top - sc.getBoundingClientRect().top;
      // 官方 offsetTop=1 / targetOffset=0：让节顶刚好贴容器顶
      sc.scrollTop = Math.max(0, sc.scrollTop + delta - 1);
    };

    tab.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      scrollToPanel();
      renderRows();
      setTimeout(scrollToPanel, 60);
      setTimeout(scrollToPanel, 200);
    };

    /**
     * 高亮判定：完全照官方的规则——节顶滚到容器顶部（容差 ~2px）才激活。
     * 这样「消息与隐私」只有在它的顶部真正离开视口顶时才会让位，
     * 不会被我们提前抢走。
     */
    const syncActive = () => {
      const sc = realScroller();
      const scTop = sc.getBoundingClientRect().top;
      const panelTop = panel.getBoundingClientRect().top;
      const offset = panelTop - scTop;

      // 我们激活的条件：面板顶已经到（或越过）容器顶
      const ourActive = offset <= 2;

      // 官方标签：网页自己的 anchor 组件会管理，
      // 我们只在"自己该激活"时让位，不去抢它
      if (ourActive) {
        setActive(true);
        // 压制官方其它 active（否则两条红线）
        for (const el of anchorBar.querySelectorAll('.cmd-anchor-link-title')) {
          if (el === title) continue;
          if (el.classList.contains('cmd-anchor-link-title-active')) {
            el.dataset.nmwPrev = '1';
            el.classList.remove('cmd-anchor-link-title-active');
            el.removeAttribute('aria-details');
          }
        }
      } else {
        setActive(false);
        // 交还
        for (const el of anchorBar.querySelectorAll('.cmd-anchor-link-title')) {
          if (el.dataset.nmwPrev === '1') {
            el.classList.add('cmd-anchor-link-title-active');
            el.setAttribute('aria-details', 'active');
            delete el.dataset.nmwPrev;
          }
        }
      }
    };

    const scNow = realScroller();
    if (!scNow.__nmwBound3) {
      scNow.__nmwBound3 = true;
      scNow.addEventListener('scroll', syncActive, { passive: true });
    }
    scNow.__nmwSyncActive = syncActive;

    // 我们激活期间持续压制（React 会反复加回来）
    const enforce = () => {
      if (!title.classList.contains('cmd-anchor-link-title-active')) return;
      for (const el of anchorBar.querySelectorAll('.cmd-anchor-link-title')) {
        if (el === title) continue;
        if (el.classList.contains('cmd-anchor-link-title-active')) {
          if (el.dataset.nmwPrev === undefined) el.dataset.nmwPrev = '1';
          el.classList.remove('cmd-anchor-link-title-active');
          el.removeAttribute('aria-details');
        }
      }
    };
    if (scNow.__nmwEnforceTimer) clearInterval(scNow.__nmwEnforceTimer);
    scNow.__nmwEnforceTimer = setInterval(enforce, 100);

    window.__nmwShowShortcutTab = () => {
      scrollToPanel();
      setTimeout(scrollToPanel, 120);
      renderRows();
    };

    // 初始同步一次，并监听 React 重新布局
    setTimeout(() => { const sc = realScroller(); sc.__nmwSyncActive?.(); }, 120);
    return true;
  }

  /** 监听设置页出现（React 会重建 DOM） */
  const observer = new MutationObserver(() => {
    if (findAnchorBar() && !document.querySelector('.' + TAB_CLS)) {
      injectTab();
    }
    // PAC 输入项：设置页出现后补进去（幂等）
    if (!document.getElementById(PAC_ROW_ID) && findPlaySection()) {
      injectPacRow();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  /* ---------- 录制：页面内监听（比主进程 before-input-event 更可靠） ---------- */

  const MOD_CODES = new Set([
    'MetaLeft','MetaRight','ControlLeft','ControlRight','AltLeft','AltRight',
    'ShiftLeft','ShiftRight','CapsLock'
  ]);

  const CODE_KEY = {
    Space:'Space', Tab:'Tab', Enter:'Return', NumpadEnter:'Return',
    Backspace:'Backspace', Delete:'Delete', Insert:'Insert', Escape:'Escape',
    ArrowLeft:'Left', ArrowRight:'Right', ArrowUp:'Up', ArrowDown:'Down',
    Home:'Home', End:'End', PageUp:'PageUp', PageDown:'PageDown',
    Backquote: String.fromCharCode(96), Minus:'-', Equal:'=', BracketLeft:'[', BracketRight:']',
    Backslash: String.fromCharCode(92), IntlBackslash: String.fromCharCode(92), Semicolon:';', Quote:"'",
    Comma:',', Period:'.', Slash:'/'
  };

  /** 物理键位 → accelerator 键名（绝不用 e.key，避开 Option 变希腊字母） */
  const codeToKey = (code) => {
    if (!code) return null;
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code)) return 'num' + code.slice(6);
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
    return CODE_KEY[code] || null;
  };

  const buildAccel = (e) => {
    if (MOD_CODES.has(e.code)) return { accel: null, reason: 'modifier-only' };
    const key = codeToKey(e.code);
    if (!key) return { accel: null, reason: 'unknown-key' };
    const mods = [];
    if (e.metaKey) mods.push('Command');
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    // 允许单键（含裸字母/数字）：录制是用户明确的意图，不做修饰键强制。
    // 应用内单键会在输入框里被主进程放行（见 shortcuts.js 的 isEditableTarget）。
    return { accel: [...mods, key].join('+'), reason: null };
  };

  /* ---------- 焦点上报：单键绑定时需要放行输入框 ---------- */
  const isEditable = (el) => {
    if (!el) return false;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return !!el.isContentEditable;
  };
  document.addEventListener('focusin', (e) => {
    window.__nmwHotkeyBridge?.('focus', { editable: isEditable(e.target) });
  }, true);
  document.addEventListener('focusout', () => {
    setTimeout(() => {
      window.__nmwHotkeyBridge?.('focus', { editable: isEditable(document.activeElement) });
    }, 0);
  }, true);

  /**
   * 录制期按键处理。
   *
   * 语义：
   *   Esc   → 清空该键位（写入空值并落盘）
   *   其它   → 录入（Delete / Backspace 等本身也可以当快捷键录进去）
   */
  document.addEventListener('keydown', async (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();

    const { scope, action } = recording;

    if (e.code === 'Escape') {
      recording = null;
      if (state) (scope === 'global' ? state.global : state.app)[action] = '';
      await window.__nmwHotkeyBridge?.('stop', { scope, action });
      // 清空必须走 set 才落盘，否则重绘后又回到旧值
      const r = await window.__nmwHotkeyBridge?.('set', { scope, action, accel: '' });
      if (r?.ok && r.state) state = r.state;
      renderRows();
      return;
    }

    const built = buildAccel(e);
    if (!built.accel) return;

    recording = null;
    if (state) (scope === 'global' ? state.global : state.app)[action] = built.accel;
    await window.__nmwHotkeyBridge?.('stop', { scope, action });
    const r = await window.__nmwHotkeyBridge?.('set', { scope, action, accel: built.accel });
    if (r?.ok && r.state) state = r.state;
    renderRows();
  }, true);

  // 暴露给主进程推送数据
  window.__nmwUpdateShortcuts = (s) => { state = s; renderRows(); };
  window.__nmwRecordingResult = (data) => {
    if (!state) return;
    if (data?.clear && data.scope && data.action) {
      (data.scope === 'global' ? state.global : state.app)[data.action] = '';
    } else if (data?.accel && data.scope && data.action) {
      (data.scope === 'global' ? state.global : state.app)[data.action] = data.accel;
    }
    recording = null;
    renderRows();
  };

  // 标题栏留白：页面加载即生效，不依赖设置页
  ensureTitleBarStyle();

  // 首次尝试
  injectTab();
  if (findPlaySection()) injectPacRow();
  return 'installed';
})()`

/**
 * 在 webContents 上安装注入（幂等，每次页面加载后跑一次）
 * @param {Electron.WebContents} wc
 * @param {object} ctx { log }
 */
function install (wc, ctx) {
  const inject = () => {
    if (!wc || wc.isDestroyed()) return
    wc.executeJavaScript(SCRIPT, true)
      .then(r => ctx.log.info('shortcut-tab:', r))
      .catch(e => ctx.log.warn('shortcut-tab 注入失败:', e.message))
  }

  wc.on('did-finish-load', inject)
  wc.on('did-navigate-in-page', inject)
  if (!wc.isLoading()) inject()
}

/** 把最新状态推给页面 */
function pushState (wc, state) {
  if (!wc || wc.isDestroyed()) return
  const json = JSON.stringify(state)
  wc.executeJavaScript(
    `window.__nmwUpdateShortcuts && window.__nmwUpdateShortcuts(${json})`, true
  ).catch(() => {})
}

module.exports = { install, pushState, SCRIPT }

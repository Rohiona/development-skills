// ローカル差分ビューアの画面。
// サーバーの /api/diff が返す差分を、ファイルごとの表にして並べる。
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  // localStorage はブラウザの設定で使えないことがある。使えなくても画面は動かす。
  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        return v == null ? fallback : JSON.parse(v);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        // 保存できなくても、開いている間の表示には影響しない
      }
    },
  };

  const prefs = Object.assign(
    // sidebar は、利用者が出し入れするまでは画面の幅で決める。狭い画面でファイル一覧が差分を押しつぶさないようにするため。
    // mode の既定は「push 前」。まだ push していない変更（push していないコミットと、未コミットの変更）を見せる。
    // この画面は push する前の確認に使うので、push したらリモートに届くものを最初に出す。
    { view: 'unified', ctx: '3', ws: false, theme: 'auto', sidebar: window.innerWidth >= 900, mode: 'unpushed' },
    store.get('ldiff:prefs', {}),
  );
  const savePrefs = () => store.set('ldiff:prefs', prefs);

  const S = {
    refs: null, // リポジトリ名、ブランチの一覧、既定の比較元
    base: null, // いま選んでいる比較元
    data: null, // 直近に受け取った差分
    etag: null,
    query: null,
    viewed: {}, // 「パス + 変更内容のハッシュ」→ 確認した時刻
    open: new Map(), // パス → 利用者が手で開閉した状態（なければ既定に従う）
    forceBig: new Set(), // 大きな差分を「表示する」と選んだパス
    preview: new Set(), // Markdown を整形した表示（プレビュー）に切り替えているパス
    closedDirs: new Set(),
    filter: '',
  };

  const main = $('#main');
  const filesEl = $('#files');
  const treeEl = $('#tree');
  const sections = new Map(); // パス → そのファイルの <section>

  // これより行数の多い差分は、押されるまで描かない（描画に時間がかかるため）。
  const BIG_LINES = 2000;
  // 自動生成されるファイル。中身を読むことがまれなので、最初は畳んでおく。
  const GENERATED = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Gemfile\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Podfile\.lock)$|\.min\.(js|css)$/;
  const STATUS_LETTER = { added: 'A', deleted: 'D', modified: 'M', renamed: 'R', copied: 'C' };
  const STATUS_LABEL = { added: '追加', deleted: '削除', modified: '変更', renamed: '名前の変更', copied: 'コピー' };

  // ---------------------------------------------------------------- 明暗

  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  function applyTheme() {
    const dark = prefs.theme === 'auto' ? darkQuery.matches : prefs.theme === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }
  darkQuery.addEventListener('change', applyTheme);

  // ---------------------------------------------------------------- 確認済み

  const viewedKey = (f) => `${f.path}\n${f.hash}`;
  const isViewed = (f) => viewedKey(f) in S.viewed;
  function setViewed(f, on) {
    if (on) S.viewed[viewedKey(f)] = Date.now();
    else delete S.viewed[viewedKey(f)];
    store.set(`ldiff:viewed:${S.refs.root}`, S.viewed);
  }
  // 変更内容が変わると別のキーになるので、古いキーが残り続ける。30 日たったものは捨てる。
  function pruneViewed() {
    const limit = Date.now() - 30 * 24 * 60 * 60 * 1000;
    for (const k of Object.keys(S.viewed)) if (S.viewed[k] < limit) delete S.viewed[k];
  }

  // ---------------------------------------------------------------- 通信

  let seq = 0;
  let loading = false;

  function queryString() {
    return new URLSearchParams({
      mode: prefs.mode,
      base: S.base || '',
      ctx: prefs.ctx,
      ws: prefs.ws ? '1' : '0',
    }).toString();
  }

  // fresh: 条件を変えた直後の読み込み。先頭に戻して描き直す。
  // そうでないときは定期的な取り直しで、内容が同じ（304）なら何もしない。
  // manual: 「更新」ボタンで取り直したとき。内容が同じでも、確かめたことが分かるように時刻を出す。
  async function load(fresh, manual) {
    const my = ++seq;
    const q = queryString();
    const headers = {};
    if (!fresh && S.etag && S.query === q) headers['If-None-Match'] = S.etag;
    loading = true;
    try {
      const res = await fetch(`/api/diff?${q}`, { headers, cache: 'no-store' });
      if (my !== seq) return;
      if (res.status === 304) {
        setStatus('ok', manual ? 'same' : false);
        return;
      }
      const data = await res.json();
      if (my !== seq) return;
      if (!res.ok) {
        showError(data.error || '差分を取得できませんでした');
        return;
      }
      S.etag = res.headers.get('ETag');
      S.query = q;
      data.files.sort(treeOrder);
      for (const f of data.files) f.lineCount = f.hunks.reduce((n, h) => n + h.lines.length, 0);
      const first = !S.data || fresh;
      S.data = data;
      render(first);
      setStatus('ok', true);
    } catch {
      if (my === seq) setStatus('err');
    } finally {
      if (my === seq) loading = false;
    }
  }

  function setStatus(kind, updated) {
    const el = $('#status');
    el.classList.toggle('err', kind === 'err');
    if (kind === 'err') {
      $('#status-text').textContent = 'サーバーに接続できません';
      return;
    }
    if (updated) {
      const at = new Date().toLocaleTimeString('ja-JP');
      $('#status-text').textContent = updated === 'same' ? `自動更新（${at} に確認、変更なし）` : `自動更新（${at} に反映）`;
      el.classList.remove('flash');
      void el.offsetWidth; // アニメーションをやり直すために一度レイアウトを確定させる
      el.classList.add('flash');
    } else if ($('#status-text').textContent === 'サーバーに接続できません') {
      $('#status-text').textContent = '自動更新';
    }
  }

  function showError(message) {
    $('#summary').innerHTML = '';
    filesEl.innerHTML = `<div class="error-state">${esc(message)}</div>`;
    sections.clear();
    treeEl.innerHTML = '';
  }

  // ---------------------------------------------------------------- 並び順

  // フォルダを先、ファイルを後に並べる。左の木と右の一覧を同じ順にするため。
  function treeOrder(a, b) {
    const x = a.path.split('/');
    const y = b.path.split('/');
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const xDir = i < x.length - 1;
      const yDir = i < y.length - 1;
      if (xDir !== yDir) return xDir ? -1 : 1;
      if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    }
    return x.length - y.length;
  }

  // ---------------------------------------------------------------- 上のバー

  function renderCompare() {
    const d = S.data;
    const el = $('#compare');
    const head = d.branch || (d.head ? `${d.head}（ブランチなし）` : 'コミットなし');
    if (d.mode === 'branch') {
      const list = S.refs.branches.includes(d.base) ? S.refs.branches : [d.base, ...S.refs.branches];
      el.innerHTML =
        `<select id="base" title="比較元のブランチ">${list
          .map((b) => `<option${b === d.base ? ' selected' : ''}>${esc(b)}</option>`)
          .join('')}</select><span>←</span><span class="ref" title="${esc(head)}">${esc(head)}</span>`;
    } else if (d.mode === 'unpushed') {
      // push 先があればその最後に push した状態と、なければ（一度も push していないブランチ）既定の比較元と比べている。
      const from = d.hasUpstream ? `${d.base}（push 済み）` : `${d.base}（このブランチは未 push）`;
      el.innerHTML = `<span class="ref" title="${esc(from)}">${esc(from)}</span><span>←</span><span class="ref" title="${esc(head)}">${esc(head)}</span>`;
    } else {
      const to = d.mode === 'staged' ? 'ステージ済みの変更' : '作業中のファイル';
      el.innerHTML = `<span class="ref">最後のコミット${d.head ? ` ${esc(d.head)}` : ''}</span><span>←</span><span class="ref">${to}</span>`;
    }
    $('#repo-name').textContent = d.repo;
    document.title = `${d.repo} の差分`;
    for (const b of $('#mode').children) b.classList.toggle('on', b.dataset.mode === d.mode);
    for (const b of $('#view').children) b.classList.toggle('on', b.dataset.view === prefs.view);
  }

  function renderSummary() {
    const d = S.data;
    const t = d.totals;
    const done = d.files.filter(isViewed).length;
    let what = '';
    if (d.mode === 'branch' || d.mode === 'unpushed') {
      const commits = d.commits.length
        ? `<details><summary>コミット ${d.commits.length} 件</summary><div class="commits">${d.commits
            .map(
              (c) =>
                `<div><code class="sha">${esc(c.sha)}</code><span class="sub" title="${esc(c.subject)}">${esc(c.subject)}</span><span class="meta">${esc(c.author)}・${esc(c.when)}</span></div>`,
            )
            .join('')}</div></details>`
        : '<span>コミット 0 件</span>';
      // 比較元がブランチでなくコミットのときは「分岐」とは言わない。
      let from;
      if (d.mode === 'unpushed') {
        from = d.hasUpstream
          ? `まだ push していない変更（${d.base} より後）`
          : `このブランチはまだ push していないので、${d.base} から分岐した後の変更すべて`;
      } else if (S.refs.branches.includes(d.base)) from = `${d.base} から分岐した後の変更`;
      else from = `コミット ${d.base} より後の変更`;
      what = `<span class="what">${esc(from)}：</span>${commits}<span class="what">と、まだコミットしていない変更</span>`;
    } else if (d.mode === 'uncommitted') {
      what = '<span class="what">最後のコミットから後の変更（ステージ済みと未追跡のファイルを含む）</span>';
    } else {
      what = '<span class="what">git add した変更だけ</span>';
    }
    const omitted = d.untrackedOmitted
      ? `<span class="what">未追跡ファイルが多いため ${d.untrackedOmitted} 件を省いています</span>`
      : '';
    $('#summary').innerHTML =
      `<span class="lead">${t.files} ファイル</span>` +
      `<span class="mono"><span class="add">+${t.additions}</span> <span class="del">−${t.deletions}</span></span>` +
      what +
      omitted +
      '<span class="spacer"></span>' +
      (t.files
        ? `<span class="progress">確認済み ${done} / ${t.files}<span class="bar"><i style="width:${(done / t.files) * 100}%"></i></span></span>` +
          '<button class="link-btn" data-act="collapse-all">すべて畳む</button><button class="link-btn" data-act="expand-all">すべて開く</button>'
        : '');
  }

  // ---------------------------------------------------------------- ファイルの木

  const matchesFilter = (f) => !S.filter || f.path.toLowerCase().includes(S.filter);

  function renderTree() {
    const files = S.data.files.filter(matchesFilter);
    if (!files.length) {
      treeEl.innerHTML = `<div class="none">${S.data.files.length ? '当てはまるファイルがありません' : '変更されたファイルはありません'}</div>`;
      return;
    }
    const root = { dirs: new Map(), files: [] };
    for (const f of files) {
      const parts = f.path.split('/');
      let node = root;
      let full = '';
      for (const p of parts.slice(0, -1)) {
        full += `${p}/`;
        if (!node.dirs.has(p)) node.dirs.set(p, { name: p, full, dirs: new Map(), files: [] });
        node = node.dirs.get(p);
      }
      node.files.push({ name: parts[parts.length - 1], f });
    }
    treeEl.innerHTML = treeHtml(root);
    markActive();
  }

  function treeHtml(node) {
    let h = '';
    for (let d of node.dirs.values()) {
      // 中にフォルダが 1 つだけ続くあいだは、1 行にまとめて「a/b/c」と出す。
      let name = d.name;
      while (d.dirs.size === 1 && d.files.length === 0) {
        d = d.dirs.values().next().value;
        name += `/${d.name}`;
      }
      h += `<details${S.closedDirs.has(d.full) ? '' : ' open'} data-dir="${esc(d.full)}"><summary title="${esc(d.full)}">${esc(name)}</summary><div class="kids">${treeHtml(d)}</div></details>`;
    }
    for (const x of node.files) {
      h += `<a class="item${isViewed(x.f) ? ' viewed' : ''}" href="#" data-path="${esc(x.f.path)}" title="${esc(x.f.path)}"><span class="st st-${x.f.status}">${STATUS_LETTER[x.f.status] || 'M'}</span><span class="nm">${esc(x.name)}</span><span class="ck">✓</span></a>`;
    }
    return h;
  }

  // ---------------------------------------------------------------- ファイルごとの枠

  const isBig = (f) => f.lineCount > BIG_LINES || GENERATED.test(f.path);
  const isOpen = (f) => (S.open.has(f.path) ? S.open.get(f.path) : !isViewed(f));

  function createSection() {
    const sec = document.createElement('section');
    sec.className = 'file';
    sec.innerHTML =
      '<div class="file-head">' +
      '<button class="chev" data-act="toggle" title="開く／畳む" aria-label="開く／畳む">▾</button>' +
      '<span class="st"></span><span class="path"></span>' +
      '<button class="copy" data-act="copy" title="パスをコピー" aria-label="パスをコピー">⧉</button>' +
      '<span class="tags"></span><span class="stat"></span>' +
      // アイコンだけでは何のボタンか分からないので、エディタの名前を添える。
      `<a class="src"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4l-4 4 4 4M10.5 4l4 4-4 4"/></svg>${EDITOR_NAME} で開く</a>` +
      '<button class="pv-btn" data-act="preview" hidden></button>' +
      '<label class="viewed-ctl"><input type="checkbox" data-act="viewed"> 確認済み</label>' +
      '</div><div class="file-body"></div>';
    sec._body = sec.lastElementChild;
    highlightWatcher.observe(sec);
    return sec;
  }

  function fillHead(sec) {
    const f = sec._file;
    const st = $('.st', sec);
    st.className = `st st-${f.status}`;
    st.textContent = STATUS_LETTER[f.status] || 'M';
    st.title = STATUS_LABEL[f.status] || '';
    const cut = f.path.lastIndexOf('/') + 1;
    $('.path', sec).innerHTML =
      (f.oldPath ? `<span class="old">${esc(f.oldPath)}</span> → ` : '') +
      `<span class="dir">${esc(f.path.slice(0, cut))}</span>${esc(f.path.slice(cut))}`;
    const tags = [];
    if (f.untracked) tags.push('未追跡');
    if (f.binary) tags.push('バイナリ');
    if (f.oldMode && f.newMode) tags.push(`権限 ${f.oldMode} → ${f.newMode}`);
    $('.tags', sec).innerHTML = tags.map((t) => `<span class="tag">${esc(t)}</span>`).join(' ');
    // エディタで開くリンク。削除されたファイルは手元にないので出さない。
    const src = $('.src', sec);
    const line = firstChangedLine(f);
    src.hidden = f.status === 'deleted';
    src.href = editorUrl(f, line);
    src.title = line ? `最初に変更のある ${line} 行目を開く` : 'このファイルを開く';
    const pv = $('.pv-btn', sec);
    const previewing = S.preview.has(f.path);
    pv.hidden = !canPreview(f);
    pv.textContent = previewing ? '差分に戻す' : 'プレビュー';
    pv.title = previewing ? '行ごとの差分に戻す' : 'Markdown を整形して表示する';
    pv.classList.toggle('on', previewing);
    // 追加と削除の割合を 5 つの四角で示す。
    const total = f.additions + f.deletions;
    let a = total ? Math.round((f.additions / total) * 5) : 0;
    if (total && f.additions && a === 0) a = 1;
    if (total && f.deletions && a === 5) a = 4;
    let blocks = '';
    for (let i = 0; i < 5; i++) blocks += `<i class="${!total ? '' : i < a ? 'a' : 'd'}"></i>`;
    $('.stat', sec).innerHTML =
      `<span class="add">+${f.additions}</span> <span class="del">−${f.deletions}</span><span class="blocks">${blocks}</span>`;
  }

  // 確認済みかどうかと、開閉の状態を表示に反映する。開いているのに中身がまだなら描く。
  function syncState(sec) {
    const f = sec._file;
    const viewed = isViewed(f);
    const open = isOpen(f);
    sec.classList.toggle('viewed', viewed);
    sec.classList.toggle('collapsed', !open);
    $('input[data-act="viewed"]', sec).checked = viewed;
    sec.hidden = !matchesFilter(f);
    if (open) renderBody(sec);
  }

  function renderBody(sec) {
    const f = sec._file;
    const body = sec._body;
    if (body._rendered) return;
    body._rendered = true;
    body._highlighted = false;
    if (f.note) body.innerHTML = `<div class="notice">${esc(f.note)}</div>`;
    else if (f.binary) body.innerHTML = '<div class="notice">バイナリファイルのため、中身は表示しません。</div>';
    else if (S.preview.has(f.path) && canPreview(f)) renderPreview(sec);
    else if (!f.hunks.length) {
      let msg = '中身の変更はありません。';
      if (f.status === 'renamed') msg = '名前だけが変わりました。中身は同じです。';
      else if (f.status === 'added') msg = '空のファイルが追加されました。';
      else if (f.status === 'deleted') msg = '空のファイルが削除されました。';
      else if (f.oldMode && f.newMode) msg = 'ファイルの権限だけが変わりました。';
      body.innerHTML = `<div class="notice">${msg}</div>`;
    } else if (isBig(f) && !S.forceBig.has(f.path)) {
      const why = GENERATED.test(f.path) ? '自動生成されるファイルのため' : '差分が大きいため';
      body.innerHTML = `<div class="notice">${why}、最初は畳んでいます（${f.lineCount} 行）。 <button class="link-btn" data-act="show-big">表示する</button></div>`;
    } else {
      pairChangedLines(f);
      body.innerHTML = prefs.view === 'split' ? splitHtml(f) : unifiedHtml(f);
      if (onScreen.has(sec)) queueHighlight(sec);
    }
  }

  // ---------------------------------------------------------------- エディタで開く

  // Zed は「zed://file/絶対パス:行番号」の URL を開くと、そのファイルのその行を表示する。
  // ブラウザがこの URL を Zed に渡すので、サーバーは何もしない。
  const EDITOR_NAME = 'Zed';
  const EDITOR_URL = 'zed://file';

  function editorUrl(f, line) {
    // パスの区切りは残し、空白や「#」などの記号だけをエンコードする。
    const abs = `${S.refs.root}/${f.path}`.split('/').map(encodeURIComponent).join('/');
    return `${EDITOR_URL}${abs}${line ? `:${line}` : ''}`;
  }

  // 変更後のファイルで、最初に変更のある行。見出しのリンクはここを開く。
  // 行が削除されただけの場所は、削除された行の直後に来る行を指す。
  function firstChangedLine(f) {
    for (const hk of f.hunks) {
      let next = Number((hk.header.match(/\+(\d+)/) || [0, 1])[1]);
      for (const l of hk.lines) {
        if (l.t === '+') return l.n;
        if (l.t === '-') return Math.max(1, next);
        next = l.n + 1;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- Markdown のプレビュー

  const canPreview = (f) => /\.(md|mdx|markdown)$/i.test(f.path) && f.status !== 'deleted' && !f.binary && !f.note;

  // Markdown を HTML に直す marked と、その HTML から危険な要素を取り除く DOMPurify。
  // プレビューを初めて開いたときに CDN から読む。Markdown には生の HTML を書けるので、必ず取り除いてから表示する。
  const MD_LIBS = [
    'https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.2/marked.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.1.6/purify.min.js',
  ];
  let mdLibs = null;
  function loadMarkdownLibs() {
    if (!mdLibs) {
      mdLibs = Promise.all(
        MD_LIBS.map(
          (src) =>
            new Promise((resolve, reject) => {
              const s = document.createElement('script');
              s.src = src;
              s.onload = resolve;
              s.onerror = () => reject(new Error('表示に使うライブラリを読み込めませんでした。ネットワークにつながっているか確認してください。'));
              document.head.appendChild(s);
            }),
        ),
      ).catch((e) => {
        mdLibs = null; // 次に開いたときにもう一度試す
        throw e;
      });
    }
    return mdLibs;
  }

  async function renderPreview(sec) {
    const f = sec._file;
    const body = sec._body;
    // 読み込みを待つあいだに差分が更新されたり、差分の表示に戻されたりする。最後に始めた読み込みだけを反映する。
    const ticket = (body._previewTicket = (body._previewTicket || 0) + 1);
    const current = () => body._previewTicket === ticket && S.preview.has(f.path);
    body.innerHTML = '<div class="notice">プレビューを読み込んでいます…</div>';
    try {
      await loadMarkdownLibs();
      const res = await fetch(`/api/file?${new URLSearchParams({ path: f.path, mode: S.data.mode })}`, { cache: 'no-store' });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'ファイルを読めませんでした。');
      const text = await res.text();
      if (!current()) return;
      body.innerHTML = `<div class="md-body">${markdownHtml(f, text)}</div>`;
      finishPreview(f, body);
    } catch (e) {
      if (current()) body.innerHTML = `<div class="notice">プレビューを表示できませんでした。${esc(e.message || '')}</div>`;
    }
  }

  // 変更後の Markdown を HTML に直す。見出し・段落・表などのかたまりごとに、
  // 追加・変更された行を含むものへ印を付け、行が削除された場所には目印を挟む。
  function markdownHtml(f, text) {
    const tokens = window.marked.lexer(text);
    const added = new Set(); // 追加・変更された行の、変更後のファイルでの行番号
    const removed = new Map(); // 行が削除された場所（直後の行の番号）→ 削除された行数
    // ファイルごと追加されたときは全部が新しいので、印を付けても意味がない。
    if (f.status !== 'added' && !f.untracked) {
      for (const hk of f.hunks) {
        const L = hk.lines;
        let lastNew = Number((hk.header.match(/\+(\d+)/) || [0, 0])[1]);
        let i = 0;
        while (i < L.length) {
          if (L[i].t !== '-') {
            if (L[i].t === '+') added.add(L[i].n);
            lastNew = L[i].n;
            i++;
            continue;
          }
          let count = 0;
          while (i < L.length && L[i].t === '-') {
            count++;
            i++;
          }
          // 直後に追加が続くのは書き換え。追加された側の印で示せるので、削除の目印は出さない。
          if (i < L.length && L[i].t === '+') continue;
          const at = i < L.length ? L[i].n : lastNew + 1;
          removed.set(at, (removed.get(at) || 0) + count);
        }
      }
    }
    const removedAt = [...removed.keys()].sort((a, b) => a - b);
    const marker = (n) => `<div class="md-removed">ここで ${n} 行が削除されました</div>`;
    const countNewlines = (s) => (s.match(/\n/g) || []).length;

    let html = '';
    let line = 1;
    let ri = 0;
    for (const t of tokens) {
      const start = line;
      const end = start + countNewlines(t.raw.replace(/\n+$/, ''));
      line = start + countNewlines(t.raw);
      while (ri < removedAt.length && removedAt[ri] <= end) html += marker(removed.get(removedAt[ri++]));
      if (t.type === 'space') continue;
      let changed = false;
      for (let n = start; n <= end && !changed; n++) changed = added.has(n);
      const one = [t];
      one.links = tokens.links; // 「[名前]: URL」形式のリンク定義は文書全体で共有されている
      html += `<div class="md-block${changed ? ' changed' : ''}">${window.marked.parser(one)}</div>`;
    }
    while (ri < removedAt.length) html += marker(removed.get(removedAt[ri++]));
    return window.DOMPurify.sanitize(html);
  }

  function normalizePath(p) {
    const out = [];
    for (const s of p.split('/')) {
      if (s === '..') out.pop();
      else if (s && s !== '.') out.push(s);
    }
    return out.join('/');
  }

  // HTML にした後の仕上げ。リポジトリ内の画像を表示できるようにし、リンクとコードの見た目を整える。
  function finishPreview(f, body) {
    // 危険な要素（<script> など）だけでできていたかたまりは、取り除いた後に中身が空になる。枠だけ残さない。
    for (const block of body.querySelectorAll('.md-block')) {
      if (!block.firstElementChild && !block.textContent.trim()) block.remove();
    }
    const dir = f.path.slice(0, f.path.lastIndexOf('/') + 1);
    const isExternal = (u) => /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(u);
    for (const img of body.querySelectorAll('img')) {
      const src = img.getAttribute('src') || '';
      if (!src || isExternal(src)) continue;
      let rel = src.split(/[?#]/)[0];
      try {
        rel = decodeURIComponent(rel);
      } catch {
        // 「%」をそのまま含むファイル名。書かれたとおりに使う
      }
      // 「/」始まりはリポジトリの先頭から、それ以外は Markdown のあるフォルダからのパスとして読む。
      const repoPath = rel.startsWith('/') ? normalizePath(rel) : normalizePath(dir + rel);
      img.src = `/api/raw?${new URLSearchParams({ path: repoPath })}`;
    }
    for (const a of body.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      if (/^(https?:|mailto:)/i.test(href)) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      } else {
        // リポジトリ内の別のファイルへのリンクは、この画面では開く先がない。押しても何も起きないようにする。
        a.removeAttribute('href');
        a.title = `${href}（プレビューでは開けません）`;
      }
    }
    if (window.hljs) {
      for (const code of body.querySelectorAll('pre code')) {
        const lang = (code.className.match(/language-([\w+#-]+)/) || [])[1];
        if (lang && window.hljs.getLanguage(lang)) window.hljs.highlightElement(code);
      }
    }
  }

  // ---------------------------------------------------------------- 差分の表

  // 1 行ぶんのコード。行の中で変わった範囲（w）があれば、そこだけ濃く塗る。
  function lineHtml(l, hi, li) {
    let inner;
    if (l.w && l.w[1] > l.w[0]) {
      inner = `${esc(l.s.slice(0, l.w[0]))}<span class="wd">${esc(l.s.slice(l.w[0], l.w[1]))}</span>${esc(l.s.slice(l.w[1]))}`;
    } else inner = esc(l.s);
    return `<span class="tx" data-k="${hi}:${li}">${inner}</span>${l.noeol ? '<span class="noeol"></span>' : ''}`;
  }

  // 変更後の側の行番号。押すと、エディタでその行を開く。
  // 変更前の側の番号は、今のファイルの行とは対応しないので押せるようにしない。
  function newNumCell(cls, l) {
    if (l.n == null) return `<td class="num${cls}" data-n=""></td>`;
    return `<td class="num go${cls}" data-n="${l.n}" title="${EDITOR_NAME} でこの行を開く"></td>`;
  }

  function unifiedHtml(f) {
    let h = '<table class="diff unified"><colgroup><col class="cn"><col class="cn"><col></colgroup><tbody>';
    f.hunks.forEach((hk, hi) => {
      h += `<tr class="hunk"><td class="num" colspan="2"></td><td class="code">${esc(hk.header)}</td></tr>`;
      hk.lines.forEach((l, li) => {
        const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx';
        h += `<tr class="${cls}"><td class="num" data-n="${l.o ?? ''}"></td>${newNumCell('', l)}<td class="code">${lineHtml(l, hi, li)}</td></tr>`;
      });
    });
    return `${h}</tbody></table>`;
  }

  // 左右に並べるときの行の組を作る。削除のかたまりと、直後の追加のかたまりを上から順に隣り合わせる。
  function splitRows(hk) {
    const L = hk.lines;
    const rows = [];
    let i = 0;
    while (i < L.length) {
      if (L[i].t === ' ') {
        rows.push([i, i]);
        i++;
        continue;
      }
      const dels = [];
      const adds = [];
      while (i < L.length && L[i].t === '-') dels.push(i++);
      while (i < L.length && L[i].t === '+') adds.push(i++);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push([dels[k] ?? null, adds[k] ?? null]);
    }
    return rows;
  }

  function splitHtml(f) {
    const cell = (hk, hi, li, side) => {
      if (li == null) return '<td class="num empty"></td><td class="code empty"></td>';
      const l = hk.lines[li];
      const cls = l.t === ' ' ? '' : ` ${side}`;
      const num = side === 'del' ? `<td class="num${cls}" data-n="${l.o}"></td>` : newNumCell(cls, l);
      return `${num}<td class="code${cls}">${lineHtml(l, hi, li)}</td>`;
    };
    let h = '<table class="diff split"><colgroup><col class="cn"><col><col class="cn"><col></colgroup><tbody>';
    f.hunks.forEach((hk, hi) => {
      h += `<tr class="hunk"><td class="num"></td><td class="code" colspan="3">${esc(hk.header)}</td></tr>`;
      for (const [a, b] of splitRows(hk)) h += `<tr>${cell(hk, hi, a, 'del')}${cell(hk, hi, b, 'add')}</tr>`;
    });
    return `${h}</tbody></table>`;
  }

  // 削除と追加が同じ行数で続くところは、上から順に「書き換え」とみなし、
  // 行の先頭と末尾の共通部分を除いた範囲を「行の中で変わったところ」として覚えておく。
  function pairChangedLines(f) {
    if (f._paired) return;
    f._paired = true;
    for (const hk of f.hunks) {
      const L = hk.lines;
      let i = 0;
      while (i < L.length) {
        if (L[i].t !== '-') {
          i++;
          continue;
        }
        const d0 = i;
        while (i < L.length && L[i].t === '-') i++;
        const a0 = i;
        while (i < L.length && L[i].t === '+') i++;
        if (a0 - d0 !== i - a0) continue;
        for (let k = 0; k < a0 - d0; k++) markChangedRange(L[d0 + k], L[a0 + k]);
      }
    }
  }

  const isWordChar = (c) => c !== undefined && /[\w$]/.test(c);
  function markChangedRange(a, b) {
    const x = a.s;
    const y = b.s;
    if (x.length > 2000 || y.length > 2000) return;
    const m = Math.min(x.length, y.length);
    let p = 0;
    while (p < m && x[p] === y[p]) p++;
    let q = 0;
    while (q < m - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q++;
    // 単語の途中で色が切れないよう、境界を単語の端まで広げる。
    while (p > 0 && isWordChar(x[p - 1]) && (isWordChar(x[p]) || isWordChar(y[p]))) p--;
    while (q > 0 && isWordChar(x[x.length - q]) && (isWordChar(x[x.length - q - 1]) || isWordChar(y[y.length - q - 1]))) q--;
    // 共通部分がインデントくらいしかない行は、行全体が変わったものとして塗り分けない。
    const indent = x.length - x.trimStart().length;
    if (Math.max(0, p - indent) + q < 3) return;
    a.w = [p, x.length - q];
    b.w = [p, y.length - q];
  }

  // ---------------------------------------------------------------- 色付け

  const EXT_LANG = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    vue: 'xml', svelte: 'xml', html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', plist: 'xml',
    css: 'css', scss: 'scss', less: 'less', json: 'json', jsonc: 'json', md: 'markdown', mdx: 'markdown',
    yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
    java: 'java', kt: 'kotlin', kts: 'kotlin', swift: 'swift', php: 'php', c: 'c', h: 'c', cc: 'cpp',
    cpp: 'cpp', hpp: 'cpp', cs: 'csharp', sh: 'bash', bash: 'bash', zsh: 'bash', sql: 'sql',
    graphql: 'graphql', gql: 'graphql', lua: 'lua', pl: 'perl', r: 'r', m: 'objectivec', mm: 'objectivec',
    diff: 'diff', patch: 'diff', mk: 'makefile',
  };
  const NAME_LANG = { makefile: 'makefile', gemfile: 'ruby', rakefile: 'ruby', dockerfile: 'dockerfile' };

  function langOf(f) {
    const name = f.path.slice(f.path.lastIndexOf('/') + 1).toLowerCase();
    const lang = NAME_LANG[name] || EXT_LANG[name.slice(name.lastIndexOf('.') + 1)];
    return lang && window.hljs && window.hljs.getLanguage(lang) ? lang : null;
  }

  // 色付けした HTML を行ごとに分ける。複数行にまたがる <span>（ブロックコメントなど）は、
  // 行の終わりで閉じて次の行の頭で開き直す。
  function splitHighlighted(html) {
    const out = [];
    const open = [];
    let cur = '';
    const re = /<span[^>]*>|<\/span>|\n|[^<\n]+/g;
    let m;
    while ((m = re.exec(html))) {
      const t = m[0];
      if (t === '\n') {
        out.push(cur + '</span>'.repeat(open.length));
        cur = open.join('');
      } else if (t === '</span>') {
        open.pop();
        cur += t;
      } else if (t[0] === '<') {
        open.push(t);
        cur += t;
      } else cur += t;
    }
    out.push(cur + '</span>'.repeat(open.length));
    return out;
  }

  // 色付け済みの要素の中で、文字の位置 s〜e を <span class="wd"> で囲む。
  function wrapRange(el, s, e) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const hits = [];
    let pos = 0;
    while (walker.nextNode() && pos < e) {
      const node = walker.currentNode;
      const from = Math.max(s, pos);
      const to = Math.min(e, pos + node.data.length);
      if (from < to) hits.push([node, from - pos, to - pos]);
      pos += node.data.length;
    }
    for (const [node, from, to] of hits) {
      let t = node;
      if (from > 0) t = t.splitText(from);
      if (to - from < t.data.length) t.splitText(to - from);
      const span = document.createElement('span');
      span.className = 'wd';
      t.replaceWith(span);
      span.appendChild(t);
    }
  }

  // 1 行ずつ色付けすると、複数行にまたがる構文（コメントや文字列）が崩れる。
  // そこでハンクごとに「変更前の並び」と「変更後の並び」をそれぞれまとめて色付けし、行に戻す。
  function highlightSection(sec) {
    const f = sec._file;
    const body = sec._body;
    if (!body._rendered || body._highlighted || !body.querySelector('table.diff')) return;
    const lang = langOf(f);
    if (!lang || f.lineCount > 8000) return;
    body._highlighted = true;
    const cells = new Map();
    for (const el of body.querySelectorAll('.tx')) {
      if (!cells.has(el.dataset.k)) cells.set(el.dataset.k, []);
      cells.get(el.dataset.k).push(el);
    }
    f.hunks.forEach((hk, hi) => {
      for (const side of ['old', 'new']) {
        const idx = [];
        hk.lines.forEach((l, li) => {
          if (side === 'old' ? l.t !== '+' : l.t !== '-') idx.push(li);
        });
        if (!idx.length) continue;
        let out;
        try {
          const src = idx.map((li) => hk.lines[li].s).join('\n');
          out = splitHighlighted(window.hljs.highlight(src, { language: lang, ignoreIllegals: true }).value);
        } catch {
          continue; // 色付けに失敗したハンクは、色なしのまま残す
        }
        idx.forEach((li, n) => {
          const l = hk.lines[li];
          // 変わっていない行は両方の並びに入るので、変更後の並びの結果だけを使う。
          if (side === 'old' && l.t !== '-') return;
          for (const el of cells.get(`${hi}:${li}`) || []) {
            el.innerHTML = out[n] ?? '';
            if (l.w && l.w[1] > l.w[0]) wrapRange(el, l.w[0], l.w[1]);
          }
        });
      }
    });
  }

  // 画面に入ったファイルから順に色付けする。1 回の処理が長引いて操作を止めないよう、1 件ずつ間を空ける。
  const onScreen = new Set();
  const queue = [];
  let draining = false;
  function queueHighlight(sec) {
    if (!window.hljs || queue.includes(sec)) return;
    queue.push(sec);
    if (draining) return;
    draining = true;
    const step = () => {
      const next = queue.shift();
      if (!next) {
        draining = false;
        return;
      }
      if (next.isConnected) highlightSection(next);
      setTimeout(step, 0);
    };
    setTimeout(step, 0);
  }
  const highlightWatcher = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          onScreen.add(e.target);
          queueHighlight(e.target);
        } else onScreen.delete(e.target);
      }
    },
    { root: main, rootMargin: '600px 0px' },
  );

  // 色付けのライブラリは外部の CDN から読む。読めない環境（オフラインなど）では色なしで表示する。
  function loadHighlighter() {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js';
    s.onload = () => {
      for (const sec of onScreen) queueHighlight(sec);
    };
    document.head.appendChild(s);
  }

  // ---------------------------------------------------------------- 全体の描画

  function topSection() {
    const top = main.getBoundingClientRect().top;
    for (const f of S.data?.files || []) {
      const sec = sections.get(f.path);
      if (!sec || sec.hidden) continue;
      const r = sec.getBoundingClientRect();
      if (r.bottom > top + 4) return { sec, offset: r.top - top };
    }
    return null;
  }

  function render(first) {
    const d = S.data;
    // 自動更新で描き直すときに、いま読んでいる場所がずれないよう、先頭に見えているファイルを覚えておく。
    const anchor = first ? null : topSection();

    renderCompare();
    renderSummary();
    renderTree();
    renderCommitButton();

    const keep = new Set();
    const order = [];
    for (const f of d.files) {
      let sec = sections.get(f.path);
      if (!sec) {
        sec = createSection();
        sections.set(f.path, sec);
      }
      sec._file = f;
      // 内容か表示の形が変わったファイルだけ中身を作り直す。変わっていないものは今の表示を使い回す。
      const sig = `${f.rev}|${prefs.view}|${S.preview.has(f.path) ? 'preview' : 'diff'}`;
      if (sec._sig !== sig) {
        sec._sig = sig;
        sec._body._rendered = false;
        sec._body.innerHTML = '';
        fillHead(sec);
      }
      syncState(sec);
      keep.add(f.path);
      order.push(sec);
    }
    for (const [p, sec] of sections) {
      if (keep.has(p)) continue;
      highlightWatcher.unobserve(sec);
      onScreen.delete(sec);
      sections.delete(p);
      S.open.delete(p);
      S.preview.delete(p);
    }

    if (!order.length) {
      // 開いた直後から差分が 0 件のときも案内を出す。並びが同じかどうかでは判断できない（どちらも空なので同じになる）。
      if (!filesEl.querySelector('.empty-state')) {
        filesEl.innerHTML =
          '<div class="empty-state"><h2>差分はありません</h2><div>上の「push 前／未コミット／ステージ済み／ブランチと比較」で、比べる範囲を変えられます。</div></div>';
      }
    } else {
      const same = filesEl.children.length === order.length && order.every((s, i) => filesEl.children[i] === s);
      if (!same) filesEl.replaceChildren(...order);
    }

    if (first) main.scrollTop = 0;
    else if (anchor && anchor.sec.isConnected) {
      const top = main.getBoundingClientRect().top;
      main.scrollTop += anchor.sec.getBoundingClientRect().top - top - anchor.offset;
    }
    markActive();
  }

  function markActive() {
    const cur = S.data ? topSection() : null;
    const path = cur ? cur.sec._file.path : null;
    for (const a of treeEl.querySelectorAll('a.item')) a.classList.toggle('active', a.dataset.path === path);
  }

  function scrollToFile(path) {
    const sec = sections.get(path);
    if (!sec || sec.hidden) return;
    main.scrollTop += sec.getBoundingClientRect().top - main.getBoundingClientRect().top;
    markActive();
  }

  // 開閉や確認済みを切り替えた後は、差分そのものは同じなので、状態だけを反映する。
  function refreshState(sec) {
    syncState(sec);
    renderSummary();
    renderTree();
    // 長いファイルの途中で畳むと、見出しが画面の上に消える。見出しが見える位置まで戻す。
    const top = main.getBoundingClientRect().top;
    const r = sec.getBoundingClientRect();
    if (r.top < top) main.scrollTop += r.top - top;
  }

  // ---------------------------------------------------------------- コミット

  // コミットの画面には、まだコミットしていない変更のあるファイルを並べる。
  // 最初は全部にチェックが入っていて、そのまま押せば全部をコミットする。外したファイルは次の機会に残る。
  const dlg = $('#commit-dlg');
  const unpicked = new Set(); // 利用者がチェックを外したパス
  let committing = false;

  const pendingFiles = () => S.data?.pending || [];
  // 競合が残っているファイルは、解決したかどうかをこの画面では判断できないので選ばせない。
  const pickable = (p) => p.status !== 'conflict';
  const pickedFiles = () => pendingFiles().filter((p) => pickable(p) && !unpicked.has(p.path));

  function renderCommitButton() {
    const btn = $('#btn-commit');
    const n = pendingFiles().length;
    // 起動したままの古いサーバーは、未コミットの一覧を返さない。コミットも受け付けないので、ボタンを出さない。
    btn.hidden = !Array.isArray(S.data.pending);
    btn.disabled = n === 0;
    $('#commit-count').textContent = n ? ` ${n}` : '';
    btn.title = n
      ? `まだコミットしていない変更が ${n} ファイルあります。押すと、コミットするファイルを選ぶ画面が開きます。`
      : 'まだコミットしていない変更はありません';
    if (dlg.open) renderCommitFiles();
  }

  function renderCommitFiles() {
    const list = pendingFiles();
    const viewed = new Set(S.data.files.filter(isViewed).map((f) => f.path));
    $('#commit-files').innerHTML = list.length
      ? list
          .map((p) => {
            const ok = pickable(p);
            const tags = [];
            if (!ok) tags.push('競合を解決してから');
            if (p.untracked) tags.push('未追跡');
            if (viewed.has(p.path)) tags.push('確認済み');
            return (
              `<label${ok ? '' : ' class="off"'}>` +
              `<input type="checkbox" data-path="${esc(p.path)}"${ok && !unpicked.has(p.path) ? ' checked' : ''}${ok ? '' : ' disabled'}>` +
              `<span class="st st-${p.status}" title="${STATUS_LABEL[p.status] || '競合'}">${STATUS_LETTER[p.status] || 'U'}</span>` +
              `<span class="p">${p.from ? `<span class="old">${esc(p.from)}</span> → ` : ''}${esc(p.path)}</span>` +
              tags.map((t) => `<span class="tag">${t}</span>`).join('') +
              '</label>'
            );
          })
          .join('')
      : '<div class="none">まだコミットしていない変更はありません。</div>';
    syncCommitCount();
  }

  function syncCommitCount() {
    const n = pickedFiles().length;
    $('#commit-picked').textContent = `（${n} / ${pendingFiles().length} 件を選択）`;
    const go = $('#commit-go');
    go.disabled = committing || n === 0;
    go.textContent = committing ? 'コミットしています…' : n ? `${n} ファイルをコミットする` : 'コミットする';
    $('#commit-cancel').disabled = committing;
  }

  function showCommitError(message) {
    const el = $('#commit-error');
    el.hidden = !message;
    el.textContent = message;
  }

  let toastTimer = 0;
  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 8000);
  }

  $('#btn-commit').addEventListener('click', () => {
    unpicked.clear();
    showCommitError('');
    const d = S.data;
    const where = d.branch ? `ブランチ ${d.branch}` : 'ブランチなし（detached HEAD）';
    $('#commit-where').textContent = `${where} にコミットします。チェックを付けたファイルの、今の内容が入ります。push はしません。`;
    renderCommitFiles();
    dlg.showModal();
    $('#commit-msg').focus();
  });
  $('#commit-cancel').addEventListener('click', () => dlg.close());
  // コミットの最中は、Esc で閉じさせない。結果を見られなくなるため。
  dlg.addEventListener('cancel', (e) => {
    if (committing) e.preventDefault();
  });
  $('#commit-form').addEventListener('click', (e) => {
    const pick = e.target.dataset?.pick;
    if (!pick) return;
    unpicked.clear();
    if (pick !== 'all') {
      const viewed = new Set(S.data.files.filter(isViewed).map((f) => f.path));
      for (const p of pendingFiles()) if (pick === 'none' || !viewed.has(p.path)) unpicked.add(p.path);
    }
    renderCommitFiles();
  });
  $('#commit-files').addEventListener('change', (e) => {
    const path = e.target.dataset?.path;
    if (path == null) return;
    if (e.target.checked) unpicked.delete(path);
    else unpicked.add(path);
    syncCommitCount();
  });
  $('#commit-msg').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      $('#commit-form').requestSubmit();
    }
  });
  $('#commit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (committing) return;
    const message = $('#commit-msg').value.trim();
    const paths = pickedFiles().map((p) => p.path);
    if (!message) {
      showCommitError('コミットメッセージを書いてください。');
      $('#commit-msg').focus();
      return;
    }
    if (!paths.length) return;
    committing = true;
    showCommitError('');
    syncCommitCount();
    try {
      const res = await fetch('/api/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, paths }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || 'コミットできませんでした。サーバーが応えていないか、古いままの可能性があります。');
      committing = false;
      dlg.close();
      $('#commit-msg').value = '';
      toast(`${out.count} ファイルをコミットしました（${out.sha}）。push はまだしていません。`);
      load(false);
    } catch (err) {
      committing = false;
      // git やコミット時のフックが断った理由を、そのまま見せる。
      showCommitError(err.message || 'コミットできませんでした。');
      syncCommitCount();
    }
  });

  $('#btn-refresh').addEventListener('click', () => load(false, true));

  // ---------------------------------------------------------------- 操作

  filesEl.addEventListener('click', (e) => {
    const num = e.target.closest('td.num.go');
    if (num) {
      // エディタ用の URL に移動しても、このページは閉じない。ブラウザがエディタを起動するだけ。
      window.location.href = editorUrl(num.closest('.file')._file, num.dataset.n);
      return;
    }
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const sec = t.closest('.file');
    if (!sec) return;
    const f = sec._file;
    if (t.dataset.act === 'toggle') {
      S.open.set(f.path, !isOpen(f));
      refreshState(sec);
    } else if (t.dataset.act === 'copy') {
      navigator.clipboard?.writeText(f.path).then(() => {
        t.textContent = '✓';
        setTimeout(() => (t.textContent = '⧉'), 1200);
      });
    } else if (t.dataset.act === 'preview') {
      if (S.preview.has(f.path)) S.preview.delete(f.path);
      else S.preview.add(f.path);
      S.open.set(f.path, true); // 畳んだまま切り替えても何も見えないので、開く
      render(false);
    } else if (t.dataset.act === 'show-big') {
      S.forceBig.add(f.path);
      sec._body._rendered = false;
      renderBody(sec);
    }
  });
  filesEl.addEventListener('change', (e) => {
    if (e.target.dataset.act !== 'viewed') return;
    const sec = e.target.closest('.file');
    setViewed(sec._file, e.target.checked);
    S.open.delete(sec._file.path); // 確認済みにしたら畳み、外したら開く（既定の動き）に戻す
    refreshState(sec);
  });

  $('#summary').addEventListener('click', (e) => {
    const act = e.target.dataset?.act;
    if (act !== 'collapse-all' && act !== 'expand-all') return;
    for (const f of S.data.files) S.open.set(f.path, act === 'expand-all');
    for (const sec of sections.values()) syncState(sec);
    main.scrollTop = 0;
    markActive();
  });

  treeEl.addEventListener('click', (e) => {
    const a = e.target.closest('a.item');
    if (!a) return;
    e.preventDefault();
    scrollToFile(a.dataset.path);
  });
  // <details> の開閉イベントは親に伝わらないので、キャプチャで受ける。
  treeEl.addEventListener(
    'toggle',
    (e) => {
      const dir = e.target.dataset?.dir;
      if (!dir) return;
      if (e.target.open) S.closedDirs.delete(dir);
      else S.closedDirs.add(dir);
    },
    true,
  );

  $('#filter').addEventListener('input', (e) => {
    S.filter = e.target.value.trim().toLowerCase();
    for (const sec of sections.values()) sec.hidden = !matchesFilter(sec._file);
    renderTree();
  });

  $('#mode').addEventListener('click', (e) => {
    const m = e.target.dataset?.mode;
    if (!m || m === prefs.mode) return;
    prefs.mode = m;
    savePrefs();
    load(true);
  });
  $('#view').addEventListener('click', (e) => {
    const v = e.target.dataset?.view;
    if (!v || v === prefs.view) return;
    prefs.view = v;
    savePrefs();
    if (S.data) render(false);
  });
  $('#compare').addEventListener('change', (e) => {
    if (e.target.id !== 'base') return;
    S.base = e.target.value;
    store.set(`ldiff:base:${S.refs.root}`, S.base);
    load(true);
  });
  $('#ctx').addEventListener('change', (e) => {
    prefs.ctx = e.target.value;
    savePrefs();
    load(false);
  });
  $('#ws').addEventListener('change', (e) => {
    prefs.ws = e.target.checked;
    savePrefs();
    load(false);
  });
  $('#btn-sidebar').addEventListener('click', () => {
    prefs.sidebar = !prefs.sidebar;
    savePrefs();
    document.body.classList.toggle('no-sidebar', !prefs.sidebar);
  });
  $('#btn-theme').addEventListener('click', () => {
    prefs.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    savePrefs();
    applyTheme();
  });

  let ticking = false;
  main.addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      markActive();
    });
  });

  // j / k で次・前のファイルへ、v でいま先頭にあるファイルの確認済みを切り替える。
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    if (!S.data || dlg.open || !['j', 'k', 'v'].includes(e.key)) return;
    const visible = S.data.files.filter((f) => !sections.get(f.path)?.hidden);
    const cur = topSection();
    const i = cur ? visible.indexOf(cur.sec._file) : -1;
    if (e.key === 'v' && cur) {
      setViewed(cur.sec._file, !isViewed(cur.sec._file));
      S.open.delete(cur.sec._file.path);
      refreshState(cur.sec);
    } else if (e.key === 'j' && visible[i + 1]) scrollToFile(visible[i + 1].path);
    else if (e.key === 'k') {
      // 見出しより下まで読み進めているときは、まず今のファイルの先頭に戻る。
      if (cur && cur.offset < -4) scrollToFile(cur.sec._file.path);
      else if (visible[i - 1]) scrollToFile(visible[i - 1].path);
    }
  });

  // ---------------------------------------------------------------- 起動

  async function init() {
    // URL で比べる範囲を指定できる（例: /?mode=uncommitted）。リンクを渡す側が、見てほしい範囲を選べるようにするため。
    const params = new URLSearchParams(location.search);
    if (['unpushed', 'branch', 'uncommitted', 'staged'].includes(params.get('mode'))) prefs.mode = params.get('mode');
    applyTheme();
    document.body.classList.toggle('no-sidebar', !prefs.sidebar);
    $('#ctx').value = prefs.ctx;
    $('#ws').checked = prefs.ws;
    try {
      const res = await fetch('/api/refs', { cache: 'no-store' });
      S.refs = await res.json();
      if (!res.ok) throw new Error(S.refs.error);
    } catch (e) {
      showError(`リポジトリの情報を取得できませんでした。\n${e.message || ''}`);
      setStatus('err');
      return;
    }
    // 比較元は URL でも指定できる（例: /?mode=branch&base=abc1234）。ブランチ名のほか、コミットのハッシュも使える。
    // 「この作業を始める前のコミット」と比べるリンクを渡せるようにするため。
    const saved = store.get(`ldiff:base:${S.refs.root}`, null);
    S.base = params.get('base') || (S.refs.branches.includes(saved) ? saved : S.refs.defaultBase);
    S.viewed = store.get(`ldiff:viewed:${S.refs.root}`, {});
    pruneViewed();
    loadHighlighter();
    await load(true);
    // 画面を見ているあいだだけ、数秒おきに取り直す。エディタで保存した変更がそのまま反映される。
    setInterval(() => {
      if (!document.hidden && !loading) load(false);
    }, 2500);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !loading) load(false);
    });
  }

  init();
})();

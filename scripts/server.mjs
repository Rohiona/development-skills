#!/usr/bin/env node
// ローカル差分ビューア
// git の差分を JSON にして返し、ブラウザで PR の差分画面のように表示する。
// 依存パッケージなし。Node 18 以上と git があれば動く。

import http from 'node:http';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HELP = `ローカル差分ビューア

使い方:
  node server.mjs [リポジトリのパス] [オプション]

オプション:
  -C, --repo <path>   対象のリポジトリ（省略時は今いるディレクトリ）
  -b, --base <ref>    比較元のブランチ（省略時は origin の既定ブランチ）
  -p, --port <n>      待ち受けるポート（省略時は 4983。使用中なら次の番号を試す）
      --no-open       ブラウザを自動で開かない
  -h, --help          この説明を表示する

裏で動かしたままにする使い方:
      --ensure        このリポジトリ用のサーバーが動いていなければ裏で起動し、URL だけを出力して終わる。
                      動いていればその URL を出力する。ポートはリポジトリごとに決まった番号になる。
                      ブラウザは開かない（開くときは --open を付ける）。
      --stop          --ensure で起動した、このリポジトリ用のサーバーを止める
      --idle-exit <分> 指定した分数のあいだ画面からの要求がなければ、自分で終了する
`;

// git が空のツリーに割り当てる固定のハッシュ。コミットが 1 つもないリポジトリの比較元に使う。
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
// 未追跡ファイルを読み込む上限。これを超えるものは中身を出さない。
const UNTRACKED_MAX_BYTES = 1024 * 1024;
const UNTRACKED_MAX_FILES = 500;

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

let ROOT;
try {
  ROOT = execFileSync('git', ['-C', opts.repo, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
} catch {
  console.error(`git のリポジトリではありません: ${path.resolve(opts.repo)}`);
  process.exit(1);
}

const ROOT_REAL = realpathSync(ROOT);
// Markdown のプレビュー用に、リポジトリの中のファイルを返す窓口がある。
// 返すのは Markdown と、その中から参照される画像だけに限る。
const MARKDOWN_RE = /\.(md|mdx|markdown)$/i;
const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const IMAGE_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
};

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

function parseArgs(argv) {
  const o = {
    repo: process.cwd(),
    port: 4983,
    base: null,
    open: true,
    help: false,
    ensure: false,
    stop: false,
    forceOpen: false,
    strictPort: false,
    idleExit: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--no-open') o.open = false;
    else if (a === '--open') o.forceOpen = true;
    else if (a === '--ensure') o.ensure = true;
    else if (a === '--stop') o.stop = true;
    else if (a === '--strict-port') o.strictPort = true;
    else if (a === '--idle-exit') o.idleExit = Number(argv[++i]) || 0;
    else if (a === '-C' || a === '--repo') o.repo = argv[++i];
    else if (a === '-b' || a === '--base') o.base = argv[++i];
    else if (a === '-p' || a === '--port') o.port = Number(argv[++i]);
    else if (!a.startsWith('-')) o.repo = a;
    else {
      console.error(`不明なオプションです: ${a}\n`);
      process.stdout.write(HELP);
      process.exit(1);
    }
  }
  if (!o.repo || !Number.isInteger(o.port) || o.port < 1 || o.port > 65535) {
    process.stdout.write(HELP);
    process.exit(1);
  }
  return o;
}

// ---------------------------------------------------------------- git

// シェルを通さずに git を実行する。利用者の git 設定で出力の形が変わらないよう、
// パスの 8 進エスケープ（日本語のファイル名が読めなくなる）は切っておく。
// literal: パスを書かれたとおりの文字列として扱う（「*」や「[」を含むファイル名を、パターンと解釈させない）。
function git(argv, { literal = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotePath=false', ...(literal ? ['--literal-pathspecs'] : []), ...argv],
      {
        cwd: ROOT,
        maxBuffer: 1024 * 1024 * 1024,
        encoding: 'utf8',
        // 画面は数秒おきに差分を取りに来る。そのたびに git がインデックスを書き換えようとすると、
        // 利用者が同時に実行した git のコマンドとぶつかる。読むだけの処理では書き換えさせない。
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        // コミット時のフックは、失敗の理由を標準出力に書くことがある。どちらも伝える。
        const said = [stderr, stdout].map((s) => (s || '').trim()).filter(Boolean).join('\n');
        reject(new Error(said || err.message));
      },
    );
  });
}

// 参照をコミットのハッシュに直す。存在しなければ null。
// 「-」で始まる文字列は git のオプションとして解釈されるので受け付けない。
async function resolveCommit(ref) {
  if (!ref || ref.startsWith('-')) return null;
  try {
    return (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || null;
  } catch {
    return null;
  }
}

async function detectDefaultBase() {
  if (opts.base && (await resolveCommit(opts.base))) return opts.base;
  try {
    const r = (await git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).trim();
    if (r && (await resolveCommit(r))) return r;
  } catch {
    // origin/HEAD が設定されていないリポジトリ。下の候補を順に試す。
  }
  for (const c of ['origin/main', 'origin/master', 'origin/develop', 'main', 'master', 'develop']) {
    if (await resolveCommit(c)) return c;
  }
  return 'HEAD';
}

async function currentBranch() {
  try {
    return (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
  } catch {
    return ''; // ブランチを指していない（detached HEAD）
  }
}

// 今のブランチの push 先（origin/feature/x のような上流ブランチ）。設定されていないか、
// リモート側で消えていて参照できないときは null。
async function upstreamOf() {
  try {
    const up = (await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])).trim();
    return up && (await resolveCommit(up)) ? up : null;
  } catch {
    return null;
  }
}

async function getRefs() {
  const out = await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes']);
  const branches = out.split('\n').filter((b) => b && !b.endsWith('/HEAD'));
  return {
    root: ROOT,
    repo: path.basename(ROOT),
    defaultBase: await detectDefaultBase(),
    branches,
    pid: process.pid, // --stop が止める相手を知るために返す
  };
}

// ---------------------------------------------------------------- 差分の組み立て

async function buildDiff(q) {
  const head = await resolveCommit('HEAD');
  const branch = await currentBranch();
  let target;
  let withUntracked = true;
  let base = null;
  let mergeBase = null;
  let commits = [];
  let mode = q.mode;
  let hasUpstream = false;

  if (mode === 'staged') {
    target = ['--cached'];
    withUntracked = false;
  } else if (mode === 'uncommitted' || !head) {
    mode = 'uncommitted';
    target = [head || EMPTY_TREE];
  } else {
    if (mode === 'unpushed') {
      // push したときにリモートへ届く変更を見せる。比べる相手は、今のブランチの push 先（上流ブランチ）の
      // 最後に push した状態。一度も push していないブランチには push 先がないので、ブランチ全体が
      // これから届く変更になる。そのときは既定の比較元から分岐した後のすべてを見せる。
      const up = await upstreamOf();
      hasUpstream = up !== null;
      base = up ?? (await detectDefaultBase());
    } else {
      mode = 'branch';
      base = q.base && (await resolveCommit(q.base)) ? q.base : await detectDefaultBase();
    }
    const baseSha = await resolveCommit(base);
    // PR と同じく「分岐した時点」と比べる。比較元だけに入った変更は差分に出さない。
    try {
      mergeBase = (await git(['merge-base', baseSha, head])).trim() || baseSha;
    } catch {
      mergeBase = baseSha; // 履歴がつながっていない場合は比較元そのものと比べる
    }
    target = [mergeBase];
    // 日時は「3 分前」のような相対表記にしない。時間がたつだけで応答が変わり、
    // 画面が「差分が変わった」と判断して描き直してしまうため。
    const log = await git([
      'log',
      '-n',
      '300',
      '--date=format:%Y-%m-%d %H:%M',
      '--format=%h%x1f%s%x1f%an%x1f%ad',
      `${mergeBase}..${head}`,
    ]);
    commits = log
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [sha, subject, author, when] = l.split('\x1f');
        return { sha, subject, author, when };
      });
  }

  const raw = await git([
    'diff',
    '--no-color',
    '--no-ext-diff',
    '-M',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    `--unified=${q.ctx}`,
    ...(q.ws ? ['-w'] : []),
    ...target,
    '--',
  ]);
  let files = parseDiff(raw);

  let untrackedOmitted = 0;
  if (withUntracked) {
    const u = await readUntracked();
    untrackedOmitted = u.omitted;
    files = files.concat(u.files).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  return {
    root: ROOT,
    repo: path.basename(ROOT),
    branch,
    head: head ? head.slice(0, 7) : null,
    mode,
    base,
    hasUpstream,
    mergeBase: mergeBase ? mergeBase.slice(0, 7) : null,
    commits,
    untrackedOmitted,
    // どの範囲を見ていても、コミットできるのは「まだコミットしていない変更」なので、別に数えて返す。
    pending: await readPending(),
    totals: {
      files: files.length,
      additions: files.reduce((n, f) => n + f.additions, 0),
      deletions: files.reduce((n, f) => n + f.deletions, 0),
    },
    files,
  };
}

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

// git が引用符で囲んだパス（"..." の形。タブや引用符を含むとき）を元に戻す。
function unquotePath(p) {
  if (!p.startsWith('"')) return p;
  const body = p.slice(1, p.endsWith('"') ? -1 : undefined);
  const bytes = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') {
      for (const b of Buffer.from(c, 'utf8')) bytes.push(b);
      continue;
    }
    const n = body[++i];
    const simple = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
    if (n in simple) bytes.push(simple[n]);
    else if (/[0-7]/.test(n)) {
      bytes.push(parseInt(body.slice(i, i + 3), 8));
      i += 2;
    } else for (const b of Buffer.from(n, 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

// 「--- a/path」「+++ b/path」から接頭辞を外す。空白を含むパスには git が末尾にタブを付ける。
function stripSide(s, prefix) {
  const p = unquotePath(s.replace(/\t$/, ''));
  if (p === '/dev/null') return null;
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

// unified diff のテキストを、ファイルごと・ハンクごとの構造に直す。
// ハンクの中身は @@ 行の行数で数えて読む。中身が「--- 」や「diff --git」で始まる行でも、
// ヘッダーと取り違えないようにするため。
function parseDiff(text) {
  const lines = text.split('\n');
  const files = [];
  let f = null;
  let hunk = null;
  let oldLeft = 0;
  let newLeft = 0;
  let oldNo = 0;
  let newNo = 0;
  let start = 0;
  let digest = null;

  const finish = (end) => {
    if (!f) return;
    f.path = f.newPath ?? f.oldPath ?? f.fallbackPath ?? '(不明なパス)';
    if (f.status !== 'renamed' && f.status !== 'copied') delete f.oldPath;
    else if (f.oldPath === f.path) delete f.oldPath;
    delete f.newPath;
    delete f.fallbackPath;
    // rev は表示の作り直しを判断するための値（前後の行数が変わっても変わる）。
    // hash は「確認済み」の判定に使う値で、変更行だけから作る。前後の行数の設定を変えても、
    // 確認済みの印が外れないようにするため。
    f.rev = sha1(lines.slice(start, end).join('\n'));
    f.hash = digest.digest('hex');
    files.push(f);
    f = null;
    hunk = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0];
      const s = line.slice(1);
      if (c === '+') {
        hunk.lines.push({ t: '+', n: newNo++, s });
        newLeft--;
        f.additions++;
        digest.update(line + '\n');
      } else if (c === '-') {
        hunk.lines.push({ t: '-', o: oldNo++, s });
        oldLeft--;
        f.deletions++;
        digest.update(line + '\n');
      } else if (c === '\\') {
        const last = hunk.lines[hunk.lines.length - 1];
        if (last) last.noeol = true;
      } else {
        hunk.lines.push({ t: ' ', o: oldNo++, n: newNo++, s });
        oldLeft--;
        newLeft--;
      }
      continue;
    }

    if (line.startsWith('diff --git ')) {
      finish(i);
      start = i;
      digest = crypto.createHash('sha1');
      f = { status: 'modified', binary: false, additions: 0, deletions: 0, hunks: [] };
      // 「a/X b/X」は前半と後半が同じ長さになる。空白を含むパスでも切れ目を誤らない。
      const rest = line.slice('diff --git '.length);
      const quoted = rest.match(/^"a\/(.*)" "b\/(.*)"$/);
      if (quoted) f.fallbackPath = unquotePath(`"${quoted[2]}"`);
      else if ((rest.length - 5) % 2 === 0) f.fallbackPath = rest.slice(2, 2 + (rest.length - 5) / 2);
      continue;
    }
    if (!f) continue;

    if (line.startsWith('@@ ')) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (!m) continue;
      oldNo = Number(m[1]);
      newNo = Number(m[3]);
      oldLeft = m[2] === undefined ? 1 : Number(m[2]);
      newLeft = m[4] === undefined ? 1 : Number(m[4]);
      hunk = { header: line, lines: [] };
      f.hunks.push(hunk);
      continue;
    }
    if (line.startsWith('\\')) {
      const last = hunk?.lines[hunk.lines.length - 1];
      if (last) last.noeol = true;
      continue;
    }

    if (line.startsWith('new file mode')) f.status = 'added';
    else if (line.startsWith('deleted file mode')) f.status = 'deleted';
    else if (line.startsWith('rename from ')) {
      f.status = 'renamed';
      f.oldPath = unquotePath(line.slice('rename from '.length));
    } else if (line.startsWith('rename to ')) f.newPath = unquotePath(line.slice('rename to '.length));
    else if (line.startsWith('copy from ')) {
      f.status = 'copied';
      f.oldPath = unquotePath(line.slice('copy from '.length));
    } else if (line.startsWith('copy to ')) f.newPath = unquotePath(line.slice('copy to '.length));
    else if (line.startsWith('old mode ')) f.oldMode = line.slice('old mode '.length);
    else if (line.startsWith('new mode ')) f.newMode = line.slice('new mode '.length);
    else if (line.startsWith('--- ')) {
      const p = stripSide(line.slice(4), 'a/');
      if (p !== null && f.oldPath === undefined) f.oldPath = p;
    } else if (line.startsWith('+++ ')) {
      const p = stripSide(line.slice(4), 'b/');
      if (p !== null && f.newPath === undefined) f.newPath = p;
    } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) f.binary = true;

    // 中身のない変更（バイナリ、名前だけの変更、権限だけの変更）も、
    // 内容が変われば「確認済み」が外れるようにヘッダーを判定の材料に含める。
    if (!line.startsWith('@@') && !line.startsWith('--- ') && !line.startsWith('+++ ')) digest.update(line + '\n');
  }
  finish(lines.length);
  return files;
}

// git diff には出てこない未追跡ファイルを、全行が追加されたファイルとして並べる。
// .gitignore で無視されているものは含めない。
async function readUntracked() {
  const out = await git(['ls-files', '--others', '--exclude-standard', '-z']);
  const names = out.split('\0').filter(Boolean);
  const files = [];
  let omitted = 0;
  for (const name of names) {
    if (files.length >= UNTRACKED_MAX_FILES) {
      omitted++;
      continue;
    }
    const abs = path.join(ROOT, name);
    let st;
    try {
      st = await fs.lstat(abs);
    } catch {
      continue; // 一覧を取ってから読むまでの間に消えた
    }
    if (st.isDirectory()) continue; // 入れ子になった別のリポジトリ

    const f = {
      path: name,
      status: 'added',
      untracked: true,
      binary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
    };
    if (st.isSymbolicLink()) {
      const linkTo = await fs.readlink(abs).catch(() => '');
      setAddedLines(f, [linkTo], true);
      f.rev = f.hash = sha1(`link\0${linkTo}`);
    } else if (st.size > UNTRACKED_MAX_BYTES) {
      f.note = `ファイルが大きいため中身を表示していません（${(st.size / 1024 / 1024).toFixed(1)} MB）`;
      f.rev = f.hash = sha1(`big\0${st.size}\0${st.mtimeMs}`);
    } else {
      const buf = await fs.readFile(abs).catch(() => null);
      if (!buf) continue;
      f.rev = f.hash = sha1(buf);
      if (buf.subarray(0, 8000).includes(0)) f.binary = true;
      else if (buf.length > 0) {
        const text = buf.toString('utf8');
        const noeol = !text.endsWith('\n');
        const ls = text.split('\n');
        if (!noeol) ls.pop();
        setAddedLines(f, ls, noeol);
      }
    }
    files.push(f);
  }
  return { files, omitted };
}

function setAddedLines(f, ls, noeol) {
  const lines = ls.map((s, i) => ({ t: '+', n: i + 1, s }));
  if (noeol && lines.length) lines[lines.length - 1].noeol = true;
  f.additions = lines.length;
  f.hunks = [{ header: `@@ -0,0 +1,${lines.length} @@`, lines }];
}

// ---------------------------------------------------------------- コミット

// まだコミットしていない変更のあるファイル（ステージ済み・未ステージ・未追跡）。
// 画面のコミットボタンは、この一覧から選ばれたものをコミットする。
async function readPending() {
  const out = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = out.split('\0');
  const list = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const item = { path: entry.slice(3), status: 'modified' };
    // 名前の変更とコピーは、次の区切りに元のパスが入っている。
    if ('RC'.includes(x) || 'RC'.includes(y)) item.from = parts[++i];
    if (item.path.endsWith('/')) continue; // 入れ子になった別のリポジトリ。差分の画面にも出していない
    if (x === '?') {
      item.status = 'added';
      item.untracked = true;
    } else if (x === 'U' || y === 'U' || (x === y && 'AD'.includes(x))) item.status = 'conflict';
    else if (x === 'D' || y === 'D') item.status = 'deleted';
    else if (x === 'R' || y === 'R') item.status = 'renamed';
    else if (x === 'C' || y === 'C') item.status = 'copied';
    else if (x === 'A') item.status = 'added';
    list.push(item);
  }
  return list;
}

// 利用者に見せて直してもらう種類の失敗。HTTP では 400 で返す。
class UserError extends Error {}

// 選ばれたファイルの、今の内容をコミットする。選ばれなかったファイルは、ステージ済みでもコミットに入れない。
async function commitFiles(message, paths) {
  const pending = await readPending();
  const byPath = new Map(pending.map((p) => [p.path, p]));
  // 画面を開いてからコミットするまでの間に、変更が取り消されたファイルは外す。
  // 一覧にあるパスしか git に渡さないので、リポジトリの外のパスを指定されても何も起きない。
  const chosen = [...new Set(paths)].filter((p) => byPath.has(p));
  if (!chosen.length) throw new UserError('コミットできる変更がありません。画面を更新して、もう一度選んでください。');
  const conflict = chosen.find((p) => byPath.get(p).status === 'conflict');
  if (conflict) throw new UserError(`競合が残っているファイルは、ここからはコミットできません: ${conflict}`);

  // 名前を変えたファイルは、元の名前が消えたことも一緒にコミットする。
  const sources = chosen.filter((p) => byPath.get(p).status === 'renamed').map((p) => byPath.get(p).from);
  const spec = [...chosen, ...sources];
  await git(['add', '-A', '--', ...chosen], { literal: true });
  // 元の名前は、たいていもうステージ済みで、git add に渡すと「そんなファイルはない」と断られる。
  // ステージがまだの場合だけ意味があるので、断られても先へ進む。
  for (const from of sources) await git(['add', '-A', '--', from], { literal: true }).catch(() => {});
  // 全部を選んだときは、ふつうのコミットにする。マージの途中でもコミットできるようにするため
  // （ファイルを指定したコミットは、マージの途中では git が受け付けない）。
  const all = chosen.length === pending.length;
  await git(['commit', '-m', message, ...(all ? [] : ['--only', '--', ...spec])], { literal: true });
  return { sha: (await git(['rev-parse', '--short', 'HEAD'])).trim(), count: chosen.length };
}

// リポジトリからの相対パスを、実際のファイルの場所に直す。
// 「../」やシンボリックリンクでリポジトリの外に出るパスと、.git の中は null を返して読ませない。
async function resolveInRepo(rel) {
  if (!rel || rel.includes('\0') || path.isAbsolute(rel)) return null;
  if (rel.split(/[\\/]/).includes('.git')) return null;
  let real;
  try {
    real = await fs.realpath(path.resolve(ROOT_REAL, rel));
  } catch {
    return null;
  }
  return real.startsWith(ROOT_REAL + path.sep) ? real : null;
}

// ---------------------------------------------------------------- HTTP

// 画面は数秒おきに差分を取りに来る。同じ条件の計算が重なったら 1 回にまとめる。
const inflight = new Map();
function buildDiffOnce(q) {
  const key = JSON.stringify(q);
  if (!inflight.has(key)) {
    inflight.set(
      key,
      buildDiff(q).finally(() => inflight.delete(key)),
    );
  }
  return inflight.get(key);
}

function sendJson(req, res, status, obj) {
  const body = JSON.stringify(obj);
  const etag = `"${sha1(body)}"`;
  // 内容が前回と同じなら本体を送らない。画面側は 304 を受けたら何も描き直さない。
  if (status === 200 && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    ETag: etag,
  });
  res.end(body);
}

// この画面が自分で送った要求かどうか。ブラウザは POST に送り元（Origin）を必ず付けるので、
// それがこのサーバー自身であることを確かめる。別のサイトからの要求は、送り元が違うのでここで落ちる。
function sentFromThisPage(req) {
  if (req.headers.origin !== `http://${req.headers.host}`) return false;
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return false;
  return (req.headers['content-type'] || '').startsWith('application/json');
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('要求が大きすぎます。'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ボタンを続けて押されても、コミットは 1 つずつ行う。
let committing = null;
async function commitOnce(message, paths) {
  if (committing) throw new UserError('前のコミットがまだ終わっていません。少し待ってから、もう一度押してください。');
  committing = commitFiles(message, paths);
  try {
    return await committing;
  } finally {
    committing = null;
  }
}

let lastRequestAt = Date.now();

const server = http.createServer(async (req, res) => {
  lastRequestAt = Date.now();
  try {
    // このサーバーはソースコードを返す。外部のサイトが別名でこのポートを指して
    // 中身を読み出すのを防ぐため、Host が自分のマシンを指す要求だけに応える。
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'POST' && url.pathname === '/api/commit') {
      // リポジトリを書き換える要求は、この画面から送られたものだけを受ける。
      // ブラウザで開いている別のサイトが、このポートに向けてコミットさせるのを防ぐ。
      if (!sentFromThisPage(req)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        body = null;
      }
      const message = typeof body?.message === 'string' ? body.message.trim() : '';
      const paths = Array.isArray(body?.paths) ? body.paths.filter((p) => typeof p === 'string') : [];
      if (!message) {
        sendJson(req, res, 400, { error: 'コミットメッセージを書いてください。' });
        return;
      }
      try {
        sendJson(req, res, 200, await commitOnce(message, paths));
      } catch (e) {
        // git やコミット時のフックが断った理由は、そのまま画面に出す。
        sendJson(req, res, e instanceof UserError ? 400 : 422, { error: e.message });
      }
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end('method not allowed');
      return;
    }

    if (url.pathname === '/api/refs') {
      sendJson(req, res, 200, await getRefs());
      return;
    }
    if (url.pathname === '/api/diff') {
      const ctxRaw = url.searchParams.get('ctx');
      const ctx = ctxRaw === 'all' ? 1000000 : Math.min(Math.max(parseInt(ctxRaw ?? '3', 10) || 0, 0), 1000000);
      const mode = url.searchParams.get('mode');
      sendJson(
        req,
        res,
        200,
        await buildDiffOnce({
          mode: ['unpushed', 'branch', 'uncommitted', 'staged'].includes(mode) ? mode : 'unpushed',
          base: url.searchParams.get('base') || '',
          ctx,
          ws: url.searchParams.get('ws') === '1',
        }),
      );
      return;
    }
    if (url.pathname === '/api/file') {
      // Markdown のプレビューに使う、変更後のファイルの中身。
      // 「ステージ済み」を見ているときはステージした内容を、それ以外は今のファイルを返す。
      const rel = url.searchParams.get('path') || '';
      if (!MARKDOWN_RE.test(rel)) {
        sendJson(req, res, 400, { error: 'Markdown のファイルだけを表示できます。' });
        return;
      }
      let text = null;
      if (url.searchParams.get('mode') === 'staged') {
        text = await git(['show', `:${rel}`]).catch(() => null);
      } else {
        const real = await resolveInRepo(rel);
        const stat = real ? await fs.stat(real).catch(() => null) : null;
        if (stat && stat.size > PREVIEW_MAX_BYTES) {
          sendJson(req, res, 413, { error: 'ファイルが大きいため、プレビューを表示できません。' });
          return;
        }
        if (stat) text = await fs.readFile(real, 'utf8');
      }
      if (text === null) {
        sendJson(req, res, 404, { error: 'ファイルが見つかりません。' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(text);
      return;
    }
    if (url.pathname === '/api/raw') {
      // Markdown から相対パスで参照される画像。
      const rel = url.searchParams.get('path') || '';
      const type = IMAGE_TYPES[rel.slice(rel.lastIndexOf('.') + 1).toLowerCase()];
      const real = type ? await resolveInRepo(rel) : null;
      const body = real ? await fs.readFile(real).catch(() => null) : null;
      if (!body) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        // SVG は中にスクリプトを書ける。この URL を直接開かれても実行されないようにする。
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      });
      res.end(body);
      return;
    }
    const st = STATIC[url.pathname];
    if (st) {
      const body = await fs.readFile(path.join(PUBLIC_DIR, st[0]));
      res.writeHead(200, { 'Content-Type': st[1], 'Cache-Control': 'no-cache' });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (e) {
    sendJson(req, res, 500, { error: e.message });
  }
});

// ---------------------------------------------------------------- 裏で動かす（--ensure / --stop）

// リポジトリごとに決まったポートを使う。置き場所から番号を決めるので、
// 起動し直しても URL が変わらず、ブラウザに保存した「確認済み」の印も引き継がれる。
// 番号がほかのリポジトリや別のプログラムと重なったときは、続く番号を順に試す。
const ENSURE_PORT_BASE = 47000;
const ENSURE_PORT_SPAN = 2000;
const ENSURE_TRIES = 20;
const ensureFirstPort = () => ENSURE_PORT_BASE + (parseInt(sha1(ROOT).slice(0, 8), 16) % ENSURE_PORT_SPAN);

// ポートの状態を調べる。空いているか、このツールが動いているか（そのときはリポジトリと pid が分かる）、
// 別の何かが使っているか。
function probe(p) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: p, path: '/api/refs', timeout: 800 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve({ free: false, info: JSON.parse(body) });
        } catch {
          resolve({ free: false, info: null });
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', (e) => resolve({ free: e.code === 'ECONNREFUSED', info: null }));
  });
}

async function findRunning() {
  const first = ensureFirstPort();
  let freePort = null;
  for (let p = first; p < first + ENSURE_TRIES; p++) {
    const r = await probe(p);
    if (r.info && r.info.root === ROOT) return { port: p, pid: r.info.pid, freePort };
    if (r.free && freePort === null) freePort = p;
  }
  return { port: null, pid: null, freePort };
}

async function ensureRunning() {
  const found = await findRunning();
  let p = found.port;
  if (p === null) {
    if (found.freePort === null) {
      console.error('空いているポートが見つかりませんでした。');
      process.exit(1);
    }
    p = found.freePort;
    // 親（このコマンド）が終わっても動き続けるよう、切り離して起動する。
    // 誰も見なくなったサーバーが残り続けないよう、8 時間要求がなければ自分で終了させる。
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        '--repo',
        ROOT,
        '--port',
        String(p),
        '--strict-port',
        '--no-open',
        '--idle-exit',
        '480',
        ...(opts.base ? ['--base', opts.base] : []),
      ],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const r = await probe(p);
      up = Boolean(r.info && r.info.root === ROOT);
    }
    if (!up) {
      console.error('サーバーを起動できませんでした。');
      process.exit(1);
    }
  }
  const url = `http://localhost:${p}`;
  console.log(url);
  if (opts.forceOpen) openBrowser(url);
}

async function stopRunning() {
  const found = await findRunning();
  if (found.port === null || !found.pid) {
    console.log('このリポジトリ用のサーバーは動いていません。');
    return;
  }
  process.kill(found.pid, 'SIGTERM');
  console.log(`止めました: http://localhost:${found.port}`);
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, args, () => {});
}

if (opts.ensure || opts.stop) {
  if (opts.stop) await stopRunning();
  else await ensureRunning();
  // ブラウザを開くコマンドを投げ終えてから終わる
  await new Promise((r) => setTimeout(r, opts.forceOpen ? 300 : 0));
  process.exit(0);
}

// ---------------------------------------------------------------- 起動

if (opts.idleExit > 0) {
  // 画面は見えているあいだ数秒おきに取りに来る。要求が途絶えたら、もう見られていないとみなす。
  setInterval(() => {
    if (Date.now() - lastRequestAt > opts.idleExit * 60 * 1000) process.exit(0);
  }, 60 * 1000).unref();
}

let port = opts.port;
let tries = 0;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && !opts.strictPort && tries++ < 20) {
    port++;
    server.listen(port, '127.0.0.1');
    return;
  }
  console.error(`サーバーを起動できませんでした: ${e.message}`);
  process.exit(1);
});
server.on('listening', () => {
  const url = `http://localhost:${port}`;
  console.log(`差分を表示しています: ${url}`);
  console.log(`リポジトリ: ${ROOT}`);
  console.log('止めるときは Ctrl+C を押してください。');
  if (opts.open) openBrowser(url);
});
// 自分のマシンからの接続だけを受ける。同じネットワークの他の端末からは見えない。
server.listen(port, '127.0.0.1');

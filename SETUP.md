# 導入手順（Claude Code が読んで実行する）

この手順は、Claude Code などの LLM が読んで、その環境に合わせて実行するためのもの。人は、このリポジトリを clone してから「development-skills の SETUP.md の手順で導入して」と頼む。

## 守ること

- 導入先に元からあるスキル・hook・設定を、確かめずに消したり上書きしたりしない。同じ名前のものがあれば中身を比べ、違いをユーザーに見せて、置き換えるかを聞く。置き換えるときは、元のものをゴミ箱に移す。
- `~/.claude/settings.json` と `~/.claude/CLAUDE.md` は、ファイル全体を書き換えず、必要な箇所だけを足す。足す前に、足す内容をユーザーに見せる。
- 環境によって、パス・使っているエージェント・入っているツールが違う。この手順が合わないところは、ユーザーに聞いて合わせる。

以下、このリポジトリの場所を `<repo>` と書く（おすすめは `~/Projects/development-skills`）。

## 1. スキルをリンクする

`<repo>/skills/` の下のフォルダを 1 つずつ、`~/.claude/skills/<フォルダ名>` へシンボリックリンクする。

- `~/.claude/skills` 自体をリンクにはしない。導入先に元からあるスキルと共存させるため。
- リンクにするのは、`git pull` だけで導入先も新しくなるようにするため。導入先でスキルを直したときも、このリポジトリの差分に出る。

Codex も使う環境では、Codex が読む場所にもリンクする。Codex を使うかどうかは、ユーザーに聞く。

| スキル | Codex 用のリンク先 |
|---|---|
| `worktree` | `~/.agents/skills/worktree` |
| `pr-adr-comments` | `~/.codex/skills/pr-adr-comments` |

## 2. hook をリンクして、settings.json に配線する

`<repo>/hooks/` の下のファイルを 1 つずつ、`~/.claude/hooks/<ファイル名>` へシンボリックリンクする。

リンクしただけでは hook は動かない。`~/.claude/settings.json` の `hooks` に、次の内容を足す。同じ `command` がすでにあれば足さない。`UserPromptSubmit` や `PreToolUse` の配列がすでにあれば、その中に足す。

```json
"UserPromptSubmit": [
  {
    "hooks": [
      { "type": "command", "command": "python3 ~/.claude/hooks/japanese-reply-reminder.py" }
    ]
  }
],
"PreToolUse": [
  {
    "matcher": "Bash",
    "hooks": [
      { "type": "command", "command": "python3 ~/.claude/hooks/check-worktree-path.py" }
    ]
  }
]
```

## 3. CLAUDE.md に節を足す

`~/.claude/CLAUDE.md` に、次の 2 つの節を足す。ファイルがなければ作る。同じ見出しの節がすでにあれば、中身を比べて違いをユーザーに見せ、どちらにするかを聞く。

- 「返答の書き方」の節は、返答を短くする決まりの本体。hook（japanese-reply-reminder）はこれを毎回念押しするだけなので、この節がないと返答は短くならない。
- 「差分の URL」の節は、ファイルを変えたときに local-diff スキルを使わせるためのもの。

````markdown
## 返答の書き方

返答は短くする。一度読んで分かる長さを優先する。

1. 最初の1〜2文で結論を書き、聞かれたことに直接答える。
2. 聞かれていない補足・背景・選択肢は書かない。必要そうなら「詳しく説明しますか？」と一言だけ添える。
3. 1つの返答で扱う話題は1つにする。できるだけ5行以内に収める。少し超える程度ならよいが、大きく超えそうなら話題を減らす。
4. 主語を必ず書く（「ボタンが消える」ではなく「設定画面の保存ボタンが表示されなくなる」）。
5. 専門用語はなるべく使わない。使うときは一言で言い換える。

詳しい説明を求められたときだけ、`tsutaeru` スキル（`~/.claude/skills/tsutaeru/SKILL.md`）の手順で組み立てる。

## ファイルを変更したら差分の URL を載せる

git リポジトリのファイルを追加・変更・削除した返答では、完了を報告する前に `local-diff` スキル（`~/.claude/skills/local-diff/SKILL.md`）の手順でローカルの差分サーバーを起動し、報告の最後にその URL を載せる。push する前に、差分を自分の目で確認するため。

ファイルを変更していない返答と、git リポジトリの外だけを変更した返答では行わない。
````

## 4. 前提のツールを確かめる

次のツールがあるかを確かめる。足りないものは、どのスキルが動かないかをユーザーに伝える。ユーザーに聞かずにインストールはしない。

| ツール | 使うもの | ないとき |
|---|---|---|
| Python 3（`python3`） | 2 つの hook、worktree の `status.py` | hook が動かない |
| `uv` | memory（chromadb を uv 経由で動かす） | memory スキルが動かない |
| Node.js（`node`） | local-diff | local-diff スキルが動かない |
| Codex CLI（`codex`） | codex | codex スキルが動かない |
| Graphviz（`dot`）、Noto Sans CJK JP（なくてもよい） | graphviz-diagram-drawer | 図を SVG にできない。フォントだけないときは、ほかの日本語フォントで描かれ、配置が少しずれることがある |

## 5. 動くことを確かめる

- 作ったリンクが、すべて `<repo>` の中を指していること（`ls -l`）。
- `~/.claude/settings.json` が JSON として読めること（`python3 -m json.tool ~/.claude/settings.json`）。
- hook が動くこと。
  - `echo '{}' | python3 ~/.claude/hooks/japanese-reply-reminder.py` が、`additionalContext` を含む JSON を出す。
  - check-worktree-path は、決まりと違うパスの `git worktree add` を渡すと `deny` を返す。
- 最後に、何をリンクし、何を足したかをユーザーに報告する。設定と CLAUDE.md は、新しく始めたセッションから効くことも伝える。

## 更新するとき・外すとき

- **更新**：`<repo>` で `git pull` する。スキルや hook が増えていれば、1 と 2 をやり直す。
- **外す**：このリポジトリを指すリンクだけを外す。`find ~/.claude ~/.agents ~/.codex -maxdepth 3 -type l -lname "<repo>/*"` で一覧を出し、ユーザーに見せてから消す。settings.json に足した hook と、CLAUDE.md に足した節も外すかを聞く。

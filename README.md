# development-skills

Claude Code の自作スキルと hooks を、ほかの環境へ持ち運ぶためのリポジトリ。`~/.claude` の下にリンクを張って使う。

## 構成

| フォルダ | 中身 | 展開先 |
|---|---|---|
| `skills/codex` | Codex CLI にコード生成・編集・レビューを任せるスキル | `~/.claude/skills/` |
| `skills/local-diff` | push 前の変更を、プルリクエストの差分画面のような見た目でブラウザに出すスキル | `~/.claude/skills/` |
| `skills/memory` | セッションをまたぐ記録と、意味の近さでの検索（SQLite + ChromaDB） | `~/.claude/skills/` |
| `skills/pr-adr-comments` | PR の差分に、変更の理由を説明する ADR インラインコメントを作る・付ける | `~/.claude/skills/`（Codex でも使うなら `~/.codex/skills/` にもリンク） |
| `skills/readme-scope` | README に何を書き、何を書かないかを決める | `~/.claude/skills/` |
| `skills/tsutaeru` | 日本語の文章を、伝わる順に組み立ててから、意味を変えずに自然な言い回しへ整える | `~/.claude/skills/` |
| `skills/worktree` | git のワークツリーの置き場所（`~/Projects/.worktrees/<リポジトリ名>/<ブランチ名>`）と、作り方・片付け方 | `~/.claude/skills/`（Codex でも使うなら `~/.agents/skills/` にもリンク） |
| `hooks/check-worktree-path.py` | `git worktree add` / `move` の作り先が worktree スキルの決まりと違えば、正しいパスを示して止める hook | `~/.claude/hooks/` |
| `hooks/japanese-reply-reminder.py` | 送信のたびに「日本語で、結論から、短く、主語を書いて返答する」という指示を足す hook | `~/.claude/hooks/` |

## 導入手順

```bash
git clone git@github-personal:Rohiona/development-skills.git && cd development-skills
./install.sh          # ~/.claude へリンクを張る（同じ名前のものがあれば飛ばす。置き換えるときは --force）
```

`install.sh` は、フォルダ丸ごとではなく、スキルや hook を 1 つずつ `~/.claude` の下へリンクする。

- 導入先に元からあるスキルや hooks と共存できる。
- このリポジトリを `git pull` すれば、リンク先も新しくなる。
- 導入先でスキルを直すと、このリポジトリの `git diff` に出るので、そのままコミットできる。
- アンインストールは、`install.sh` の最後に表示される `find` のコマンドで、このリポジトリを指すリンクだけを外す。

### hooks の配線

`install.sh` は `~/.claude/settings.json` を書き換えない。使う hook を、次のように `hooks` に足す。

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

japanese-reply-reminder は、会話が長くなって前半が英語で要約されても返答が英語にならないよう、いちばん新しい位置に指示を置く。返答の書き方の決まりそのものは `~/.claude/CLAUDE.md` に書き、この hook はそれを毎回念押しするだけにする。

## 前提ツール

| ツール | 使うスキル | 無い場合 |
|---|---|---|
| Codex CLI（`codex`） | codex | codex スキルが動かない |
| `uv` + Python 3 | memory（chromadb を uv 経由で動かす）、japanese-reply-reminder | memory スキルと hook が動かない |
| Node.js | local-diff | local-diff が動かない |

## Memory について

このリポジトリにあるのは仕組みだけで、記録したデータは含めない。データは `~/.claude-mem/` などリポジトリの外に置き、`.gitignore` でも DB のファイルを除外している。

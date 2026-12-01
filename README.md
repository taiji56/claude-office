# Claude Office

Claude Code の動きを「会社のオフィス」として見せて、画面から指示も出せるアプリです（Windows 用）。

![パンクレコーズ](public/img/punk-records.jpg)

- **社長室**: 社長（あなた）と秘書がいます。終わった案件の報告が「報告待ちトレイ」に届きます。報告は VOICEVOX で読み上げられます。
- **会議室**: 進行中のセッション（案件）がテーブルになり、ディレクター（メインのエージェント）が座ります。「📣 ディレクターを呼ぶ」で、新しい案件を画面から頼めます。
- **執務フロア**: サブエージェント（エージェント定義）1 つにつき社員 1 人の席があります。呼ばれると会議室のテーブルへ歩いていきます。同時に何か所かで呼ばれると、分身して見えます。「📇 社員図鑑」で、それぞれの役割と、できることを見られます。
- **パンクレコーズ**: 会社の知識を置く図書館です（Obsidian の保管庫のノートを開きます）。
- **予定表**: スケジュール実行のタスクの予定と、実際に動いた時間を表示します。▶ を押すと、そのタスクを今すぐ実行します。
- **会話**: 秘書・ディレクター・社員と画面から話せます。秘書に「〇〇をやって」と頼むと、秘書がディレクターを呼んで仕事を渡します。

Node.js だけで動きます（npm でパッケージを入れる必要はありません）。会話と案件は、裏でコマンド版の Claude Code（`claude -p`）を動かして処理します。

## セットアップ

1. 次のものを用意します。
   - [Node.js](https://nodejs.org)（LTS 版）
   - Claude Code（デスクトップアプリかコマンド版）
   - Git for Windows（Claude Code のフックが使う `curl` と bash が入っています）
   - [VOICEVOX](https://voicevox.hiroshiba.jp)（読み上げを使う場合だけ）
2. このリポジトリを置きます（例: `C:\dev\claude-office`）。

   ```powershell
   git clone https://github.com/taiji56/claude-office.git C:\dev\claude-office
   ```

3. セットアップを実行します。

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File C:\dev\claude-office\setup.ps1
   ```

   セットアップがすることは次の 3 つです。
   - この PC 専用の設定 `local.json` を見本から作ります。
   - Claude Code のフックを `~/.claude/settings.json` に足します。書きかえる前に控えを作ります。
   - デスクトップに「Claude Office」のショートカットを作ります。

4. `local.json` を自分の PC に合わせて直します（下の「設定」を見てください）。
5. 画面から会話や案件を使うときは、ターミナルで `claude` を起動し、`/login` でログインしておきます。コマンド版は、デスクトップアプリとは別にログインが要ります。
6. デスクトップの「Claude Office」をダブルクリックすると開きます。ブラウザなら http://localhost:4519 です。

## 設定

| ファイル | 中身 | Git |
|---|---|---|
| `local.json` | この PC 専用の設定。仕事の場所（`workplaces`）と、Obsidian の保管庫（`punkRecords`）。`roles.json` の同じ項目を上書きします。パスの先頭の `~` はユーザーのフォルダになります | 入れない |
| `roles.json` | チームと社員の名簿（`staff` の `agent` がエージェント定義の名前、`name` が社員の名前）、秘書やディレクターの名前、テーブルの数 | 入れる |
| `departments.json` | 案件を部署に分ける決まり（作業フォルダやセッション名に含まれる文字） | 入れる |

- **仕事の場所（`workplaces`）**: 「ディレクターを呼ぶ」で選ぶ場所です。`cwd` のフォルダで Claude Code が動きます。そのフォルダの `CLAUDE.md` とスキルに従って仕事をします。
- **社員**: `~/.claude/agents` にエージェント定義を足すと、名簿になくても「新人（名前まだ）」として社員図鑑に出ます。名前とチームは `roles.json` の `staff` に書きます。
- **記録**: 会話・出来事・案件の記録は `data/` に置きます。Git には入れません。

## しくみ（どこから情報を取っているか）

- `~/.claude/sessions/*.json`: 今開いている Claude Code のプロセス
- `~/.claude/projects/<フォルダ>/<セッションID>.jsonl`: 会話の記録。最後に使ったツールと、最後の返事（報告）を読みます
- `~/.claude/projects/.../subagents/`: サブエージェントの種類、頼まれた仕事、終わったかどうか
- `%LOCALAPPDATA%\Claude-Data\...\claude-code-sessions\`: デスクトップアプリのセッション名と、スケジュール実行の一覧
- フック（`/api/event`）: 案件の開始と終了、社員の出勤と退勤を、すぐに画面へ伝えます

## ファイル

- `server.js`: サーバー本体
- `chat.js`: 秘書・ディレクター・社員との会話
- `cases.js`: 新しい案件と、スケジュールの今すぐ実行
- `staff.js`: 社員図鑑
- `public/`: 画面
- `public/img/`: 画面で使う絵
- `assets/raw/`: 絵の元の素材
- `tools/`: 素材を切り分ける道具と、フックを足す道具

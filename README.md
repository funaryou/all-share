## ローカル開発手順（2026-12-11 実測）

[API 契約](./docs/api-contract.md)を参照してください。

リポジトリルートで `bun install` 済みを前提とします。既存のローカル DB と R2 の状態（`apps/api/.wrangler/state`）を変更せず、一時ディレクトリに隔離して起動する手順です。特に記載がない限り、各コマンドの開始ディレクトリはリポジトリルートです。

1. 一時ディレクトリを用意し、出力された絶対パスを控えます。API 用の別端末でも同じパスを使用します。

   ```bash
   ISO="$(mktemp -d)"
   echo "$ISO"
   ```

   `mktemp -d` は絶対パスを返します。出力例は `/var/folders/.../T/tmp.XXXXXXXXXX` です。

2. 空の隔離 DB にマイグレーションを適用します。サブシェルにするため、作業中のディレクトリはリポジトリルートのままです。

   ```bash
   (cd apps/api && ./node_modules/.bin/wrangler d1 migrations apply allshare-db --local --persist-to "$ISO")
   ```

   `migrations/` 配下の SQL がすべて対象です。

3. 適用結果を確認します。

   ```bash
   (cd apps/api && ./node_modules/.bin/wrangler d1 migrations list allshare-db --local --persist-to "$ISO")
   (cd apps/api && ./node_modules/.bin/wrangler d1 execute allshare-db --local --persist-to "$ISO" --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
   ```

4. API と Web をループバックで起動します。開始ディレクトリはどちらもリポジトリルートです。API 用の端末には、手順1で控えた絶対パスを設定します。

   API 用端末:

   ```bash
   ISO="<手順1で表示された絶対パス>"
   cd apps/api
   ./node_modules/.bin/wrangler dev --local --persist-to "$ISO" --ip 127.0.0.1 --port 8787
   ```

   Web 用端末:

   ```bash
   cd apps/web
   ./node_modules/.bin/next dev -H 127.0.0.1 -p 3000
   ```

5. 確認用の端末で HTTP 応答を確認します。

   ```bash
   curl -s -w '\nHTTP_STATUS:%{http_code}\n' http://127.0.0.1:8787/
   curl -s -w '\nHTTP_STATUS:%{http_code}\n' http://127.0.0.1:8787/api/users
   curl -s -w '\nHTTP_STATUS:%{http_code}\n' http://127.0.0.1:8787/api/shares
   curl -s -w '\nHTTP_STATUS:%{http_code}\n' http://127.0.0.1:8787/api/files
   curl -s -o /dev/null -w 'HTTP_STATUS:%{http_code}\n' http://127.0.0.1:3000/
   ```

   実測時の出力例は次のとおりです。`created_at` と `updated_at` の時刻は実行時に変わります。

   ```text
   $ curl -s -w '\nHTTP_STATUS:%{http_code}\n' http://127.0.0.1:8787/
   {"message":"Hello from Hono + Cloudflare Workers!"}
   HTTP_STATUS:200

   $ curl -s -w '\nHTTP_STATUS:%{http_code}\n' http://127.0.0.1:8787/api/users
   [{"id":1,"name":"Alice","email":"alice@example.com","created_at":"2026-12-11 02:50:43","updated_at":"2026-12-11 02:50:43"},{"id":2,"name":"Bob","email":"bob@example.com","created_at":"2026-12-11 02:50:43","updated_at":"2026-12-11 02:50:43"}]
   HTTP_STATUS:200

   $ curl -s -w '\nHTTP_STATUS:%{http_code}\n' http://127.0.0.1:8787/api/shares
   [{"id":1,"user_id":1,"title":"Hello World","content":"初めての共有です！","created_at":"2026-12-11 02:50:43","updated_at":"2026-12-11 02:50:43","user_name":"Alice"},{"id":2,"user_id":2,"title":"リンク集","content":"便利なリンクをまとめました","created_at":"2026-12-11 02:50:43","updated_at":"2026-12-11 02:50:43","user_name":"Bob"}]
   HTTP_STATUS:200

   $ curl -s -w '\nHTTP_STATUS:%{http_code}\n' http://127.0.0.1:8787/api/files
   []
   HTTP_STATUS:200

   $ curl -s -o /dev/null -w 'HTTP_STATUS:%{http_code}\n' http://127.0.0.1:3000/
   HTTP_STATUS:200
   ```

6. 確認後、各端末で `Ctrl-C` を押してプロセスを停止し、一時ディレクトリを削除します。

   ```bash
   rm -rf "<手順1で表示された絶対パス>"
   ```

## サンプルデータの扱い

- `migrations/seed.sql` は `0001_initial.sql` と同じディレクトリにあるため、`d1 migrations apply` で自動適用されます。個別の `bun run db:seed` は不要です。
- 適用後は `users` に Alice と Bob、`shares` に 2 件が入り、`d1_migrations` に両ファイル名が記録されます。
- `seed.sql` を再実行しても `INSERT OR IGNORE` により重複しません。
- サンプルデータを消す場合は、隔離用の一時ディレクトリを削除します。既存ローカル DB のデータは触りません。

## 注意事項

- `package.json` の `bun run dev` / `bun run db:migrate` / `bun run db:seed` は `--persist-to` を渡さないため、既定の `apps/api/.wrangler` にある既存ローカル DB を対象にします。既存状態を変更しない場合は上記の直接コマンドを使用してください。
- `wrangler dev` は `--persist-to` を指定しても `apps/api/.wrangler/tmp` に一時バンドルを書き込みます。DB と R2 の state ファイルは変更しません。
- R2 への書き込み（`/api/files/:key` の POST / DELETE）は未検証です。読み取り一覧のみ確認しています。

## API の動作検証

リポジトリルートで `bun run test:api` を実行すると、API の動作を自動で確認できます。一時ディレクトリにだけ既存のマイグレーションを適用し、Wrangler をループバックで起動して、サンプルルートや DB を参照するルートが成功することと、存在しないルートが 404 を返すことを調べます。HTTP ステータスと応答内容の両方を見て、期待と異なれば非 0 で終了します。

ポートは Wrangler が空きポートから選ぶので、同じコマンドを同時に走らせても干渉しません。既存のローカル DB や R2、リモートには書き込みません。終了時や途中で中断したときは、起動したプロセスと一時ディレクトリを片付けます。

サンプルルートの確認は `scripts/test-api.mjs` の `sampleChecks` にまとめてあります。サンプルルートをなくすタスクで、このブロックを削除してください。

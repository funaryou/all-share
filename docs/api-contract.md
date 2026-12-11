## AllShare API契約

更新日 2026-12-11。実装に向けた叩き台です。

## 位置付け

T02 の整理に使用したローカル共有資料です。[実装計画](../../tasks/plan.md)、[タスク一覧](../../tasks/todo.md)、[API草案](../../doc/materials/memo/APImemo.md)、[回答反映メモ](../../doc/materials/memo/api-design-pending-decisions.md)、[質問一覧](../../doc/materials/memo/api-design-questions.md)、[GETエラー方針](../../doc/materials/memo/api-get-error-review.md)

草案のパスは論理パスとして扱います。登録だけ T04 で実装パス `POST /api/auth/register` を決定しました。その他の実装用共通プレフィックス、ホスト、プロトコルは未確定です。

## 共通契約

- IDは正の安全整数で、上限は `9,007,199,254,740,991` です。日時はUTCのISO 8601です。
- 対象はリソース名とIDで指定します（例: `repositories/{repositoryId}`）。パスパラメータ名はcamelCaseです。
- 本文なしの更新成功は `204`、非公開取得は存在を隠す `404` です。共有リンクを解決できない場合も一律 `404` です。取得時の画面分岐はステータスで行い、エラー本文は API ごとに必要に応じて定義します。登録の作成成功は `201` を T04 で決定しました。その他の作成成功ステータスは未確定です。
- 作成要求は再送キーで重複を防ぎます。同一操作の再送では同じキーを使い、同じキーで内容が異なる要求は拒否します。登録では `Idempotency-Key` ヘッダーに UUID を必須とし、DB の一意制約と同一トランザクションで扱います（後述）。その他の作成 API のキー送付形式と保持期間は未確定です。
- 配列は全置換に揃えます。省略は変更なし、空配列は明示設定の全解除、`null` は入力エラー、`allowed: null` は明示設定の解除として扱う案です。元の草案への反映は未完了です。新規作成に「変更なし」の意味はありません。
- リポジトリ作成時にowner情報、`default`、`GUEST`、初期ルートを一体で作り、再送しても重複しません。`rootDirectoryId` は草案の作成応答の直下と、詳細応答の `repository` 内に記載されています。ルートは削除・移動できません。

## 旧版との差分（参考）

API 草案に反映したパスと型の修正です。

| 対象 | 旧版 | 現状 |
|---|---|---|
| リポジトリ作成 | `POST repositories/store` | `POST repositories` |
| リポジトリ設定変更 | `PATCH repositories/setting` | `PATCH repositories/{repositoryId}` |
| ロール追加 | `POST repositories/{repositoryId}/role` | `POST repositories/{repositoryId}/roles` |
| ロール更新 | `PATCH repositories/{repositoryId}/role` | `PATCH repositories/{repositoryId}/roles/{roleId}` |
| ディレクトリ削除 | `PATCH repositories/{repositoryId}/directories/{directoryId}` | `DELETE repositories/{repositoryId}/directories/{directoryId}` |
| 投稿の削除 | `PATCH repositories/{repositoryId}/contents/{contentId}` | `DELETE repositories/{repositoryId}/contents/{contentId}` |
| コンテンツ権限 | `GET repositories/{repositoryId}/contents/{contentId}permissions` | `GET repositories/{repositoryId}/contents/{contentId}/permissions` |
| 投稿の作成 | `POST repositories/{repositoryId}/directories/{directoryId}/content` | `POST repositories/{repositoryId}/directories/{directoryId}/contents` |
| 認証応答のID | 文字列型 | `id: number` に統一 |

更新の `PATCH` と削除の `DELETE` は、ディレクトリも投稿も異なる操作です。ディレクトリ作成の `directoryId` が親を指すかは明記されておらず、親ID明記または `parentDirectoryId` の案があり未確定です。共有リンクの対象指定も、`repositoryId` などの3ID形式と `targetType` と `targetId` の案が並び未確定です。

## 登録・ログイン・現在ユーザー

同期後の草案から読み取れる範囲です。

- 登録（T04 実装済み）: `POST /api/auth/register`、認証不要で、Cookie は発行しません。要求は `RegisterRequest`（`user`、`email`、`password`、`checkPassword`）、成功は `201` で応答は `RegisterResponse`（`user` 内の正の整数 `id`、`name`、`icon` の文字列）です。
- 登録の検証: `Origin` は必須で、デプロイ設定 `ALLOWED_ORIGINS`（カンマ区切り）がある場合はその一覧のみ、未設定時はローカル初期値 `http://127.0.0.1:3000` と `http://localhost:3000` のみ許可します。リクエスト先ホストや `X-Forwarded-Host` からは決めません。本番では実 Web Origin を `ALLOWED_ORIGINS` に設定します（ローカル初期値と混同しません）。`Content-Type: application/json`（文字コード指定可）必須、JSON 本文は 8192 バイト以下、`Idempotency-Key` は UUID 必須です。メールはトリム後に小文字正規化し形式・長さ（254 文字以下）を検証、名前はトリム後 1〜64 文字、パスワードはトリムも変換もせず 15〜128 文字（暫定値）とし、`checkPassword` との完全一致を検証します。SQL はバインドのみで、資格情報をログや応答に含めません。
- 登録のエラー: `{ "error": { "code": "...", "message": "..." } }` 形式です。入力不正・形式・長さは `400 INVALID_INPUT`、確認パスワード不一致は `400 PASSWORD_MISMATCH`、`Idempotency-Key` 不正は `400 INVALID_IDEMPOTENCY_KEY`、許可外・欠落 `Origin` は `403 ORIGIN_NOT_ALLOWED`、本文超過は `413 PAYLOAD_TOO_LARGE`、`Content-Type` 不一致は `415 UNSUPPORTED_MEDIA_TYPE`、正規化メール重複（資格情報のない既存サンプルユーザーのメールを含む、大小違い含む）は `409 EMAIL_ALREADY_REGISTERED`、同一キーで内容が異なる再送は `409 IDEMPOTENCY_KEY_REUSED`、想定外は `500 INTERNAL_ERROR`（詳細を返しません）。同一キー・同一内容の再送は元の `201` と同一の `user` を返します。再送照合は登録時の名前スナップショット・正規化メールと既存の遅いハッシュへの検証で行い、パスワードの高速ダイジェストは保存しません。
- パスワード保存: Argon2id（OWASP Password Storage Cheat Sheet の最小構成 `m=19456` KiB=19 MiB、`t=2`、`p=1`、ランダム salt 16 バイト、`dkLen=32`）を `@noble/hashes/argon2.js` の `argon2idAsync` で計算し、パラメータ付きの自己記述文字列で `users.password_hash` に保存します。ハッシュ・検証は `apps/api/src/password.ts` に小さくまとめ、T05 ログインで再利用します。ローカル（`wrangler dev --local`）では動作確認済みです。Cloudflare Workers の公開環境検証は未実施です（CPU 時間は Free 10ms / Paid 既定 30 秒、メモリ 128MB。19MiB の Argon2id が予算に収まるかは公開配信時のプラン・CPU 予算で確認が必要です）。
- セッションの準備（T04 は発行しません）: D1 `sessions` テーブルだけを用意します（`token_hash` は不透明トークンの SHA-256 ダイジェストを主キー、`user_id` 外部キー、`created_at`、`expires_at`、`last_used_at`、`revoked_at`）。T05 では Cookie を発行します。本番 Cookie は `Secure` + `HttpOnly` + `SameSite=Lax` + `Path=/`（詳細6の `__Host-` 接頭辞案と整合）。開発用 HTTP の例外は本番設定と分離して T05 で決めます。期限は詳細6の提案どおり絶対 8 時間・無操作 30 分を暫定値として T05/T06 が引き継ぎます。Web は T07 で同一オリジンの `/api` リバースプロキシを前提とし、T04 では Web を変更しません。
- サンプル API の撤去: 未認証の `GET /api/users`、`/api/shares`、`/api/files` と配下は削除し `404` を返します。`GET /` は維持し、R2 バインディングは T25 が隔離ローカルで検証できるよう設定だけ残します（公開経路は設けません）。既存 `users`・`shares`・R2 データは削除しません。サンプルユーザーは `password_hash` が NULL のまま維持され、そのメールは再登録できません。
- ログイン: `POST auth/login`、認証不要です。要求は `email` と `password`、応答は `user` 内の `id`、`name`、`icon` で、IDは `number` です。T05 で実装します。`password_hash` が NULL の既存サンプルユーザーは資格情報がないためログインできません。
- 現在ユーザー: `GET auth/me/`、認証必須です。応答は `user` 内の `id`、`iconUrl`、`userName`、`userProfile` です。未認証と期限切れは `401` です。
- 登録・ログイン応答の `name`、`icon` と現在ユーザー応答の `userName`、`iconUrl`、`userProfile` は表記が異なり、統一方法は未確定です。ログアウトのパスは草案になく未確定です。

## 不足している機能とタスク対応

| 不足している機能 | 対応タスク |
|---|---|
| ログアウト | T05 |
| リポジトリの一覧取得 | T11 |
| コメント一覧の取得と返信 | T39、T40 |
| メンバー招待の発行と受諾、owner譲渡の申請と受諾 | T23、T24 |
| フォルダ・投稿の任意移動と、削除に伴う子のルート移動 | T35、T36 |
| ゴミ箱への移動、一覧、復元 | T34、T37 |
| 複数対象の一括操作 | T38 |
| 投稿の検索、他者向けプロフィールの取得 | T42、T41 |
| 転送の開始・完了、添付の追加・解除、ファイル取得とプレビュー、引用の登録、ファイル破棄と参照の整合 | T26〜T31 |
| 共有リンクの失効とGUESTでの閲覧 | T32、T33 |

## 未確定事項

- T04 で決定済み: サーバー管理セッション（DB のダイジェスト管理）+ Cookie 方式の準備、Argon2id 保存、登録の実装パス・検証・エラー、Web と API は T07 で同一オリジン `/api` リバースプロキシ接続。フォルダ優先とページ上限は T13 で決定します。
- 公開配信・本番運用条件は未確定です: 本番の実 Web Origin と `ALLOWED_ORIGINS` の値、Cloudflare のプランと CPU 予算（Argon2id 19MiB が収まるか未検証）、Cookie の開発用 HTTP 例外の分離方法（T05）、登録 `Idempotency-Key` の保持期間と掃除、ログイン試行の制限（T05 以降）を含みます。
- 保存先と環境変数の既定値、分割転送の初期採用は T25 で、引用の権限と引用元削除時の扱いは T29 で決定します。
- GUESTリンクの対象範囲、ログインと受諾の要否、期限の既定値は T32 で、元の親がない場合の復元は T34 で、一括操作の部分成功と最大件数は T38 で決定します。
- その他の作成 API の再送キー形式と保持期間、共有リンクの入力形式、ディレクトリ作成の親指定、ログイン・現在ユーザーの表記統一とエラー応答、ログアウトは未確定です。

## 根拠

- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)（Argon2id 19MiB/2回/並列1、ソルト）
- [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)（サーバー管理セッション、トークンのハッシュ保存、Cookie 属性）
- [OWASP CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)（`Origin` 検証。T04 では登録に適用し、認証後の状態変更要求への CSRF トークン要否は T05 以降で検討します）
- [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)（CPU 時間・メモリ 128MB。公開環境での Argon2id の予算適合は未検証）

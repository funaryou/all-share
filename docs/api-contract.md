## AllShare API契約

更新日 2026-12-11。実装に向けた叩き台です。

## 位置付け

T02 の整理に使用したローカル共有資料です。[実装計画](../../tasks/plan.md)、[タスク一覧](../../tasks/todo.md)、[API草案](../../doc/materials/memo/APImemo.md)、[回答反映メモ](../../doc/materials/memo/api-design-pending-decisions.md)、[質問一覧](../../doc/materials/memo/api-design-questions.md)、[GETエラー方針](../../doc/materials/memo/api-get-error-review.md)

草案のパスは論理パスとして扱います。登録だけ T04 で実装パス `POST /api/auth/register` を決定しました。その他の実装用共通プレフィックス、ホスト、プロトコルは未確定です。

## 共通契約

- IDは正の安全整数で、上限は `9,007,199,254,740,991` です。日時はUTCのISO 8601です。
- 対象はリソース名とIDで指定します（例: `repositories/{repositoryId}`）。パスパラメータ名はcamelCaseです。
- 本文なしの更新成功は `204`、非公開取得は存在を隠す `404` です。共有リンクを解決できない場合も一律 `404` です。取得時の画面分岐はステータスで行い、エラー本文は API ごとに必要に応じて定義します。登録の作成成功は `201` を T04 で決定しました。その他の作成成功ステータスは未確定です。
- 作成要求は再送キーで重複を防ぎます。同一操作の再送では同じキーを使い、同じキーで内容が異なる要求は拒否します。登録では `Idempotency-Key` ヘッダーに UUID を必須とし、DB の一意制約と同一トランザクションで扱います（後述）。リポジトリ作成（T09）も同じく UUID を必須とし、actor とキーの組で一意にします。その他の作成 API のキー送付形式と保持期間は未確定です。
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
- セッション（T04 で準備、T05 で発行）: D1 `sessions` テーブルを用います（`token_hash` は不透明トークンの SHA-256 ダイジェストを主キー、`user_id` 外部キー、`created_at`、`expires_at`、`last_used_at`、`revoked_at`）。トークンは暗号乱数 32 バイトを base64url（43 文字）で表し、DB には生バイトの SHA-256（hex）のみを保存します（Web Crypto と Hono cookie helper を使用、`node:crypto` 互換フラグは使いません）。絶対期限は作成から 8 時間（`expires_at = created_at + 8時間`、`last_used_at` は作成時は `created_at` と同値）とし、無操作 30 分の判定は T06 が `last_used_at` で引き継ぎます。Cookie は本番では `__Host-allshare-session`（`Secure` + `HttpOnly` + `SameSite=Lax` + `Path=/`、`Domain` なし、`Max-Age=28800`）です。許可する例外はループバック HTTP 開発時のみで、その場合はリクエスト URL が `http` かつホストが `127.0.0.1`/`localhost`/`::1` のときだけ接頭辞なし・非 `Secure` の `allshare-session` を使います。ただし公開用構成として `ALLOWED_ORIGINS` が設定されている場合は、プロキシ下で内部リクエスト URL が HTTP ループバックでも常に `__Host-`/`Secure` を使います（判定は運用者設定とリクエスト URL のみで、`X-Forwarded-Host` 等の信頼できないヘッダーは使いません）。Web は T07 で同一オリジンの `/api` リバースプロキシを前提とし、T04 では Web を変更しません。
- サンプル API の撤去: 未認証の `GET /api/users`、`/api/shares`、`/api/files` と配下は削除し `404` を返します。`GET /` は維持し、R2 バインディングは T25 が隔離ローカルで検証できるよう設定だけ残します（公開経路は設けません）。既存 `users`・`shares`・R2 データは削除しません。サンプルユーザーは `password_hash` が NULL のまま維持され、そのメールは再登録できません。
- ログイン（T05 実装済み）: `POST /api/auth/login`、認証不要です。要求は `email` と `password`（文字列型でない場合は `400 INVALID_INPUT`）、成功は `200` で応答は `user` 内の `id`（`number`）、`name`、`icon` です。`Origin` 必須・許可一覧のみ・`Content-Type: application/json` 必須・本文 8192 バイト以下の制限は登録と同一とし、成功応答には `Cache-Control: no-store` を付けます。メールはトリム後に小文字正規化し、`lower(email)` で照合しますが、対象は `password_hash` のある行のみです（旧 DB で併存できる大小違いの資格情報なし行はログインできません）。資格情報エラーは未知メール・パスワード誤り・資格情報なし（サンプルアカウント含む）を区別せず、すべて同一の `401 INVALID_CREDENTIALS` に統一します（メール形式やパスワード長のような構文上の不一致もこの資格情報エラー経路に含めます）。未知メール・資格情報なしの場合もダミーハッシュで Argon2id 検証と同等のコストを負担します。既存のセッション Cookie を持ってログインした場合は、新しいトークンを発行し前のセッションを同一の D1 バッチ（トランザクション）で失効します。資格情報や Cookie 値をログ・応答に出力しません。
- ログイン試行制限（T05 実装済み）: 同一 D1 の `login_attempts` テーブルに、失敗を主体の SHA-256 ハッシュ（正規化メール / `CF-Connecting-IP`）で数えます（平文のメール・IP は保存しません）。固定 15 分ウィンドウで、メール主体 5 回失敗 / IP 主体 10 回失敗でロックし、ロック中は正しい資格情報でも `429 TOO_MANY_ATTEMPTS` を返します。未知メールも失敗として数えるため、ロックの有無からメールの存在は分かりません。IP 主体の上限により、多数アカウントへのパスワードスプレー（総当たり）も抑えます。成功時はメール主体のカウンタのみリセットし、期限切れの主体行は失敗記録時に掃除します。失敗の記録は D1 の単一 UPSERT 文で現在行に対してウィンドウ判定とインクリメントを原子的に計算するため、同時失敗が互いに上書きしてカウントが失われることはありません（ロックの事前チェックはスナップショットであり、重いパスワード検証の前に全通過した同時バーストは上限をその同時数分だけ超過しえますが、記録されたロックは次の試行から適用されます）。トレードオフとして、攻撃者が対象メールを意図的にロックアウトして最大約 15 分利用を妨げることは可能です。
- ログアウト（T05 実装済み）: `POST /api/auth/logout` です。`Origin` 必須・許可一覧のみ、`Content-Type: application/json` 必須、本文 8192 バイト以下（本文内容は不問）という、Cookie を変更する要求共通の制限を適用します（CSRF 対策）。認証の有無にかかわらず、Cookie のセッションを DB で失効し、ログイン時と同一属性の Cookie を破棄して `204` を返します。同一要求の再実行（失効済み・Cookie なし・不正な Cookie）も `204` です（冪等）。応答には `Cache-Control: no-store` を付けます。
- 現在ユーザー（T06 実装済み）: 実装パスは `GET /api/auth/me` で、草案の `auth/me/` に対応する `GET /api/auth/me/` も同じハンドラに明示的に登録しています。Hono の既定は strict routing で、末尾スラッシュの有無は自動的には等価になりません。そのため受け付けるのはこの2表記のみで、他のルートの挙動は変更していません。認証必須ですが読み取り専用のため `Origin` の検証は行いません。Cookie の読み取りは既存の `readSessionToken`、ダイジェスト化は既存の `hashSessionToken` を再利用します。
- 現在ユーザーの成功応答: `200` で `{ "user": { "id": number, "userName": string, "iconUrl": string, "userProfile": string } }` です。`id` は正の安全整数で、本文は認証された本人の情報だけです。`users` にはアイコン・プロフィール列がないため、`iconUrl` と `userProfile` は登録・ログイン応答の `icon: ''` と同じ既存方針で空文字列を返します（`null` や欠落にはしません）。成功・失敗のいずれも `Cache-Control: no-store` を付けます。
- 現在ユーザーの認証失敗: Cookie 欠落・不正形式・未登録トークン・ログアウト済み（失効）・絶対期限切れ・無操作30分切れを区別せず、すべて同一の `401` と `{ "error": { "code": "UNAUTHORIZED", "message": "Authentication required" } }` を返します。失敗理由は漏らさず、Cookie の書き換えもしません。
- 現在ユーザーのセッション更新: 同一リクエスト時刻に `UPDATE sessions SET last_used_at = max(last_used_at, ?) WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND last_used_at > ? RETURNING user_id` を1文で実行し、期限判定と更新を一体化します（T05 の `last_used_at` / `expires_at` は ISO UTC 文字列）。絶対期限はログインから8時間、無操作は30分で、`>` の境界を含む期限切れではセッションを復活させません。`max()` により、同時実行で古い時刻を持つリクエストが新しい `last_used_at` を戻すこともありません。期限切れ行の `revoked_at` は変更しません。
- 登録・ログイン応答の `name`、`icon` と現在ユーザー応答の `userName`、`iconUrl`、`userProfile` は表記が異なります。T06 は草案の表記をそのまま採用し、既存の `name` を `userName` に、`icon: ''` を `iconUrl: ''` に対応付け、`userProfile` を空文字列としています。API 全体での表記統一は未確定です。

## リポジトリ作成（T09 実装済み）

- 実装パスは `POST /api/repositories` です。認証は既存のセッション Cookie 必須で、actor はセッションから取得します（本文の利用者 ID は受け取りません）。`Origin` は登録・ログインと同じ完全一致、`Content-Type: application/json` 必須、本文 8192 バイト以下、`Idempotency-Key` は UUID 必須です。
- 要求は `name`（トリム後 1〜100 文字）、`description`（省略可、トリム後 500 文字以下）、`isAllowed`（`true`/`false`/`null`、省略可）です。`isAllowed` が未指定または `null` のときは非公開を既定とし、`true` のときだけ公開します。公開設定は `default` ロールの `view` 許可で表し、`repositories` に独立した公開フラグを二重保存しません。`GUEST` の `view` は作成時に明示的な拒否（`is_allowed = 0`）で初期化し、共有リンクからの権限付与は T32 に引き継ぎます。
- 成功は `201` で `{ id, rootDirectoryId, name, description }` です。1 回の D1 バッチで、リポジトリ（`owner_id` が owner 判定の根拠）、owner の membership と owner ロール割当、`default`・`GUEST` ロール、ルートディレクトリ、ユーザー別の再送記録を一体作成します。途中失敗は全行がロールバックされます。
- 同一 actor・同一キー・正規化後の同一内容（トリムした `name`/`description` と `isAllowed` の真偽）の再送は同じ `201` を返し、内容が異なれば `409 IDEMPOTENCY_KEY_REUSED` です。別 actor の同じキーは別要求として扱い、並行作成でも 1 件だけ作成されます。
- エラーは共通形式で、`400 INVALID_IDEMPOTENCY_KEY`、`400 INVALID_INPUT`、`401 UNAUTHORIZED`、`403 ORIGIN_NOT_ALLOWED`、`409 IDEMPOTENCY_KEY_REUSED`、`413 PAYLOAD_TOO_LARGE`、`415 UNSUPPORTED_MEDIA_TYPE`、`500 INTERNAL_ERROR` です。
- スキーマ制約: `roles` は同一リポジトリ内で `priority` と `name` が一意、`directories` はリポジトリ内のルート（`parent_id IS NULL`）が一意で、複合外部キーにより親も同一リポジトリに限定されます。`member_roles` はトリガで member と role の同一リポジトリを強制します。

## リポジトリ設定変更（T11c 実装済み）

- `PATCH /api/repositories/{repositoryId}` は所有者のみ利用できます。登録と同様の Origin、JSON、本文サイズ制限を適用します。未認証は `401`、所有者以外・ID不正・対象なしは `404` です。
- `name`、`description`、`isAllowed` のうち1項目以上を指定します。検証・トリムは作成と同じで、入力不正は `400` です。省略した項目を維持し、空文字列で説明を消去できます。
- `isAllowed` は true で公開、false または null で非公開です。default の view と本体の更新をまとめて確定します。成功時は本文なしの `204` です。

## ロール（T18b 実装済み）

- `GET /api/repositories/{repositoryId}/roles` は認証必須です。閲覧権限はリポジトリ詳細と同じ判定（T10/T11b）を使い、ID不正・対象なし・閲覧不可は同じ `404 NOT_FOUND` です。成功時は `200` で `{ "roles": [{ "id", "name", "priority" }] }` を priority 昇順（同じならID昇順）で返します。
- `POST /api/repositories/{repositoryId}/roles` と `PATCH /api/repositories/{repositoryId}/roles/{roleId}` は所有者のみ利用できます（初期の管理操作は owner のみ）。未認証は `401`、所有者以外・対象なし・別リポジトリのロールは `404` です。
- 作成は `name`（トリム後 1〜64 文字）と `priority`（0 以上の整数）が必須です。更新はどちらか一方以上を指定し、省略した項目は維持します。
- 同一リポジトリ内の名前・順位の重複は `409 ROLE_NAME_TAKEN` / `409 ROLE_PRIORITY_TAKEN` で拒否します。別リポジトリでは同じ値を使えます。`owner` と `default` は変更できず `409 PROTECTED_ROLE` です（削除と保護の詳細は T19）。
- 作成成功は `201` で `{ "role": { "id", "name", "priority" } }`、更新成功は本文なしの `204` です。`Origin`・`Content-Type`・本文サイズの制限はリポジトリ作成と同じで、入力不正は `400 INVALID_INPUT` です。権限の配列は T20 で追加します。

## 権限判定（T10 実装済み）

- 中核は `apps/api/src/authz.ts` の純粋関数です。DB からの行取得は呼び出し側が行い、T11 以降の取得・設定 API が利用します。
- 評価順は 投稿 → 所属フォルダ → 祖先フォルダ → リポジトリ設定 です（[整理メモ](../../doc/materials/memo/api-design-pending-decisions.md) 詳細1 の採用済み階層）。各場所でメンバーロールを `priority` 昇順（小さいほど強い）に評価し、行が存在すれば `is_allowed` の真偽で確定します。行がなければ次のロールへ、その場所に誰の明示設定もなければ次の場所へ進みます。
- メンバーロールのすべての場所に明示設定がなければ、同じ場所順で `default` ロールを評価します。どこにも行がなければ拒否です。
- `owner` は `repositories.owner_id` で識別し、拒否行で締め出しません。T09 は owner ロールに権限行を作らないため、この保護は閲覧を含む owner のリポジトリ操作全体に適用します。
- 同一リポジトリ内の `roles.priority` 重複は DB の一意制約が拒否し、別リポジトリでは同じ値を使えます。重複が万一入っても id 順で決定的に評価します。
- 検証は `bun run test:authz`（純粋関数のケース）と `bun run test:api`（DB 制約）です。フォルダ・投稿の個別権限テーブル（`directory_access_roles` 等）は対象テーブルが揃う T20 で追加するため、現時点では場所の配列として関数に渡す構成だけを実装しています。

## 自分のリポジトリ一覧（T11a 実装済み）

- `GET /api/repositories` は認証済みの本人が所有するリポジトリを返します。他人の所有分は公開状態や所属を問わず含めません。
- 成功時は `200` で `{ "repositories": [] }` の配列に `id`、`name`、`description`（未設定は空文字列）、`updatedAt`（UTC）を含む項目を更新日時の降順、同時刻ではIDの降順で返します。0件なら空配列です。
- 未認証時は `401 UNAUTHORIZED` です。成功時も認証失敗時も `Cache-Control: no-store` を付けます。

## リポジトリ詳細（T11b 実装済み）

- `GET /api/repositories/{repositoryId}` は認証任意です。所有者、メンバーロール、default の順に閲覧権限を評価します。ID不正、対象なし、閲覧不可は同じ `404 NOT_FOUND` を返します。応答には `Cache-Control: no-store` を付けます。
- 成功時は `200` で `repository` に `id`、`rootDirectoryId`、`name`、`description`（未設定は空文字列）、`createdAt`、`updatedAt`、`isAllowed` を返します。`isAllowed` は default の view が許可なら true（公開）です。非公開でも所有者や許可されたメンバーは取得できます。
- メンバーとロールの一覧は詳細応答に含めず、T21に分離します。

## 不足している機能とタスク対応

| 不足している機能 | 対応タスク |
|---|---|
| ログアウト | T05（実装済み） |
| 現在ユーザー取得 | T06（実装済み） |
| リポジトリの一覧取得 | T11a（実装済み） |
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
- T06 で決定済み: 現在ユーザーの実装パス（`/api/auth/me` と草案の `/api/auth/me/` のみ）、本人のみの応答項目、未設定値の空文字列、認証失敗の統一 `401` と `no-store`、1文の UPDATE による期限判定と `last_used_at` 更新。登録・ログイン応答との表記統一は未確定のままです。
- T09 で決定済み: `POST /api/repositories` の実装パス、UUID の `Idempotency-Key`（actor 別に一意）、`isAllowed` の未指定または `null` は非公開、公開は `default` の `view` 許可、`GUEST` の初期拒否、owner/default/GUEST/ルートの一体作成。再送記録の保持期間と掃除は未確定です。
- T10 で決定済み: 権限判定の評価順（投稿 → フォルダ階層 → リポジトリ）、場所ごとの priority 昇順評価と最初の明示行での確定、未定義時の `default` 評価、どこにもなければ拒否、`owner_id` による owner 保護。フォルダ・投稿の個別権限の保存形式は T20 で決定します。
- 公開配信・本番運用条件は未確定です: 本番の実 Web Origin と `ALLOWED_ORIGINS` の値、Cloudflare のプランと CPU 予算（Argon2id 19MiB が収まるか未検証）、登録 `Idempotency-Key` の保持期間と掃除を含みます。Cookie の開発用 HTTP 例外の分離方法とログイン試行の制限は T05 で決定しました（上記）。
- 保存先と環境変数の既定値、分割転送の初期採用は T25 で、引用の権限と引用元削除時の扱いは T29 で決定します。
- GUESTリンクの対象範囲、ログインと受諾の要否、期限の既定値は T32 で、元の親がない場合の復元は T34 で、一括操作の部分成功と最大件数は T38 で決定します。
- その他の作成 API の再送キー形式と保持期間、共有リンクの入力形式、ディレクトリ作成の親指定、ログイン・現在ユーザーの表記統一は未確定です。ログイン・ログアウトのパスとエラー応答は T05 で決定しました（上記）。

## 根拠

- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)（Argon2id 19MiB/2回/並列1、ソルト）
- [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)（サーバー管理セッション、トークンのハッシュ保存、Cookie 属性）
- [OWASP CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)（`Origin` 検証。T04 では登録、T05 では Cookie を変更するログイン・ログアウトにも適用し、個別の CSRF トークンは追加しません）
- [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)（CPU 時間・メモリ 128MB。公開環境での Argon2id の予算適合は未検証）

## AllShare API契約

更新日 2026-12-11。実装に向けた叩き台です。

## 位置付け

T02 の整理に使用したローカル共有資料です。[実装計画](../../tasks/plan.md)、[タスク一覧](../../tasks/todo.md)、[API草案](../../doc/materials/memo/APImemo.md)、[回答反映メモ](../../doc/materials/memo/api-design-pending-decisions.md)、[質問一覧](../../doc/materials/memo/api-design-questions.md)、[GETエラー方針](../../doc/materials/memo/api-get-error-review.md)

草案のパスは論理パスとして扱います。実装用の共通プレフィックス、ホスト、プロトコルは未確定です。

## 共通契約

- IDは正の安全整数で、上限は `9,007,199,254,740,991` です。日時はUTCのISO 8601です。
- 対象はリソース名とIDで指定します（例: `repositories/{repositoryId}`）。パスパラメータ名はcamelCaseです。
- 本文なしの更新成功は `204`、非公開取得は存在を隠す `404` です。共有リンクを解決できない場合も一律 `404` です。取得時の画面分岐はステータスで行い、エラー本文は API ごとに必要に応じて定義します。作成成功時のステータスは未確定です。
- 作成要求は再送キーで重複を防ぎます。同一操作の再送では同じキーを使い、同じキーで内容が異なる要求は拒否します。キーの保持期間と送付形式は未確定です。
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

- 登録: `POST auth/register`、認証不要です。要求は `RegisterRequest`（`user`、`email`、`password`、`checkPassword`）、応答は `RegisterResponse`（`user` 内の `id`、`name`、`icon`）です。IDは `number` です。応答内に残る `LoginErrorResponse` は旧草案例で、登録時のエラー応答は未確定です。重複拒否の応答も未確定です。
- ログイン: `POST auth/login`、認証不要です。要求は `email` と `password`、応答は `user` 内の `id`、`name`、`icon` で、IDは `number` です。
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

- セッション方式、認証ライブラリ、WebとAPIの接続方式は T04 で、フォルダ優先とページ上限は T13 で決定します。
- 保存先と環境変数の既定値、分割転送の初期採用は T25 で、引用の権限と引用元削除時の扱いは T29 で決定します。
- GUESTリンクの対象範囲、ログインと受諾の要否、期限の既定値は T32 で、元の親がない場合の復元は T34 で、一括操作の部分成功と最大件数は T38 で決定します。
- 再送キー、共有リンクの入力形式、ディレクトリ作成の親指定、登録・ログインの表記統一とエラー応答、ログアウトは未確定です。

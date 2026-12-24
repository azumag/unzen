# ブラウザの参加と離脱への耐性（worker churn tolerance）

状態: 設計＋契約テスト（synthetic contract test）。実ブラウザ・実WebSocketでの検証はまだ。

## 背景

2026-12-19 のリサーチで紹介した Pluralis Research の Lampas
（`github.com/PluralisResearch/lampas`, Apache-2.0, v0.1.0）は、1.6T級モデルを
インターネット越しのGPUリングで動かす。ただし構成は「借りたGPUを固定のリングに並べる」前提で、

- stage が止まると Coordinator は結果の期限まで待ち、リングごと終わらせる
  （`ENGINE_RING_STALLED` → ring stop）。
- 止まった stage の検知は QUIC のアイドルタイムアウト 3 秒に頼る
  （`node/transport/tests/test_buffer_lifetime.py` のコメント）。
- 抜けた stage の置き換え、途中参加、別ノードでの再開はない。Pluralis のブログ（転載記事で確認）でも参加と離脱は未対応と書かれている。

unzen はブラウザを開くだけで参加できることが強みで、参加と離脱は例外ではなく日常になる。
ここを Lampas や Pooled/SwarmLLM との差にする。

## unzen がすでに持っていたもの（main 04a6655 時点）

| 仕組み | 場所 |
|---|---|
| 直前の checkpoint から未完了部分だけ再実行 | `Pipeline`（segment ごと）、`SpanPipeline`（span ごと）、`DurableCoordinator` |
| 失敗した worker を次の試行から除外（`markDisconnected` / isolate） | 同上 |
| heartbeat 切れで disconnected にする monitor | `Coordinator.startHeartbeatMonitor` |
| 再登録で旧 generation を revoke し lease を回収 | `WorkerRegistry` / `DurableCoordinator` |
| checkpoint は Coordinator 経由で中継（新しく来たブラウザでも引き継げる） | 全経路 |

足りなかったもの:

1. **途中離脱の検知が遅い。** タブが閉じられて transport が `unregister` / `markDisconnected`
   しても、実行中の segment/span は実行タイムアウト（`Pipeline` 30 秒、`SpanPipeline` は
   span の segment 数 × 10 秒）まで待っていた。
2. **再試行の上限が要求全体の合計（`SpanPipeline`）。** 進んでいても、離脱が 3 回あれば失敗した。
3. **ルート計算後に抜けた worker にもそのまま割り当てていた。** 後ろの span の担当が先に抜けても、
   実行してから失敗に気づいていた。
4. **worker がいないとき 1 秒 × 再試行回数で諦める。** 新しいブラウザの参加
   （モデル取得を含む）を待てない。
5. **穏当な離脱（停止ボタン、`pagehide`）の手段がない。** 切断と区別できなかった。

## この変更で入れたもの

### WorkerPool: 変化の通知と drain

- `subscribe(listener)` — pool のメソッドが状態を変えた直後に同期で通知する。
  - `joined`: 登録、または disconnected からの heartbeat 復帰（持ち主に譲っている worker は IDLE でも割り当て対象外。`isAssignable` で判定）
  - `available`: busy → idle、または譲っていた idle の worker が戻ったとき（譲っている間は出さない）
  - `lost`: `unregister`、`markDisconnected`、同じ id の再登録（古い接続の分）、drain 後の削除。
    すでに disconnected の worker は二度報告しない。再登録では新しい記録を保存してから通知する。
  - 例外を投げる listener は握りつぶし、他の listener と pool の状態更新を止めない。
  - live view への直接書き込みは通知しない（transport と heartbeat は pool のメソッドを使う前提）。
- `drain(id)` — 穏当な離脱。idle なら即削除（`'removed'`）、busy なら新しい仕事を渡さず、
  今の span が終わった時点（`markIdle`）で削除（`'draining'`）。drain 中に切断されたら
  heartbeat で復活しないよう削除する。再登録（新しい接続）で drain は解除。
- `setOwnerYield(id, yielding)` — drain の「戻ってくる」版。持ち主が作業中の端末は登録を残したまま新しい仕事を受けず、戻ると `available` を出す。
  詳細は [`research-2026-12-lossless-relay-and-owner-yield.md`](./research-2026-12-lossless-relay-and-owner-yield.md) §3.4。
- `watchWorkerLoss(pool, id)` — その worker が `lost` になった瞬間に abort する
  `AbortSignal`。すでに不在・disconnected なら最初から abort 済み。

### SpanPipeline（#167 の経路）

- **失踪で即中断:** span 実行に `watchWorkerLoss` の signal を渡し、worker が抜けたら
  その場で abort して `WorkerLostError`（`ErrorCode.WorkerDisconnected`, retryable）にする。
  ユーザーのキャンセル（`AbortError` → `UserCancellation`）と取り違えないよう変換する。
  失踪は pool がすでに記録しているので、この場合は `markDisconnected` しない
  （同じブラウザが新しい接続で再登録していたら、その新しい記録を使い続けられるように）。
  共通部分は `worker-pool.ts` の `withWorkerLossTimeout`。
- **事前確認:** 各 span の開始前に担当 worker が今も idle か確認し、違えば責めずに
  最新 checkpoint から組み直す（他の要求に取られた場合も同じで、二重割り当てを防ぐ）。
- **進捗連動の再試行:** `maxRetries` は「checkpoint が進まなかった連続失敗の上限」になった。
  新しい checkpoint を確定してからの失敗は上限を消費しない。Petals の
  「クライアントが進んでいる限り再試行する」と同じ考え方。毎回再開位置が少なくとも
  1 segment 進むので、試行回数は segment 数 ×（maxRetries+1）以内で必ず止まる。
- **参加待ち `joinWaitMs`（任意、既定は無効）:** ルートが作れないとき、最大 `joinWaitMs`
  だけ pool の変化を待ち、`joined`/`available` のたびにルートを再計算する。
  ルートができればすぐ続行、期限切れで 1 回の失敗として数える。小さすぎる端末の参加のように
  ルートができない変化では待ちを打ち切らない。未設定なら従来どおり `retryDelayMs` で再試行。
  ルートは await の直後、`markBusy` まで同期で進む中で計算するので、同じ新参加者を
  待っている別の要求に間で取られることはない。`run()` に取り消し signal はないため、
  待ち時間の最悪値は（進捗リセット回数＋1）×（maxRetries＋1）× `joinWaitMs`。
- **最後の原因を残す:** ルートが作れずに終わるとき、直前の span の失敗を `cause` に付ける。
- drain 中の worker が最後の span を終えたときは、artifact の常駐記録を付けない。

### Pipeline（`Coordinator` が使う経路）

- segment 実行にも同じ worker-loss signal を渡す。heartbeat monitor や `removeWorker` が
  worker を外した時点で中断し、別 worker で同じ checkpoint から再試行する。
  再試行の上限はもともと segment ごとなので変更なし。

### Coordinator / protocol

- 新メッセージ `worker:leaving`（payload は `workerId` のみ）。`Coordinator.handleWorkerMessage`
  が `drainWorker()` → `WorkerPool.drain()` を呼ぶ。ブラウザ側は停止ボタンや `pagehide` で送る想定。
- `worker:heartbeat` と同じく、transport が接続と `workerId` を結び付けて検証する必要がある
  （あるブラウザが別のブラウザを drain できないように）。この境界は Coordinator の外。

## 変えていないもの・次の候補

- **DurableCoordinator（DO 経路）。** 再試行回数は要求ごとに永続化され、再起動しても
  新しい予算を作らない契約（`docs/coordinator-durability.md`）。進捗連動にするなら
  「最後に進捗した segment」も永続化して契約を更新する必要があるため、別 PR にする。
  失踪即中断も、DO の WebSocket close / generation revoke から in-flight attempt を
  abort する配線が要る。
- **span 途中の作業の喪失。** span が長いほど、途中で抜けたときに失う作業が増える。
  離脱が多い端末（Tier 3）には短い span を割り当てる、といった planner 側の調整は未実装。
- **decode 中の KV キャッシュ。** 今の browser harness は 1 回の forward（prefill）だけで
  KV キャッシュを持たない。複数トークン生成で worker に KV キャッシュを持たせるようになったら、
  Petals のように Coordinator が各 worker へ送った入力を保持し、代わりの worker で再生して
  KV を作り直す仕組みが要る。
- **接続と workerId の結び付け。** `handleWorkerMessage` は接続の識別子を受け取らない。
  偽の `worker:leaving` や `worker:register` で他人の worker を drain したり、実行中の span を
  中断させたりできるので、transport 側で接続と `workerId` を検証する実装が要る（未実装）。
  再登録が実行中の span を中断するのはこの変更からの新しい挙動なので、公開前にこの検証が前提になる。
- **ブラウザ側の送信。** `worker:leaving` を `pagehide` / 停止ボタンから送る実装と、
  実際にタブを閉じたときの検知時間の計測は実ブラウザで行う。

## 証拠レベル

すべて synthetic contract test（`tests/worker-churn.test.ts`）。実ブラウザでのタブ閉じ、
実 WebSocket close、heartbeat monitor との結合、参加待ち中のモデル取得時間は未計測。

# 2026-12-21 リサーチの取り込み設計: 中継値の可逆圧縮と「持ち主優先」の参加

対象: 2026-12-21 のリサーチで見つけた3件（BloomBee、Pooled v2.0.0、Contention-Aware On-Device LLM Inference）を LLM-proto のどこにどう入れるかの設計メモ。
証拠レベル: 本文書と同時に入れたコードは **synthetic fixture / contract test**（レベル1）。実ブラウザ・実GPUでの測定は含まない。

## 0. 前提として確かめた現状（2026-12-21, `main` = `04a6655`）

- 2ブラウザ分割 harness（`browser-harness/webgpu-2b-split/runner-v3.js`）は、segment 0 の境界テンソルを **base64 の JSON** にして `POST /api/runs/:id/checkpoint` で Coordinator に送り、segment 1 が同じ JSON を取りにくる。圧縮はしていない。JSON 1件の上限は 16 MiB（`checkpoint-transport-contract.js`）。
- `src/checkpoint-envelope.ts` は payload バイト列の SHA-256・長さ・TTL で中継の整合を見る。payload の中身の形式は問わない。
- `AdaptiveChunkDispatcher` には負荷による担当の絞りがすでにある（`gpuBusyRatio` / `cpuBusyRatio` が予算 3% の 75% 以上で span を半分、超えたら割り当てなし）。ただしこれは **Unzen 自身の負荷** の予算で、持ち主がそのPCを使っているかは見ていない。
- 並行していた「unzenをブラウザの参加と離脱に強くする」作業（#1685、2026-12-23 に main へマージ、[`worker-churn-tolerance.md`](./worker-churn-tolerance.md)）は、WorkerPool の drain（`worker:leaving` による穏当な離脱）、失踪の即時検知、進捗に応じた再試行、参加待ち `joinWaitMs` を入れた。本設計はその仕組みの上に載せた（§3.4）。

## 1. BloomBee の可逆圧縮（arXiv 2604.21072, 2026-05）

論文で確かめた点:
- fp16 の活性値を **上位バイト（符号・指数5bit・仮数の上位2bit）と下位バイト（仮数の残り8bit）に分けて** から ZSTD をかける。LLaMA-13B の活性値で上位バイトは 2.80 bit/byte、下位バイトは 7.70 bit/byte。
- 圧縮後の大きさは元の 46%（ZSTD だけだと 69%、ZipNN 71%）。LLaMA-30B の1ホップは 416.4KB → 312.6KB。
- 可逆なので精度の確かめ直しが要らない。帯域が十分なときは圧縮を切る（論文の E1/E2 は切っている）。
- 圧縮は CPU で、マイクロバッチで GPU の次の計算と重ねる。

### Unzen での形（本PR: `src/hidden-state-codec.ts`）

- **どこで動くか**: 送り出す worker が encode、受け取る worker が decode。Coordinator は frame を不透明なバイト列として中継し、`checkpoint-envelope` の SHA-256 は圧縮後の frame にかかる。Coordinator の CPU 予算と攻撃面は今のまま。
- **圧縮器**: ZSTD ではなく標準の `CompressionStream('deflate')`（zlib）。ブラウザ・Node 22・Cloudflare Workers のどれにも最初から入っていて、Wasm の圧縮器を配って監査する必要がない。raw deflate ではなく zlib 形式にしたのは、raw deflate は1バイト壊れても別の値に化けてエラーにならないことがあるため（作業中に試して確認。テストでは zlib 形式が壊れた frame を拒むことを確かめている）。zlib の Adler-32 で「元のビット列か、エラーか」を保つ。正本の整合確認は引き続き Coordinator の SHA-256。
- **面ごとの判定**: バイトの出現頻度から求めたエントロピーが 7.5 bit/byte を超える面は deflate を試さず生のまま置く（fp16 の下位バイトがこれにあたる）。下位面に deflate をかけても 100% のままで約45ms かかっていた（2 MiB の fp16、Node 22）。deflate で小さくならない面も生のまま置くので、最悪でも元の大きさ＋固定ヘッダ（12+5×面数バイト）。
- **受け取り側の守り**: frame は信用しない入力として扱う。
  - 宣言された長さは frame の大きさと `maxDecodedBytes`（既定 16 MiB。Coordinator の JSON 上限で、base64 を外した今の中身は最大約 12 MiB）で先に確かめる。
  - 圧縮した面は元より小さく、deflate の上限（1032倍）以内でなければ拒む。ただし同じテンソルでも zlib の実装や設定で frame のバイト列は変わりうる（形は一意でない）。Coordinator の SHA-256 は中継したバイト列そのものを保証するもので、別々の worker の出力を比べるときは展開後のバイト列で比べる。
  - 展開器には 16 KiB ずつ渡し、面ごとの正確な長さを超えた時点で止める（展開爆弾の対策）。Chromium の DecompressionStream は渡された塊を最後まで展開してから読み手に渡すので、塊を小さくしないとブラウザでは守りが効かない。Node での確認のみ、ブラウザでの確認は L2 で行う。
- **対応 dtype**: float16 / bfloat16 / float32 / int8 / uint8。

### 測った圧縮率（合成データ, Node 22, 2026-12-21）

モデルの重みをこの環境から取れないため、`tests/helpers/synthetic-hidden-states.ts` の合成 hidden state（チャネルごとのスケールが対数正規、全トークンで大きくほぼ一定の「massive activation」チャネル2本）で測った。frame 全体（ヘッダ込み）の大きさ。

| 形 [tokens × hidden] | dtype | frame / 元 | 面を分けない zlib | 上位面 | encode |
|---|---|---|---|---|---|
| 1 × 576（decode 1トークン） | fp16 | 92.2% | 99.9% | 81% | — |
| 128 × 576 | fp16 | 86.5% | 93.3% | 73% | 4ms |
| 128 × 576 | bf16 | 71.5% | 79.4% | 43% | 12ms |
| 128 × 2048 | fp16 | 86.4% | 93.2% | 73% | 13ms |
| 512 × 2048 | fp16 | 86.4% | 93.2% | 73% | 63ms |
| 512 × 2048 | bf16 | 70.9% | 79.3% | 42% | 185ms |
| 512 × 2048 | fp32 | 85.4% | 93.1% | 42% | 174ms |

読み方:
- 面を分けると、同じ zlib でも 6〜8 ポイント小さくなる（BloomBee の主張と同じ向き）。
- **合成 fp16 は実データより悲観的**: 合成の上位面は 5.7 bit/byte、BloomBee の実測は 2.80 bit/byte。実データでは fp16 も 50〜70% 程度まで縮む見込み（推測、実ブラウザで要確認）。bf16 の合成上位面（2.85 bit/byte）は論文の fp16 上位面に近い。
- **decode（1トークン）はほぼ縮まない**し、そもそも 1KB 程度。効くのは prefill の中継。12/19 の Pluralis Lampas も prefill だけ圧縮している。
- encode は 2 MiB の fp16 で約60ms、decode 約30ms（Node 22, 1コア）。512×2048 fp16 で 13.6% 縮むとすると、圧縮が得になるのは回線がおよそ 25Mbps より遅いとき。実データの 46% なら 100Mbps 程度まで得になる。BloomBee と同じく「速い回線では切る」判定が要る（§1.2）。

### 1.1 先に効くもう一つの無駄: base64

今の harness は境界テンソルを base64 で JSON に入れているので、送る量が元の 4/3 になっている。圧縮より先に、境界テンソルをバイナリ（`application/octet-stream` か multipart）で送るだけで 25% 減る。可逆圧縮はその上に重ねる。

### 1.2 残り（順番）

| 段階 | 内容 | 状態 |
|---|---|---|
| L1 | 面分割＋zlib の可逆コーデックと往復・境界テスト | **本PR**（合成データのみ） |
| L2 | runner-v3 に opt-in の計測（`?checkpointCodec=measure`）を入れ、実テンソルで圧縮率と encode/decode 時間を結果記録に残す（中継の形式は変えない） | 未着手。**実ブラウザ要** |
| L3 | 中継をバイナリにして base64 をやめる | 未着手 |
| L4 | 圧縮のオン・オフ判定（dispatcher の `checkpointBytesPerSecond` と L2 の実測から、節約時間 > encode+decode のときだけ使う） | L2 の結果待ち |
| L5 | ZSTD（Wasm）を試すか | L2 で deflate が足を引っ張ると分かったときだけ |

## 2. Pooled v2.0.0 の数字（参考）

Wavect のレビュー（Wavect は利害関係ありと明記）では、端末3台で約 10.4 tok/s、16台で 3.8〜4.7 tok/s と、台数を増やすと遅くなる。結果の検証はない。

Unzen への当てはめ:
- **台数を増やすほど速くなるわけではない**ことの外部の実例として、#167 の planner で segment 数を決めるときの目安にする（段の数＝中継の回数なので、1台に載る限り少ない段にする今の方針と合う）。コードの既定値は変えない（Unzen の実測がないため）。
- **検証の有無が Unzen との差**。Coordinator がバイト列の SHA-256・世代・lease を確かめる今の仕組みは、可逆圧縮を入れても崩れない（digest は frame にかかる）。

## 3. 持ち主優先の参加（arXiv 2612.27983, 2026-12-17 を土台に）

論文: 端末で他のアプリ（ゲームなど）と競合するとき、LLM の GPU・KV の使い方を動的に絞り、Galaxy S25 でゲームの FPS を 95.6% 以上に保った（オーバーヘッド最大 0.5%）。Unzen ではさらに **他のブラウザに仕事を回せる** ので、遅く動き続けるより手放すほうを選べる。

### 3.1 ブラウザで取れる合図（`src/owner-yield.ts`）

| 合図 | API | 何が分かるか | 制約 |
|---|---|---|---|
| presence | Idle Detection API（`IdleDetector`） | 持ち主がキーボード・マウスを触っているか（`active`/`idle`）、画面ロック（`locked`） | Chromium のみ、`idle-detection` の許可が要る |
| pressure | Compute Pressure API（`PressureObserver`） | PC全体の負荷（`nominal`/`fair`/`serious`/`critical`） | Chromium のみ。GPU は直接見えない |
| slowdownRatio | 自分の segment 実行時間 ÷ 落ち着いているときの基準（`run-timing.js` の定常値） | GPU の取り合いのいちばん近い代わり | すべてのブラウザで使える |

取れない合図は `unknown` として扱い、それだけで絞ることはしない。

### 3.2 決め方

- **譲る（担当 0）**: 負荷が critical、自分の実行が 2倍以上遅い、または持ち主が作業中で（負荷が serious か、実行が 1.3倍以上遅い）。
- **減らす（担当 半分）**: 持ち主が作業中、負荷が serious、または実行が 1.3倍以上遅い。
- **全部（担当 1）**: それ以外。
- 絞るのはすぐ、戻すのは `calmMs`（既定 30秒）の間、今の段階以上の合図がなかったら1段ずつ。タイピングの合間ごとに出入りすると、そのたびにモデルの読み込みがかかるため。持ち主が作業中のままでも、取り合いが収まれば「譲る」から「減らす」には戻る。
- `slowdownRatio` は最近終わった実行の値だけを渡す。譲っている間は実行しないので、古い遅い値を渡し続けると戻れなくなる。
- `ownerShareScale` が 0 より大きければ、少なくとも1 segment は受け取りうる（span の長さは1以上に丸めるため）。

### 3.3 割り振りへの反映（`AdaptiveChunkDispatcher`）

- telemetry に任意の `ownerShareScale`（0〜1）を追加。無いときは 1 として扱うので、今の telemetry の意味は変わらない。
- span の長さは「負荷予算による倍率」と `ownerShareScale` の **小さいほう** を掛ける（持ち主の作業で広がることはない）。
- `ownerShareScale` が 0 の worker には割り当てず、`skippedWorkers` に理由 `owner-yield` を残す。
- `ownerShareScale` が 1 未満の worker は連続する span（rolling）を受け取らない。残りは checkpoint で他の端末に渡る。
- 点数は span の長さで決まるので、持ち主が作業中の端末は、空いている端末より後回しになる。

### 3.4 WorkerPool 経路（Pipeline / SpanPipeline）と「参加と離脱」との関係

- 譲るときは **今持っている segment / span は最後まで終える**。checkpoint がそのまま引き継ぎ点になり、次は他の端末が担当する。途中で投げ出さないので、失踪扱い（即中断・再試行）にはしない。
- #1685 の **drain は「抜けるので新しい仕事を受けない、終わったら削除」**、譲るは **「一時的に受けない、登録とキャッシュは残し、落ち着いたら戻る」**。そこで WorkerPool に drain と対になる `setOwnerYield(id, yielding)` を入れた。
  - 譲っている worker は `getAvailableWorker` と SpanRouter の候補から外れ、`idleCount` にも数えない（判定は `isAssignable`）。status は IDLE/BUSY のまま変えないので、既存の status の意味は変わらない。
  - 譲っても `lost` は出さない（手元の span は届けられる）。譲っている間に span が終わっても `available` は出さず、戻ったとき（`setOwnerYield(id, false)`）に IDLE なら `available` を出す。これで `joinWaitMs` で待っている要求が戻った端末にすぐ載る。
  - SpanPipeline の事前確認も `isAssignable` を使うので、ルート計算の後に後ろの span の担当が譲り始めたら、責めずに最新 checkpoint から組み直す。
  - 再登録（新しいタブ）と削除で譲る状態は消える。新しいタブは自分の状態を送り直す。切断と heartbeat による復帰では残る（同じタブで、持ち主はまだ作業中のため）。
  - drain と重なったときは drain が優先する（idle なら即削除、busy なら span の後で削除）。
  - DurableCoordinator（DO 経路）は別の WorkerRegistry を使い、#1685 の `worker:leaving` もまだ扱っていない。譲る状態もそちらには未配線。
- 新メッセージ `worker:owner-yield`（payload は `workerId` と `yielding: boolean`）。`Coordinator.handleWorkerMessage` が `setWorkerOwnerYield()` を呼ぶ。`worker:leaving` と同じく、transport が接続と `workerId` を結び付けて検証する前提（未実装、#1685 の文書の「接続と workerId の結び付け」と同じ課題）。
- WorkerPool 経路は「譲る（0）」だけを扱う。「減らす（0.5）」は span の長さを VRAM で決める SpanRouter に入れると設計が広がるので、`AdaptiveChunkDispatcher` の `ownerShareScale` に限った。必要になったら SpanRouter の `computeMaximumSpan` に倍率を掛ける形で足せる。
- critical のまま span が長く続く場合に途中で手放すか（＝#1685 の失踪即中断に乗せるか）は、実ブラウザで1 span の長さを測ってから決める。

### 3.5 残り

| 段階 | 内容 | 状態 |
|---|---|---|
| Y1 | 合図からの判定（`classifyOwnerActivity`、`OwnerYieldController`）と dispatcher の `ownerShareScale` | **本PR**（契約テストのみ） |
| Y2 | ブラウザ側で IdleDetector・PressureObserver・run-timing をつなぎ、heartbeat（dispatcher）と `worker:owner-yield`（WorkerPool 経路）で送る（slowdownRatio は新しい実行の値だけ） | 未着手。**実ブラウザ要**（許可の出し方を含む） |
| Y3 | WorkerPool 経路への反映（`setOwnerYield` / `isAssignable`、`worker:owner-yield`） | **本PR**（契約テストのみ） |
| Y4 | 実機で「持ち主の作業が重いとき、Unzen を動かしたままでも体感が落ちないか」を測る（ブラウザのフレーム時間、ゲームの FPS など） | 未着手。**人の手が要る** |

## 4. 出典

- BloomBee: arXiv 2604.21072（v2 2026-05-05）、コード github.com/ai-decentralized/BloomBee
- Pooled v2.0.0: Wavect のレビュー（2026-09-09 公開、2026-12-05 確認）
- Contention-Aware On-Device LLM Inference: arXiv 2612.27983（2026-12-17）
- Massive activations: Sun et al., "Massive Activations in Large Language Models", 2024（合成データの形の根拠）

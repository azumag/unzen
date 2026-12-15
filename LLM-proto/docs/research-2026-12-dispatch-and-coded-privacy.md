# 2026-12 リサーチの取り込み設計: WebGPU呼び出し負荷と符号化分散

対象: 2026-12-15 のリサーチで見つけた2件を、LLM-proto のどこにどう入れるかの設計メモ。
証拠レベル: 本文書と同時に入れたコードはすべて **synthetic fixture / contract test**（レベル1）。実ブラウザ・実GPUでの測定は含まない。

## 0. 前提として確かめた現状（2026-12-15, `main` = `ccd707f`, 2026-10-31）

- 推論の計算は ONNX Runtime Web 1.22.0 の WebGPU EP に任せている（`InferenceSession.create(..., { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' })`）。Unzen 自身は WGSL カーネルを持たない。
- #167（1B q4 を約200MiBずつに分割）は、split planner・budget gate・SpanPipeline 連携・logits 等価確認まで `main` にある。残りは実ブラウザ・実 WebGPU の証拠と、#223（tied `embed_tokens` 約1002MiB）の endpoint を tile に分ける方式の採否。
- ORT を直接呼ぶブラウザ harness（`webgpu-2b-split`、endpoint 系）の時間計測は、`session.run()` 1回を `performance.now()` で挟む単発計測（`webgpu-2b` は transformers.js の generate 全体を測っており別）。
- endpoint（final norm + lm_head）は tile ごとに session の作成→実行→解放を順に行い、各 tile の logits を CPU に読み戻している（一度に1つの payload だけを載せる予算方針のため）。
- Coordinator（Cloudflare Workers / Durable Object）は中継と検証だけを担い、テンソル計算はしない。Worker 同士の直接通信は禁止。

## 1. WebGPU dispatch 負荷（arXiv 2604.02344, Maczan 2026-04）

論文の要点（abstract で確認）: 1回の dispatch に Vulkan 24〜36µs、Metal 32〜71µs。カーネル融合で Vulkan で53%向上。1 op ずつの素朴なベンチマークは dispatch 1回あたりの費用を約20倍過大に出す。

### Unzen に当てはめると

Unzen はカーネルを持たないので、論文の「カーネル融合」そのものは ORT 側の仕事になる（`graphOptimizationLevel: 'all'` は既に有効）。Unzen 側で効く単位は次の3つ。

1. **計測の形**: 論文から取るのは計測方法の教訓まで。初回の `session.run()` はシェーダのコンパイル・パイプライン作成・バッファ確保を含むので、#167 で「segment を増やすと1トークンあたりいくら遅くなるか」を決めるには、初回と定常を分けて測る必要がある。→ 今回 `browser-harness/webgpu-2b-split/run-timing.js` を追加。これは segment 1回分の warm な実行時間を測るもので、dispatch 1回あたりの費用は測れない。
2. **同じブラウザ内の読み戻しを減らす**: SpanPipeline が隣接 span を同じ worker に割り当てたとき、および endpoint の tile を同じ worker で順に回すとき、間の中間テンソルを CPU に読み戻す必要はない。ORT Web の `preferredOutputLocation: 'gpu-buffer'` と `ort.Tensor.fromGpuBuffer()` で GPU 上に置いたまま次の session に渡せる（ORT 公式の WebGPU EP 解説にある IO binding）。Coordinator へ送る境界だけを読み戻す。
3. **固定形状の部分は graph capture**: ORT WebGPU EP の `enableGraphCapture` は「形状が固定で、全カーネルが WebGPU EP で動く」モデルに使え、dispatch の記録・再生で呼び出し負荷を減らせる可能性がある（ORT は性能向上を保証していない）。KV cache で長さが伸びる decoder 層は対象外だが、endpoint の final norm と lm_head tile は入力が `[1, 1, hidden]` で固定なので候補になる（推測。実機で要確認）。

### 実装の順番

| 段階 | 内容 | 状態 |
|---|---|---|
| D1 | 初回・warmup・定常 N 回を分けて集計する `measureRepeatedRuns` / `summarizeRunTimings` | **本PR**（契約テストのみ） |
| D2 | `runner-v3.js` に opt-in（`?timingRuns=N&timingWarmup=W`）で D1 を組み込み、結果記録に `segment0RunTiming` / `segment1RunTiming` を追加（digest 外の補足情報）。endpoint tile harness への組み込みは別 | **本PR**で runner-v3 分は実装済み。実ブラウザでの計測は未実施 |
| D3 | 同一 worker 内の隣接 span / tile 間を `gpu-buffer` で受け渡し、読み戻し回数を report に記録 | D2 の数値を見てから |
| D4 | endpoint tile に `enableGraphCapture` を試し、D2 の数値と比較 | D3 の後 |

D2 は計測を有効にする仕組みまで入れた。実ブラウザで2台を動かして数値を取るのは人の手が要る（下の手順）。D3 以降は D2 の数値を見てから。D2・D3 の注意:

- endpoint harness は tile ごとに session を作り直すので、その構成では session 作成の費用も毎トークン払う。warm な run の時間だけを見ると1トークンあたりの費用を小さく見積もる。session を保持して繰り返すと、一度に1つの payload だけを載せる予算方針とぶつかる。
- `gpu-buffer` 出力にすると `await run()` が GPU の完了を待たなくなり、測っている中身が変わる。またランタイムが作った出力テンソルは `dispose()` が必要で、`measureRepeatedRuns` に渡す `run` の中で前回分を解放しないと GPU メモリが漏れる。

### D2 の測り方（実ブラウザ）

1. いつもの2ブラウザ手順（`real-two-segment-webgpu-e2e.md`）で、両方のページの URL に `&timingRuns=20` を足す（warmup は既定で2回）。segment0 は 1+W+N 回実行するので、segment1 が checkpoint を待つ時間（既定 120 秒）を超えることがある。segment1 の URL に `&checkpointWaitMs=…` を足すか、segment0 が終わってから segment1 の Execute を押す。
2. 結果記録の `segment0RunTiming` / `segment1RunTiming` を見る。`firstToP50Ratio` が初回の過大さ、`p50Ms` が segment 1回あたりの warm な実行時間。
3. 2分割のまま分割位置や大きさを変えた計画どうしで `segment0RunTiming.p50Ms + segment1RunTiming.p50Ms` を比べる。session 作成と checkpoint 中継は別に数える。このハーネスは p0 契約で segment が2つに固定されているので、segment を3つ以上にした比較（#167 の ~200MiB 分割など）はできない。それには N 分割の runner が要る。

`p50Ms` には毎回の入力の GPU への転送と出力の CPU への読み戻しも入る（出力の置き場所を指定していないため）。D3 と比べるときはこの差を考える。

## 2. 符号化分散（GenomeOcean Anywhere, arXiv 2609.35882）

論文の要点: 信頼できる Coordinator が埋め込み・attention・ルーティングを持ち、ブラウザは各エキスパートの線形写像を WGSL で計算（abstract で確認）。入力を Lagrange 符号化＋ノイズで3台に分け、1台には平文が見えず、2台の結果で復元、3台目は故障時の冗長。「40ms RTT では2段パイプラインがエキスパート並列より7倍速い」はリサーチの記録にあるが abstract では確認できず、本文は未確認。

### Unzen の構成と合わない点（設計上の前提）

- **信頼できる計算役が要る**: 論文の Coordinator は attention を計算する。Unzen の Coordinator は Cloudflare Workers なので 1B 級の attention は担えない。信頼できる計算役は **依頼者自身のブラウザ**（自分の会話は自分には見えてよい）に置くのが自然。
- **中継者に2つの share が見えると復元できる**: Unzen は全通信を Coordinator 経由にしている。符号化した share をそのまま中継すると Coordinator が2つ以上を見て x を復元できる。各 share を担当 worker 向けに端から端まで暗号化し、Coordinator は暗号文だけを中継する必要がある（Worker 同士の直接通信禁止の方針はそのまま守れる）。
- **線形の部分だけ**: 3台中2台で復元できるのは1次の符号化で、線形写像（matmul）には成り立つ。SiLU などの非線形を挟むと直線が崩れて復元できない（テストで明示）。abstract でも worker が計算するのは線形写像だけなので、FFN の非線形部分は信頼役（依頼者側）で計算する形になる。
- **浮動小数点のマスクは統計的な隠し方**: 有限体の秘密分散と違い、マスクの大きさと f16/f32 の精度の兼ね合いで隠せる度合いが決まる（例: x=0.1、マスク1e4、alpha=1,2 で share を f32 に丸めると復元値は 0.0996）。マスクは依頼ごとに新しく作る（同じマスクと alpha を使い回すと入力どうしの差が漏れる）。alpha は worker に送る必要がない。安全性の主張はできない段階。
- **3台目で1台の不正を検出できる（Unzen 独自の追加）**: 論文の3台目は冗長だが、3つ目の結果が同じ直線に乗るかを調べれば、1台の誤りや不正を検出できる（どれが悪いかは特定できない）。Unzen の「worker の結果を検証してから受け取る」方針と合う。ただし許容誤差より小さいずれは通り、2台が結託して直線に乗るずれを入れると検出できない（テストで明示）。許容誤差は出力の単位で固定の値にする。マスク込みの値に比例させるとマスクが大きいほど大きな誤りを見逃し、復元値に比例させると不正な worker 自身が許容誤差を広げられる。alpha 同士は大きい方の10%以上離す。近い alpha は、検査点での小さなずれを復元値の大きな誤りに拡大するため（間隔の条件のもとで、1台の不正が通っても復元値の誤差はおよそ許容誤差の10倍まで）。逆に実 GPU（f32）ではマスクに比例した丸め誤差が出るので、その分の許容誤差が必要になる。

### 実装の順番

| 段階 | 内容 | 状態 |
|---|---|---|
| C1 | 1次符号化の encode / decode と、3台目による整合確認（`src/coded-linear-share.ts`） | **本PR**（契約テストのみ） |
| C2 | share の worker 別暗号化と、Coordinator が暗号文だけを中継する envelope 設計 | 未着手 |
| C3 | 依頼者ブラウザを信頼役にした「attention は手元、FFN matmul を符号化して外へ」の分割案と、通信量・遅延の見積もり | 未着手 |
| C4 | マスクの大きさと f16/f32 精度の兼ね合いの評価 | 未着手 |

## 3. どちらを先にやるか

**dispatch 負荷の計測（D1→D2）を先にする。** 理由:

- #167 は技術の核（P1）で、残りは実ブラウザの数値。D2 はその数値の取り方を正すもので、segment 数を増やすほど効く。
- 構成を変えない。既存の Coordinator 中継・evidence の方針にそのまま乗る。
- 符号化分散は信頼モデルを変える（依頼者ブラウザが attention を持つ、share の暗号化が要る）。#167 の分割推論が実ブラウザで動くことを先に示さないと、上に載せる土台がない。

符号化分散は「会話内容を計算提供者に見せない」という、SwarmLLM / Pooled（参加者全員に見える）との一番はっきりした差になるので、C2・C3 の設計は #167 の実測と並行して進めてよい（推測を含む判断）。

## 4. 参考

- ONNX Runtime: Using the WebGPU Execution Provider（IO binding, graph capture）— https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html
- arXiv 2604.02344（WebGPU dispatch overhead, Maczan）
- arXiv 2609.35882（GenomeOcean Anywhere）

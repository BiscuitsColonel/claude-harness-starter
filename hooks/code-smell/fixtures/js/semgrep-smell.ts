// 注記（ruleid / ok）は、検出を報告する待ちの呼び出しの直前の行に置く。
declare function sleep(ms: number): Promise<void>;
declare function render(): void;
declare const pollIntervalMs: number;

export async function detected(): Promise<void> {
  // 描画が終わるまで一旦待つ
  // ruleid: no-justified-timed-wait-js
  await new Promise((resolve) => setTimeout(resolve, 300));

  // とりあえず少し待たないと値が反映されない
  await new Promise((resolve) =>
    // ruleid: no-justified-timed-wait-js
    setTimeout(resolve, 100),
  );

  // ruleid: no-justified-timed-wait-js
  setTimeout(render, 0); // workaround: run after the current tick

  /* FIXME: race condition with the websocket handshake */
  // ruleid: no-justified-timed-wait-js
  await sleep(500);

  // 暫定: 外部ウィジェットの読み込み完了イベントが無いので監視する
  // ruleid: no-justified-timed-wait-js
  const timer = setInterval(render, 1000);
  clearInterval(timer);
}

export async function notDetected(): Promise<void> {
  // 抑制の理由: 決済代行のリダイレクト先は完了を通知しないため、一旦待ってから状態を問い合わせる
  // ok: no-justified-timed-wait-js
  await sleep(2000);

  // 一定間隔で状態を問い合わせる
  // ok: no-justified-timed-wait-js
  setInterval(render, pollIntervalMs);

  // 暫定の表示名（待ちの呼び出しではない）
  // ok: no-justified-timed-wait-js
  const label = "draft";

  // とりあえず待つ（コメントアウトしたコードは呼び出しではない）
  // setTimeout(render, 100);
  // ok: no-justified-timed-wait-js
  render();
  void label;
}

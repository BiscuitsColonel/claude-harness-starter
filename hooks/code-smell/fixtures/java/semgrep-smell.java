import java.util.concurrent.TimeUnit;

// 注記（ruleid / ok）は、検出を報告する待ちの呼び出しの直前の行に置く。
class JustifiedTimedWait {
    void detected() throws InterruptedException {
        // 暫定対応: 反映が遅いので待つ
        // ruleid: no-justified-timed-wait-java
        Thread.sleep(500);

        // ruleid: no-justified-timed-wait-java
        TimeUnit.SECONDS.sleep(1); // workaround for slow cache

        // HACK: wait until the listener is registered
        try {
            // ruleid: no-justified-timed-wait-java
            Thread.sleep(100);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }

        /* タイミングの問題があるので少し待つ */
        // ruleid: no-justified-timed-wait-java
        MILLISECONDS.sleep(200);

        /**
         * Temporary: the upstream cache needs time to settle.
         */
        // ruleid: no-justified-timed-wait-java
        Thread.sleep(50);
    }

    void notDetected() throws InterruptedException {
        // 抑制の理由: 外部 API のレート制限が1秒あたり1件で、通知の仕組みを相手側が持たないため一旦待つ
        // ok: no-justified-timed-wait-java
        Thread.sleep(1000);

        // 抑制の理由: 下流の在庫システムは書き込み完了を通知しない
        // ok: no-justified-timed-wait-java
        Thread.sleep(1000); // 一旦待つ

        // ポーリング間隔。上限回数は呼び出し元が決める
        // ok: no-justified-timed-wait-java
        Thread.sleep(intervalMillis);

        // 暫定の値を入れておく（待ちの呼び出しではない）
        // ok: no-justified-timed-wait-java
        int retries = 3;

        // とりあえず待つ（コメントアウトしたコードは呼び出しではない）
        // Thread.sleep(100);
        // ok: no-justified-timed-wait-java
        process(retries);

        // 一旦待つ（空行を挟むと隣接とみなさない）

        // ok: no-justified-timed-wait-java
        Thread.sleep(10);
    }

    private final long intervalMillis = 100;
    private static final TimeUnit MILLISECONDS = TimeUnit.MILLISECONDS;
    private void process(int n) {}
}

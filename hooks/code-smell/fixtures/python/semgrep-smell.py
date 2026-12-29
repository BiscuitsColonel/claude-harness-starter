# 注記（ruleid / ok）は、検出を報告する待ちの呼び出しの直前の行に置く。
import asyncio
import time
from time import sleep


def detected():
    # 暫定対応: DB の反映が遅いので待つ
    # ruleid: no-justified-timed-wait-python
    time.sleep(1)

    # ruleid: no-justified-timed-wait-python
    sleep(0.5)  # workaround for eventual consistency

    # タイミングによって失敗するので少し待ってからリトライする
    for _ in range(3):
        # ruleid: no-justified-timed-wait-python
        time.sleep(0.1)


async def detected_async():
    # HACK: give the consumer time to subscribe
    # ruleid: no-justified-timed-wait-python
    await asyncio.sleep(0.2)


def not_detected(interval):
    # 抑制の理由: 外部 API のレート制限が1秒あたり1件で、相手側に完了通知が無いため一旦待つ
    # ok: no-justified-timed-wait-python
    time.sleep(1)

    # 一定間隔で状態を問い合わせる
    # ok: no-justified-timed-wait-python
    time.sleep(interval)

    # 暫定の値（待ちの呼び出しではない）
    # ok: no-justified-timed-wait-python
    retries = 3

    # とりあえず待つ（コメントアウトしたコードは呼び出しではない）
    # time.sleep(1)
    # ok: no-justified-timed-wait-python
    return retries

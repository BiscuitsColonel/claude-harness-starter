# フィクスチャ: アサーションを含まない test_ 関数 → no-assertion-test-python が発火することを期待
def compute():
    return 42


def test_nothing():
    value = compute()
    print(value)

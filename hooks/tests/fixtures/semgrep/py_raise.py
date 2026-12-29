# フィクスチャ: raise を含む → no-raise-python が発火することを期待
def load(path):
    if not path:
        raise ValueError("path required")
    return path

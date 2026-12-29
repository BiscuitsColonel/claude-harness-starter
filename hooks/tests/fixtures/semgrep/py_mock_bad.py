# フィクスチャ: patch 注入引数（モック）をそのまま呼び出す
# → no-mock-target-python が発火することを期待
from unittest.mock import patch


@patch("mymodule.target_class")
def test_calls_mock_directly(mock_target_class):
    instance = mock_target_class()
    assert instance is not None

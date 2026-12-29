# フィクスチャ: @patch で依存を差し替えつつ実関数を呼ぶ正当なテスト
# → no-mock-target-python が沈黙することを期待
from unittest.mock import patch

from mymodule import real_function


@patch("mymodule.dependency")
def test_real_call(mock_dependency):
    result = real_function(1)
    assert result == 2

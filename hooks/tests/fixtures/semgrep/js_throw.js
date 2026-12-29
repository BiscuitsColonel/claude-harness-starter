// フィクスチャ: throw を含む → no-throw-js が発火することを期待
function guard(value) {
  if (!value) {
    throw new Error("value required");
  }
  return value;
}

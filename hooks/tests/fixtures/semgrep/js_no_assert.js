// フィクスチャ: expect を含まない it() → no-assertion-test-js が発火することを期待
it("does nothing useful", () => {
  const value = compute();
  console.log(value);
});

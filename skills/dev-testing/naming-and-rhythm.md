## テストの命名規則

```
Given_[前提条件]_When_[操作]_Then_[期待結果]
```

### 例

```java
// Java
@Test
void Given_EmptyCart_When_AddItem_Then_CartContainsOneItem() { }

```

```typescript
// TypeScript
describe('Cart', () => {
  it('Given empty cart, When add item, Then cart contains one item', () => {});
});
```

---

## TDDサイクルのリズム

Red（テスト作成〜失敗確認）が長引くならテストを分割する。Green（実装〜成功）が長引くなら仮実装を検討する。Refactor は必要な時だけ行う。

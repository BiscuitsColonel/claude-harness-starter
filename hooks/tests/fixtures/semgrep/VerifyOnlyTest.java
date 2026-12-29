// フィクスチャ: verify() のみの @Test → no-assertion-test-java が沈黙することを期待
class VerifyOnlyTest {
    @Test
    void checksInteraction() {
        service.run();
        verify(dependency).run();
    }
}

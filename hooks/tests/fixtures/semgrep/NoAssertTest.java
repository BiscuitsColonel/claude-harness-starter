// フィクスチャ: assert系もverify()も無い @Test → no-assertion-test-java が発火することを期待
class NoAssertTest {
    @Test
    void doesNothing() {
        Service service = new Service();
        service.run();
    }
}

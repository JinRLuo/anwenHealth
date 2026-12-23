package cn.anwen.health;

class Failure extends RuntimeException {
    final int status;
    Failure(int status, String message) { super(message); this.status = status; }

    static void check(boolean condition, int status, String message) {
        if (!condition) throw new Failure(status, message);
    }

    static void require(boolean condition) { check(condition, 400, "请求格式有误。"); }
}

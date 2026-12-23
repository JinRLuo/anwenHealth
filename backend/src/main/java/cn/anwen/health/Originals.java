package cn.anwen.health;

import java.io.IOException;
import java.util.HexFormat;
import org.springframework.stereotype.Service;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.slf4j.*;
import static cn.anwen.health.Failure.*;

@Service
class Originals {
    static final int MAX = 10 * 1024 * 1024;
    static final String TOO_LARGE = "单个文件不能超过 10 MB，请重新选择。";
    private static final Logger log = LoggerFactory.getLogger(Originals.class);
    private final Accounts accounts;
    private final Vault vault;
    private final ObjectsStore store;
    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final Settings config;

    Originals(Accounts accounts, Vault vault, ObjectsStore store, JdbcTemplate db, TransactionTemplate tx, Settings config) {
        this.accounts = accounts;
        this.vault = vault;
        this.store = store;
        this.db = db;
        this.tx = tx;
        this.config = config;
    }

    record Ticket(String ticket, String ext, long size) {}
    record Original(String ext, byte[] bytes) {}

    static String inspect(byte[] bytes) {
        String head = bytes.length < 8 ? "" : HexFormat.of().formatHex(bytes,0,8);
        if (head.startsWith("255044462d")) return "pdf";
        if (head.startsWith("ffd8ff")) return "jpg";
        if (head.equals("89504e470d0a1a0a")) return "png";
        throw new Failure(400,"仅支持 PDF、JPG 和 PNG 原件。");
    }

    Ticket stage(String owner, byte[] bytes) throws IOException {
        check(bytes.length <= MAX, 413, TOO_LARGE);
        String ext = inspect(bytes), id = Vault.token(), digest = vault.digest(owner,bytes);
        // Reserve before the network call. A failed PUT remains eligible for cleanup.
        tx.executeWithoutResult(status -> {
            accounts.lock(owner);
            long quota = accounts.info(owner).path("quota").asLong();
            check(accounts.usage(owner) + bytes.length <= quota, 413,
                    "上传后将超过 " + quota / Accounts.MB + " MB 空间上限，请先清理或扩容。");
            check(db.queryForObject("SELECT COUNT(*) FROM originals WHERE owner=?", Long.class,owner) < 5000,
                    413, "档案数量已达上限，请清理后重试。");
            db.update("INSERT INTO originals(id,owner,digest,ext,size,expires) VALUES(?,?,?,?,?,?)",
                    id,owner,digest,ext,bytes.length,System.currentTimeMillis()+3600000);
        });
        store.put(id,vault.seal(owner + ":" + id,bytes));
        check(db.update("UPDATE originals SET ready=1 WHERE id=?",id)==1,503,"上传失败，请重试。");
        return new Ticket(id,ext,bytes.length);
    }

    Original read(String owner, String doc) throws IOException {
        var files = db.queryForList("""
            SELECT o.id,o.ext,o.size FROM originals o JOIN documents d ON o.owner=d.owner AND o.doc=d.id
            WHERE o.owner=? AND o.doc=? AND o.ready=1 AND d.status<>'trash'
            """, owner, doc);
        check(!files.isEmpty(),404,"未找到资料。");
        var file = files.getFirst();
        String id = file.get("id").toString(), ext = file.get("ext").toString();
        int size = Math.toIntExact(((Number)file.get("size")).longValue());
        byte[] bytes = vault.open(owner+":"+id,store.get(id, Math.addExact(size,28)));
        check(inspect(bytes).equals(ext),500,"原件校验失败。");
        return new Original(ext,bytes);
    }

    @Scheduled(fixedDelay=60000,initialDelay=60000)
    void collect() {
        if (!config.jobs()) return;
        try {
            long now = System.currentTimeMillis();
            db.update("DELETE FROM orders WHERE paid IS NULL AND created<?",now - 30L*86400000);
            var expired = db.queryForList("SELECT id FROM originals WHERE doc IS NULL AND expires<=? ORDER BY expires LIMIT 100",
                    String.class,now);
            for (var id : expired) {
                try {
                    store.delete(id);
                    db.update("DELETE FROM originals WHERE id=? AND doc IS NULL AND expires<=?",id,now);
                } catch (Exception failure) { log.warn("原件清理失败，下轮重试"); }
            }
        } catch (RuntimeException failure) { log.warn("清理任务失败，下轮重试"); }
    }
}

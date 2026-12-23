package cn.anwen.health;

import java.nio.file.*;
import java.time.Duration;
import java.util.Arrays;
import org.slf4j.*;
import org.springframework.boot.*;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

/** Offline operator checks. No customer data or identifiers in output. */
@Component
class ReadinessCheck implements ApplicationRunner {
    private final Settings settings;
    private final Vault vault;
    private final ObjectsStore store;
    private final ArchiveRows rows;
    private final StringRedisTemplate redis;
    private final Qwen qwen;
    private static final Logger log = LoggerFactory.getLogger(ReadinessCheck.class);

    ReadinessCheck(Settings settings, Vault vault, ObjectsStore store, ArchiveRows rows, StringRedisTemplate redis, Qwen qwen) {
        this.settings=settings;
        this.vault=vault;
        this.store=store;
        this.rows=rows;
        this.redis=redis;
        this.qwen=qwen;
    }

    public void run(ApplicationArguments args) {
        String mode=System.getenv().getOrDefault("ANWEN_CHECK","");
        if (mode.isBlank()) return;
        if (settings.jobs() || !settings.migrate().isBlank()) throw new IllegalStateException("检查必须单独运行");
        try {
            switch (mode) {
                case "archive" -> verifyArchive();
                case "sample" -> verifySample();
                case "ocr" -> {
                    var result=qwen.recognize(new Originals.Original("jpg",Files.readAllBytes(Path.of("/app/share-card.jpg"))));
                    if (!result.text().replaceAll("\\s","").contains("健康档案管家")) throw new IllegalStateException();
                    log.info("公开封面中文识别通过");
                }
                default -> throw new IllegalStateException();
            }
        } catch (Exception e) {
            Throwable root=e;
            while (root.getCause()!=null && root.getCause()!=root) root=root.getCause();
            throw new IllegalStateException("检查失败 " + mode + " " + e.getClass().getSimpleName() + " "
                    + root.getClass().getSimpleName() + (e instanceof Failure f ? " HTTP "+f.status : ""));
        }
    }

    private void verifySample() throws Exception {
        byte[] sample=Files.readAllBytes(Path.of("/app/share-card.jpg"));
        String testId=Vault.token();
        store.put(testId,vault.seal("probe:"+testId,sample));
        try {
            var read=vault.open("probe:"+testId,store.get(testId,sample.length+28));
            if (!Arrays.equals(sample,read)) throw new IllegalStateException();
        } finally { store.delete(testId); }
        log.info("OSS 公开封面加密读写、回读和清理通过");
    }

    private void verifyArchive() throws Exception {
        String key=Sessions.PREFIX+"session:"+Vault.token();
        String value=Vault.token();
        redis.opsForValue().set(key,value,Duration.ofSeconds(30));
        if (!value.equals(redis.opsForValue().get(key))) throw new IllegalStateException();
        log.info("Redis 专用账号短期键校验通过");
        int docs=0,visits=0;
        var users=rows.db.queryForList("SELECT owner,revision FROM accounts");
        for (var user: users) {
            var state=rows.read(user.get("owner").toString(),((Number)user.get("revision")).longValue());
            docs+=state.docs.size();
            visits+=state.visits.size();
        }
        var originals=rows.db.queryForList("SELECT owner,id,size,digest,ext FROM originals WHERE doc IS NOT NULL AND ready=1");
        if (originals.size()!=docs) throw new IllegalStateException();
        for (var row : originals) {
            String owner=row.get("owner").toString(), id=row.get("id").toString();
            int length=Math.toIntExact(((Number)row.get("size")).longValue()+28);
            byte[] bytes=vault.open(owner+":"+id,store.get(id,length));
            if (!vault.digest(owner,bytes).equals(row.get("digest")) || !Originals.inspect(bytes).equals(row.get("ext")))
                throw new IllegalStateException();
        }
        log.info("回读成功 账号={} 就诊={} 资料={} 原件={}", users.size(),visits,docs,originals.size());
    }
}

package cn.anwen.health;

import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.annotation.PreDestroy;
import java.io.IOException;
import java.util.*;
import java.util.concurrent.*;
import org.slf4j.*;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import static cn.anwen.health.Fields.*;
import static cn.anwen.health.Failure.*;

@Service
class OcrQueue {
    private static final Logger log = LoggerFactory.getLogger(OcrQueue.class);
    private final Settings settings;
    private final Originals files;
    private final ArchiveRows rows;
    private final Accounts accounts;
    private final TransactionTemplate tx;
    private final Qwen qwen;
    private final Vault vault;
    private final Semaphore slots;
    private final ExecutorService workers = Executors.newVirtualThreadPerTaskExecutor();
    private final ConcurrentMap<String,Future<?>> running = new ConcurrentHashMap<>();
    private final Map<String,Preview> previews = Collections.synchronizedMap(new LinkedHashMap<>());
    private record Preview(long until, String text) {}
    private record Job(String id, String owner, String doc, String lease, int attempt) {}

    OcrQueue(Settings settings, Originals files, ArchiveRows rows, Accounts accounts,
             TransactionTemplate tx, Qwen qwen, Vault vault) {
        this.settings=settings;
        this.files=files;
        this.rows=rows;
        this.accounts=accounts;
        this.tx=tx;
        this.qwen=qwen;
        this.vault=vault;
        slots=new Semaphore(settings.workers());
    }

    boolean enabled() { return settings.jobs() && !settings.ocrKey().isBlank(); }

    // All calls are serialized on the account row, including creation in importFile.
    @Transactional
    public String enqueue(String owner, String doc, boolean auto) {
        check(enabled(),503,"后台识别暂不可用。");
        accounts.lock(owner);
        var original = rows.active(owner,doc);
        var active = rows.db.queryForList(
                "SELECT id FROM ocr_tasks WHERE owner=? AND doc=? AND phase IN ('queued','running')",
                String.class,owner,doc);
        if (!active.isEmpty()) return active.getFirst();
        String id = Vault.token();
        long now = System.currentTimeMillis();
        rows.db.update("DELETE FROM ocr_tasks WHERE owner=? AND doc=?",owner,doc);
        rows.db.update("""
            INSERT INTO ocr_tasks(id,owner,doc,phase,created,due,auto_fill,doc_version)
            VALUES(?,?,?,'queued',?,?,?,?)
            """,id,owner,doc,now,now,auto,original.path("updatedAt").asLong());
        return id;
    }

    // Draft suggestions are a projection, so worker completion cannot advance a user's
    // revision midway through a batch or overwrite fields entered on another device.
    void decorate(ArchiveRows.State state) {
        rows.db.query("SELECT * FROM ocr_tasks WHERE owner=? AND auto_fill=1", rs -> {
            var doc = state.docs.get(rs.getString("doc"));
            if (doc == null || !str(doc,"status").equals("todo") ||
                    doc.path("updatedAt").asLong()!=rs.getLong("doc_version")) return;
            String phase = rs.getString("phase"), id = rs.getString("id");
            if ("queued".equals(phase) || "running".equals(phase)) {
                doc.put("ocrTask",id);
                return;
            }
            if (!phase.equals("done")) return;
            var result = vault.unpack("ocr:"+id,rs.getBytes("suggestions"));
            var keys = doc.putArray("autoKeys");
            for (String key : KEYS) {
                if (!result.has(key) || (key.equals("examName") && !report(str(doc,"type")))) continue;
                if (!str(doc,key).isEmpty() && !("type".equals(key) && "其他".equals(str(doc,key)))) continue;
                doc.put(key,str(result,key));
                keys.add(key);
            }
            if (result.has("visitKind") && KINDS.contains(str(result,"visitKind")) && str(doc,"visitKind").isEmpty()) {
                doc.put("visitKind",str(result,"visitKind"));
            }
            if (keys.isEmpty()) doc.remove("autoKeys");
            else doc.put("visitMode",str(doc,"visitId").isEmpty() ? "auto" : "manual");
        },state.owner);
    }

    ObjectNode status(String owner, String doc, String id) {
        var tasks = rows.db.queryForList("SELECT phase,suggestions,error_code FROM ocr_tasks WHERE owner=? AND doc=? AND id=?",
                owner,doc,id);
        check(!tasks.isEmpty(),404,"未找到识别任务。");
        var row = tasks.getFirst();
        String phase = row.get("phase").toString();
        var result = object().put("phase",phase);
        if ("done".equals(phase)) {
            result.set("fields",vault.unpack("ocr:"+id,(byte[])row.get("suggestions")));
            var preview = previews.get(id);
            result.put("text",preview != null && preview.until > System.currentTimeMillis() ? preview.text : "");
        }
        if ("failed".equals(phase)) result.put("error","识别未完成，请重试或手动填写。");
        return result;
    }

    void cancel(String owner, String doc, String id) {
        int removed = rows.db.update("DELETE FROM ocr_tasks WHERE id=? AND owner=? AND doc=? AND phase IN ('queued','running')",
                id,owner,doc);
        if (removed==1) {
            var task = running.get(id);
            if (task != null) task.cancel(true);
        }
    }

    // Pre-queue clients still expect text in the same HTTP response.
    Qwen.Result synchronous(String owner, String doc) throws IOException {
        check(slots.tryAcquire(),429,"识别繁忙，请稍后重试。");
        try {
            var result = qwen.recognize(files.read(owner,doc));
            remember(owner,doc,result.fields());
            return result;
        }
        finally { slots.release(); }
    }

    // Persist OCR-determined visitKind even for older clients that do not round-trip it on saveDoc.
    private void remember(String owner, String doc, ObjectNode fields) {
        if (!KINDS.contains(str(fields,"visitKind"))) return;
        tx.executeWithoutResult(status -> {
            var active = rows.db.queryForList(
                    "SELECT id FROM ocr_tasks WHERE owner=? AND doc=? AND phase IN ('queued','running')",
                    String.class,owner,doc);
            if (!active.isEmpty()) return;
            String id = Vault.token();
            long now = System.currentTimeMillis();
            rows.db.update("DELETE FROM ocr_tasks WHERE owner=? AND doc=?",owner,doc);
            rows.db.update("""
                INSERT INTO ocr_tasks(id,owner,doc,phase,created,due,suggestions,auto_fill,doc_version)
                VALUES(?,?,?,'done',?,?,?,0,0)
                """,id,owner,doc,now,now,vault.pack("ocr:"+id,fields));
        });
    }

    String visitKind(String owner, String doc) {
        var found = rows.db.queryForList(
                "SELECT id,suggestions FROM ocr_tasks WHERE owner=? AND doc=? AND phase='done' AND suggestions IS NOT NULL",
                owner,doc);
        if (found.isEmpty()) return "";
        var row = found.getFirst();
        String kind = str(vault.unpack("ocr:"+row.get("id"),(byte[])row.get("suggestions")),"visitKind");
        return KINDS.contains(kind) ? kind : "";
    }

    private Job claim() {
        long now = System.currentTimeMillis();
        rows.db.update("UPDATE ocr_tasks SET phase='failed',lease=NULL WHERE phase='running' AND due<=? AND attempts>=3",now);
        var jobs = rows.db.query("""
            SELECT id,owner,doc,attempts FROM ocr_tasks
            WHERE phase IN ('queued','running') AND due<=? AND attempts<3
            ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED
            """, (r,n) -> new Job(r.getString(1),r.getString(2),r.getString(3),Vault.token(),r.getInt(4)+1),now);
        if (jobs.isEmpty()) return null;
        Job job = jobs.getFirst();
        rows.db.update("UPDATE ocr_tasks SET phase='running',attempts=?,due=?,lease=? WHERE id=?",
                job.attempt, now+180000, job.lease, job.id);
        return job;
    }

    @Scheduled(fixedDelay=1000)
    void dispatch() {
        if (!enabled()) return;
        previews.values().removeIf(p -> p.until <= System.currentTimeMillis());
        int free = slots.availablePermits();
        for (int i=0; i<free && slots.tryAcquire(); i++) {
            try {
                var job = tx.execute(status -> claim());
                if (job == null) { slots.release(); return; }
                FutureTask<Void> task = new FutureTask<>(() -> { process(job); return null; });
                running.put(job.id,task);
                workers.execute(() -> {
                    try { task.run(); }
                    finally { running.remove(job.id,task); slots.release(); }
                });
            } catch (RuntimeException error) {
                slots.release();
                log.warn("识别任务领取失败，将重试");
                return;
            }
        }
    }

    private void process(Job job) {
        try {
            var original = files.read(job.owner,job.doc);
            if (Thread.currentThread().isInterrupted() || rows.db.queryForObject(
                    "SELECT COUNT(*) FROM ocr_tasks WHERE id=? AND lease=?",Integer.class,job.id,job.lease) != 1) return;
            var result = qwen.recognize(original);
            int changed = rows.db.update("""
                UPDATE ocr_tasks SET phase='done',suggestions=?,lease=NULL,error_code=NULL
                WHERE id=? AND lease=? AND phase='running'
                """,vault.pack("ocr:"+job.id,result.fields()),job.id,job.lease);
            if (changed==1) synchronized (previews) {
                if (previews.size()>=16) previews.remove(previews.keySet().iterator().next());
                String text = result.text();
                previews.put(job.id,new Preview(System.currentTimeMillis()+120000,text.substring(0,Math.min(text.length(),180000))));
            }
        } catch (Exception error) {
            int code = error instanceof Failure failure ? failure.status : 503;
            boolean retry = (code==429 || code>=500) && job.attempt<3;
            rows.db.update("UPDATE ocr_tasks SET phase=?,due=?,lease=NULL,error_code=? WHERE id=? AND lease=?",
                    retry?"queued":"failed", System.currentTimeMillis()+5000L*job.attempt,code,job.id,job.lease);
        }
    }

    @PreDestroy
    void close() { workers.shutdownNow(); }
}

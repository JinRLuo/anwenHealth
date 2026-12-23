package cn.anwen.health;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;
import java.util.*;
import static java.nio.charset.StandardCharsets.UTF_8;
import static cn.anwen.health.ArchiveRows.State;
import static cn.anwen.health.Failure.*;
import static cn.anwen.health.Fields.*;

@Service
class Archives {
    private final ArchiveRows rows;
    private final Accounts accounts;
    private final OcrQueue queue;

    Archives(ArchiveRows rows, Accounts accounts, OcrQueue queue) {
        this.rows = rows;
        this.accounts = accounts;
        this.queue = queue;
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public ObjectNode snapshot(String owner) {
        return snapshot(owner, "");
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public ObjectNode snapshot(String owner, String knownRevision) {
        var revision = rows.db.queryForObject("SELECT revision FROM accounts WHERE owner=?", Long.class, owner);
        ObjectNode result;
        if (String.valueOf(revision).equals(knownRevision)) {
            result = object().put("revision", revision).put("unchanged", true);
        } else {
            var state = rows.read(owner, revision);
            queue.decorate(state);
            result = state.json();
        }
        result.put("storageBytes", accounts.usage(owner));
        result.set("account", accounts.info(owner));
        return result;
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public ObjectNode change(String owner, ObjectNode body) {
        var account = accounts.lock(owner);
        check(body.path("revision").isIntegralNumber() && account.revision == body.path("revision").longValue(),
                409, "档案已更新，请返回首页刷新后重试。");
        var state = rows.read(owner, account.revision);
        var input = body.path("input");
        String action = str(body, "action");
        JsonNode value = switch (action) {
            case "saveVisit" -> saveVisit(state, asObject(input));
            case "removeVisit" -> { removeVisit(state, input); yield null; }
            case "importFile" -> attach(state, asObject(input), false);
            case "saveDoc" -> saveDoc(state, asObject(input));
            case "bindDocs" -> { bind(state, asObject(input)); yield null; }
            case "removeDoc", "restoreDoc", "purgeDoc" -> trash(state, input.asText(), action);
            case "migrate" -> { migrate(state, asObject(input)); yield null; }
            default -> throw new Failure(400, "不支持的操作。");
        };
        check(state.json().toString().getBytes(UTF_8).length <= 4 * Accounts.MB, 413, "档案记录过多。");
        rows.db.update("UPDATE accounts SET revision=? WHERE owner=?", state.revision, owner);
        queue.decorate(state);
        var result = object();
        result.set("state", state.json());
        result.set("account", accounts.info(owner));
        if (value != null) result.set("result", value);
        return result;
    }

    static ObjectNode asObject(JsonNode input) {
        require(input.isObject());
        return (ObjectNode) input;
    }

    private ObjectNode saveVisit(State state, ObjectNode input) {
        var visit = visit(input, state);
        state.revision++;
        rows.saveVisit(state, visit);
        return visit;
    }

    private void removeVisit(State state, JsonNode input) {
        String id = input.isObject() ? str(input, "id") : input.asText();
        String docsMode = input.isObject() ? str(input, "docs") : "";
        require(docsMode.isEmpty() || docsMode.equals("delete") || docsMode.equals("todo"));
        state.visit(id);
        var linked = state.docs.values().stream().filter(d -> id.equals(str(d, "visitId"))).toList();
        check(linked.isEmpty() || !docsMode.isEmpty(),
                400, "还有资料关联本次就诊，请先解除关联。请同时检查待整理和最近删除。");
        long now = System.currentTimeMillis();
        for (var doc : linked) {
            String docId = str(doc, "id");
            doc.put("visitId", "");
            doc.remove("visitMode");
            if (!"trash".equals(str(doc, "status"))) {
                if (docsMode.equals("delete")) {
                    doc.put("previousStatus", str(doc, "status")).put("status", "trash").put("deletedAt", now);
                    rows.db.update("DELETE FROM ocr_tasks WHERE owner=? AND doc=?", state.owner, docId);
                } else {
                    doc.put("status", "todo");
                }
            }
            doc.put("updatedAt", Math.max(now, doc.path("updatedAt").asLong() + 1));
            rows.saveDoc(state, doc);
        }
        rows.db.update("DELETE FROM visits WHERE owner=? AND id=?", state.owner, id);
        state.visits.remove(id);
        state.revision++;
    }

    private ObjectNode saveDoc(State state, ObjectNode input) {
        String id = str(input, "id");
        var old = state.doc(id);
        var fields = old.deepCopy().setAll(input);
        String type = str(fields,"type"), status = str(fields,"status"), date = text(fields,"date");
        boolean confirmed = status.equals("ok");
        boolean unknown = date.isBlank() && fields.path("dateUnknown").equals(BooleanNode.TRUE);
        check(TYPES.contains(type), 400, "请选择资料类型。");
        check(date.isEmpty() || date(date), 400, "请核对资料日期。");
        require(confirmed || status.equals("todo"));
        check(confirmed || !str(old,"status").equals("ok"), 400, "已归档资料不能被草稿覆盖。");
        String title = text(fields,"title"), org = text(fields,"org"), dept = text(fields,"dept");
        check(!confirmed || (!title.isEmpty() && !org.isEmpty() && !dept.isEmpty() && (!date.isEmpty() || unknown)),
                400, "请填写资料名称、医院、科室和日期，或标记原件未注明的内容。");
        var doc = old.deepCopy().put("title",title).put("type",type).put("org",org).put("dept",dept)
                .put("date",date).put("dateUnknown",unknown).put("status",status)
                .put("examName",report(type) ? text(fields,"examName") : "");
        String mode = str(input.has("visitId") ? input : fields, "visitMode");
        String visitKind = str(fields, "visitKind");
        if (!KINDS.contains(visitKind)) visitKind = "";
        String visitId = text(fields, "visitId");
        if (mode.equals("auto")) {
            visitId = match(doc, state.visits.values());
            if (visitId == null) {
                visitId = "";
                if (confirmed) {
                    String kind = !visitKind.isEmpty() ? visitKind : queue.visitKind(state.owner, id);
                    if (!KINDS.contains(kind)) kind = "门诊";
                    String visitDept = kind.equals("体检") && UNKNOWN.equals(dept) ? "" : dept;
                    var created = visit(object().put("kind", kind).put("org", org).put("dept", visitDept).put("start", date), state);
                    rows.saveVisit(state, created);
                    visitId = str(created, "id");
                }
            }
        } else if (!visitId.isEmpty()) state.visit(visitId);
        doc.put("visitId", visitId);
        doc.remove(List.of("autoKeys","typeChosen","visitMode","visitKind"));
        if ("manual".equals(mode) && visitId.isEmpty()) doc.put("visitMode","manual");
        if (!confirmed) {
            if ("auto".equals(mode)) doc.put("visitMode","auto");
            if (!visitKind.isEmpty()) doc.put("visitKind",visitKind);
            if (fields.path("typeChosen").equals(BooleanNode.TRUE)) doc.put("typeChosen",true);
            var keys = doc.putArray("autoKeys");
            if (fields.path("autoKeys").isArray()) for (String key : KEYS) {
                if (!str(doc,key).isEmpty() && !UNKNOWN.equals(str(doc,key)) &&
                        fields.path("autoKeys").valueStream().anyMatch(k -> key.equals(k.asText()))) keys.add(key);
            }
            if (keys.isEmpty()) doc.remove("autoKeys");
        }
        state.revision++;
        doc.put("updatedAt", Math.max(System.currentTimeMillis(), old.path("updatedAt").asLong() + 1));
        rows.saveDoc(state, doc);
        if (confirmed) rows.db.update("DELETE FROM ocr_tasks WHERE owner=? AND doc=?",state.owner,id);
        return doc;
    }

    private void bind(State state, ObjectNode input) {
        String visit = str(input, "visitId");
        state.visit(visit);
        var ids = input.path("ids");
        require(ids.isArray() && !ids.isEmpty());
        Set<String> seen = new HashSet<>();
        for (var item : ids) {
            if (!seen.add(item.asText())) continue;
            var doc = state.doc(item.asText());
            check(str(doc,"status").equals("ok") && str(doc,"visitId").isBlank(), 400, "只能选择未关联的已归档资料。");
            rows.saveDoc(state, doc.put("visitId",visit).put("updatedAt", System.currentTimeMillis()));
        }
        state.revision++;
    }

    private ObjectNode trash(State state, String id, String action) {
        var doc = state.docs.get(id);
        boolean remove = action.equals("removeDoc");
        check(doc != null && remove != "trash".equals(str(doc,"status")), 400, "资料已移除或已恢复。");
        state.revision++;
        String owner = state.owner;
        if (action.equals("purgeDoc")) {
            check(rows.db.update("UPDATE originals SET doc=NULL,expires=0 WHERE owner=? AND doc=?", owner,id) == 1,
                    400, "未找到原件。");
            rows.db.update("DELETE FROM documents WHERE owner=? AND id=?", owner, id);
            state.docs.remove(id);
            return null;
        }
        long now = System.currentTimeMillis();
        if (remove) {
            doc.put("previousStatus", str(doc, "status")).put("status","trash").put("deletedAt",now);
            rows.db.update("DELETE FROM ocr_tasks WHERE owner=? AND doc=?", owner, id);
        } else {
            doc.put("status", str(doc,"previousStatus"));
            doc.remove(List.of("previousStatus","deletedAt"));
        }
        rows.saveDoc(state, doc.put("updatedAt",now));
        return doc;
    }

    private ObjectNode attach(State state, ObjectNode input, boolean migrating) {
        String ticket = str(input, "ticket"), owner = state.owner, source = str(input,"source");
        String name = str(input,"name"), visit = str(input,"visitId");
        require(ticket.matches("[a-f0-9]{64}") && name.length() <= 255 && List.of("微信聊天","拍照","相册").contains(source));
        var files = rows.db.queryForList("SELECT * FROM originals WHERE id=? AND owner=? AND ready=1 AND expires>? FOR UPDATE",
                ticket, owner, System.currentTimeMillis());
        check(!files.isEmpty(),400,"上传已过期，请重新选择原件。");
        var file = files.getFirst();
        String ext = file.get("ext").toString();
        long size = ((Number)file.get("size")).longValue();
        check(size <= Originals.MAX,413,Originals.TOO_LARGE);
        var duplicate = rows.db.queryForList("SELECT doc FROM originals WHERE owner=? AND digest=? AND doc IS NOT NULL",
                String.class, owner, file.get("digest"));
        var result = object().put("duplicate", !duplicate.isEmpty());
        if (!duplicate.isEmpty()) {
            rows.db.update("UPDATE originals SET expires=0 WHERE id=?", ticket);
            return result.set("doc",state.docs.get(duplicate.getFirst()));
        }
        if (!visit.isBlank()) state.visit(visit);
        String id = "d" + (++state.revision);
        long now = System.currentTimeMillis();
        var doc = object().put("id",id).put("source",source).put("ext",ext).put("size",size)
                .put("name",name.isEmpty() ? (ext.equals("pdf") ? "资料.pdf" : "照片." + ext) : name)
                .put("status","todo").put("visitId",visit).put("title","").put("org","").put("dept","")
                .put("examName","").put("type","其他").put("date","").put("dateUnknown",false)
                .put("createdAt",now).put("updatedAt",now);
        rows.saveDoc(state,doc);
        rows.db.update("UPDATE originals SET doc=?,expires=NULL WHERE id=?",id,ticket);
        accounts.reward(owner);
        if (!migrating && "qwen".equals(str(input, "autoOcr")) && queue.enabled())
            result.put("ocrTask",queue.enqueue(owner,id,true));
        return result.set("doc",doc);
    }

    private static void preserveTimes(ObjectNode value, JsonNode old) {
        for (String key : List.of("createdAt","updatedAt","deletedAt")) {
            if (value.has(key) && old.path(key).isIntegralNumber() && old.path(key).asLong() > 0)
                value.put(key, old.path(key).asLong());
        }
    }

    // Client-side legacy import has new ids. Server SQLite import preserves ids instead.
    private void migrate(State state, ObjectNode input) {
        check(state.revision == 1,409,"云端已有档案，无法覆盖。");
        var visits = input.path("visits");
        var docs = input.path("docs");
        require(visits.isArray() && docs.isArray() && visits.size() + docs.size() <= 2000);
        Map<String,String> ids = new HashMap<>();
        for (int i = visits.size()-1; i >= 0; i--) {
            var old = asObject(visits.get(i));
            var key = str(old,"id");
            require(key.matches("v[1-9][0-9]*") && !ids.containsKey(key));
            var value = saveVisit(state, old.deepCopy().put("id",""));
            ids.put(key,str(value,"id"));
            preserveTimes(value,old);
            rows.saveVisit(state, value);
        }
        for (int i = docs.size()-1; i >= 0; i--) {
            var old = asObject(docs.get(i));
            String key = str(old,"visitId");
            require(key.isBlank() || ids.containsKey(key));
            var data = old.deepCopy().put("visitId",ids.getOrDefault(key,""));
            var attached = attach(state,data,true);
            var doc = attached.path("doc");
            require(!attached.path("duplicate").asBoolean() && str(doc,"ext").equals(str(old,"ext"))
                    && doc.path("size").longValue() == old.path("size").asLong());
            String id = str(doc,"id");
            boolean removed = "trash".equals(str(old,"status"));
            data.put("id",id).put("status",str(old,removed ? "previousStatus":"status"));
            var saved = saveDoc(state,data);
            if (removed) saved = trash(state,id,"removeDoc");
            preserveTimes(saved,old);
            rows.saveDoc(state,saved);
        }
    }
}

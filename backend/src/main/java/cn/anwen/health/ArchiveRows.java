package cn.anwen.health;

import com.fasterxml.jackson.databind.node.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import java.util.*;
import static cn.anwen.health.Failure.*;

@Component
class ArchiveRows {
    final JdbcTemplate db;
    private final Vault vault;

    ArchiveRows(JdbcTemplate db, Vault vault) {
        this.db = db;
        this.vault = vault;
    }

    static class State {
        final String owner;
        long revision;
        final SequencedMap<String,ObjectNode> visits = new LinkedHashMap<>();
        final SequencedMap<String,ObjectNode> docs = new LinkedHashMap<>();

        State(String owner, long revision) { this.owner = owner; this.revision = revision; }

        ObjectNode json() {
            var result = JsonNodeFactory.instance.objectNode().put("revision", revision);
            result.putArray("visits").addAll(visits.values());
            result.putArray("docs").addAll(docs.values());
            return result;
        }
        ObjectNode visit(String id) {
            check(visits.containsKey(id), 400, "这次就诊已不存在，请重新选择。");
            return visits.get(id);
        }
        ObjectNode doc(String id) {
            ObjectNode doc = docs.get(id);
            check(doc != null && !doc.path("status").asText().equals("trash"), 404, "未找到资料。");
            return doc;
        }
    }

    State read(String owner, long revision) {
        State state = new State(owner, revision);
        db.query("SELECT id,payload FROM visits WHERE owner=? ORDER BY sequence_no DESC", rs -> {
            String id = rs.getString(1);
            state.visits.put(id, vault.unpack(owner + ":" + id, rs.getBytes(2)));
        }, owner);
        db.query("SELECT id,payload FROM documents WHERE owner=? ORDER BY sequence_no DESC", rs -> {
            String id = rs.getString(1);
            state.docs.put(id, vault.unpack(owner + ":" + id, rs.getBytes(2)));
        }, owner);
        return state;
    }

    void saveVisit(State state, ObjectNode value) {
        String id = value.path("id").asText();
        boolean create = !state.visits.containsKey(id);
        if (create) state.visits.putFirst(id, value);
        else state.visits.put(id, value);
        byte[] data = vault.pack(state.owner + ":" + id, value);
        if (create) db.update("INSERT INTO visits(owner,id,sequence_no,payload) VALUES(?,?,?,?)",
                state.owner, id, state.revision, data);
        else db.update("UPDATE visits SET payload=? WHERE owner=? AND id=?", data, state.owner, id);
    }

    void saveDoc(State state, ObjectNode value) {
        String id = value.path("id").asText();
        boolean create = !state.docs.containsKey(id);
        if (create) state.docs.putFirst(id, value);
        else state.docs.put(id, value);
        String visit = value.path("visitId").asText("");
        String status = value.path("status").asText();
        byte[] data = vault.pack(state.owner + ":" + id, value);
        if (create) db.update("INSERT INTO documents(owner,id,sequence_no,visit_id,status,payload) VALUES(?,?,?,NULLIF(?,''),?,?)",
                state.owner, id, state.revision, visit, status, data);
        else db.update("UPDATE documents SET visit_id=NULLIF(?,''),status=?,payload=? WHERE owner=? AND id=?",
                visit, status, data, state.owner, id);
    }

    ObjectNode active(String owner, String doc) {
        var result = db.query("SELECT payload FROM documents WHERE owner=? AND id=? AND status<>'trash'",
                (r, n) -> vault.unpack(owner + ":" + doc, r.getBytes(1)), owner, doc);
        check(!result.isEmpty(), 404, "未找到资料。");
        return result.getFirst();
    }
}

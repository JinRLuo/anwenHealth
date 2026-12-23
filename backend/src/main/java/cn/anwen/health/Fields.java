package cn.anwen.health;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.*;
import java.time.*;
import java.util.*;
import static cn.anwen.health.Failure.*;

final class Fields {
    static final List<String> TYPES = List.of("检验","检查","病历","处方","票据","其他");
    static final List<String> KEYS = List.of("title","type","date","org","dept","examName");
    static final String UNKNOWN = "原件未注明";

    static ObjectNode object() { return JsonNodeFactory.instance.objectNode(); }
    static String str(JsonNode input, String key) {
        return input.path(key).isTextual() ? input.get(key).textValue() : "";
    }
    static String text(JsonNode input, String key) {
        String value = str(input, key).strip();
        check(value.length() <= (key.equals("note") ? 500 : 100), 400, "填写内容过长。");
        return value;
    }
    static String today() { return LocalDate.now(ZoneId.of("Asia/Shanghai")).toString(); }
    static boolean date(String value) {
        if (!value.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}")) return false;
        try { return LocalDate.parse(value).getYear() >= 1900; }
        catch (DateTimeException invalid) { return false; }
    }
    static String normalized(String value) {
        String n = value.replaceAll("(?U)\\s+","").replace('（','(').replace('）',')').toLowerCase(Locale.ROOT);
        return UNKNOWN.equals(n) ? "" : n;
    }
    static boolean report(String type) { return "检查".equals(type) || "检验".equals(type); }

    static ObjectNode suggestions(JsonNode input) {
        var result = object();
        for (String key : KEYS) {
            String value = str(input, key).strip();
            if (value.isBlank() || value.length() > 100 || UNKNOWN.equals(value)) continue;
            if (key.equals("date") && (!date(value) || value.compareTo(today()) > 0)) continue;
            if (key.equals("type") && !TYPES.contains(value)) continue;
            if (key.equals("examName") && (value.matches("(检查|检验|化验)?报告单?") ||
                    (result.has("type") && !report(str(result, "type"))))) continue;
            result.put(key, value);
        }
        return result;
    }

    static ObjectNode visit(ObjectNode input, ArchiveRows.State state) {
        String id = str(input, "id");
        var old = id.isEmpty() ? object() : state.visit(id);
        var fields = old.deepCopy().setAll(input);
        String kind = str(fields, "kind"), org = text(fields, "org"), dept = text(fields, "dept");
        String start = str(fields, "start"), time = kind.equals("住院") ? "" : text(fields, "time");
        String end = kind.equals("住院") ? text(fields, "end") : "";
        require(List.of("门诊","住院","体检").contains(kind));
        check(!org.isBlank() && (kind.equals("体检") || !dept.isBlank()) && date(start),
                400, "请填写机构、科室和有效的就诊日期。");
        check(end.isEmpty() || (date(end) && end.compareTo(start) >= 0), 400, "出院日期无效或早于入院日期。");
        check(time.isEmpty() || time.matches("([01][0-9]|2[0-3]):[0-5][0-9]"),400,"请填写有效的就诊时间。");
        long now = System.currentTimeMillis();
        var visit = object().put("id", id.isEmpty() ? "v" + (state.revision + 1) : id).put("kind", kind)
                .put("org", org).put("dept", dept).put("start", start).put("time", time).put("end", end)
                .put("note", text(fields,"note")).put("createdAt", old.path("createdAt").asLong(now)).put("updatedAt", now);
        var tags = visit.putArray("tags");
        require(!fields.hasNonNull("tags") || fields.path("tags").isArray());
        for (var tag : fields.path("tags")) {
            require(tag.isTextual());
            String name = tag.asText().strip();
            check(name.length() <= 20,400,"每个标签最多 20 个字符。");
            if (!name.isBlank()) tags.add(name);
        }
        check(tags.size() <= 10,400,"单次就诊最多关联 10 个标签。");
        return visit;
    }

    static String inferredVisitKind(String title, String org, String dept, String examName) {
        String t = UNKNOWN.equals(title) ? "" : title;
        String o = UNKNOWN.equals(org) ? "" : org;
        String d = UNKNOWN.equals(dept) ? "" : dept;
        String e = UNKNOWN.equals(examName) ? "" : examName;
        if (t.contains("体检") || e.contains("体检") || o.contains("体检") || o.contains("健康管理中心") ||
                d.contains("体检") || d.contains("健康管理中心") || d.matches("健康管理[部科]?")) {
            return "体检";
        }
        return "门诊";
    }

    // null means no match, empty means ambiguous or incomplete; only the first may create a visit.
    static String match(ObjectNode doc, Collection<ObjectNode> visits) {
        String org = normalized(str(doc,"org")), dept = normalized(str(doc,"dept")), date = str(doc,"date");
        if (org.isEmpty() || !date(date)) return "";
        List<String> matches = new ArrayList<>(), exact = new ArrayList<>();
        for (var visit : visits) {
            if (!org.equals(normalized(str(visit,"org")))) continue;
            String start = str(visit,"start"), end = str(visit,"end");
            if (str(visit,"kind").equals("住院")) {
                if (date.compareTo(start) < 0 || date.compareTo(end.isBlank() ? today() : end) > 0) continue;
            } else if (!start.equals(date)) continue;
            matches.add(str(visit,"id"));
            if (!dept.isEmpty() && dept.equals(normalized(str(visit,"dept")))) exact.add(str(visit,"id"));
        }
        if (matches.isEmpty()) return null;
        if (matches.size() == 1) return matches.getFirst();
        return exact.size() == 1 ? exact.getFirst() : "";
    }
}

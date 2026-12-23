package cn.anwen.health;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;
import static cn.anwen.health.Fields.*;

class RulesTest {
    private final ObjectMapper json = new ObjectMapper();
    private final Settings config = new Settings(8788,"wx-test","test","11".repeat(32),"disk","target/objects",
            "","mock","","",0,"","",1,false,"");

    @Test void suggestionsDoNotControlArchiveState() {
        var input=object().put("visitId","v1").put("type","病历").put("date","2025-02-29")
                .put("title","  样本  ").put("examName","项目").put("status","ok").put("org","原件未注明");
        assertThat(suggestions(input)).isEqualTo(object().put("title","样本").put("type","病历"));
    }

    @Test void uniqueDepartmentDisambiguatesOverlappingVisits() {
        var doc=object().put("org","测 试（东区）").put("date","2025-01-02").put("dept","内科");
        var first=object().put("id","v1").put("org","测试(东区)").put("kind","住院").put("dept","内科")
                .put("start","2024-12-29").put("end","2025-01-02");
        var second=first.deepCopy().put("id","v2").put("kind","门诊").put("start","2025-01-02").put("dept","外科");
        assertThat(match(doc,List.of(first,second))).isEqualTo("v1");
        assertThat(match(doc,List.of(first,second.put("dept","内科")))).isEmpty();
        assertThat(match(doc.put("date","2025-01-03"),List.of(first,second))).isNull();
    }

    @Test void encryptedRowsCannotBeReassigned() {
        var vault=new Vault(config,json);
        var item=object().put("title","示例报告");
        var data=vault.pack("owner1:d2",item);
        assertThat(vault.unpack("owner1:d2",data)).isEqualTo(item);
        assertThatThrownBy(()->vault.unpack("owner2:d2",data)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(()->vault.unpack("owner1:d3",data)).isInstanceOf(IllegalStateException.class);
    }

    @Test void pdfFallbackRetainsTextOnlyInMemory() throws Exception {
        var requests=new ArrayList<ObjectNode>();
        var service=new Qwen(json,null,config) {
            @Override JsonNode request(String path,ObjectNode data,long until,boolean fallback) {
                assertThat(path).isEqualTo("responses");
                assertThat(data.get("store").booleanValue()).isFalse();
                requests.add(data);
                if (fallback) return null;
                var result=object().put("status","completed");
                result.putArray("output").addObject().put("type","message").put("role","assistant")
                        .put("status","completed").putArray("content").addObject().put("type","output_text")
                        .put("text",data.has("ocr_options") ? "合成原文" : "[{\"title\":\"样本\",\"status\":\"ok\"}]");
                return result;
            }
        };
        var result=service.recognize(new Originals.Original("pdf","%PDF-1.4\n%%EOF".getBytes()));
        assertThat(result.text()).isEqualTo("合成原文");
        assertThat(result.fields()).isEqualTo(object().put("title","样本"));
        assertThat(requests).hasSize(3);
        assertThat(requests.get(1).at("/ocr_options/task").asText()).isEqualTo("document_parsing");
        assertThat(requests.get(2).toString()).doesNotContain("file_data");
    }
}

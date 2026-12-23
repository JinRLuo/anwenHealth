package cn.anwen.health;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.*;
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
        assertThat(requests.get(2).at("/input/0/content/0/text").asText())
                .contains("\"examName\":\"\"")
                .doesNotContain("无可见文字时 text 也留空");
    }

    private static HttpResponse<byte[]> httpResponse(int status, String body) {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        return new HttpResponse<>() {
            public int statusCode() { return status; }
            public HttpRequest request() { return null; }
            public Optional<HttpResponse<byte[]>> previousResponse() { return Optional.empty(); }
            public HttpHeaders headers() { return HttpHeaders.of(Map.of(), (a, b) -> true); }
            public byte[] body() { return bytes; }
            public Optional<SSLSession> sslSession() { return Optional.empty(); }
            public URI uri() { return URI.create("https://dashscope.aliyuncs.com/compatible-mode/v1/responses"); }
            public HttpClient.Version version() { return HttpClient.Version.HTTP_1_1; }
        };
    }

    private static HttpClient stubHttp(Queue<HttpResponse<byte[]>> responses) {
        return new HttpClient() {
            public Optional<CookieHandler> cookieHandler() { return Optional.empty(); }
            public Optional<Duration> connectTimeout() { return Optional.empty(); }
            public Redirect followRedirects() { return Redirect.NEVER; }
            public Optional<ProxySelector> proxy() { return Optional.empty(); }
            public SSLContext sslContext() { return null; }
            public SSLParameters sslParameters() { return null; }
            public Optional<Authenticator> authenticator() { return Optional.empty(); }
            public Version version() { return Version.HTTP_1_1; }
            public Optional<Executor> executor() { return Optional.empty(); }
            @SuppressWarnings("unchecked")
            public <T> HttpResponse<T> send(HttpRequest req, HttpResponse.BodyHandler<T> handler) {
                return (HttpResponse<T>) Objects.requireNonNull(responses.poll());
            }
            public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest req, HttpResponse.BodyHandler<T> handler) {
                throw new UnsupportedOperationException();
            }
            public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest req, HttpResponse.BodyHandler<T> handler,
                    HttpResponse.PushPromiseHandler<T> push) {
                throw new UnsupportedOperationException();
            }
        };
    }

    @Test void pdfPageLimitParsesTopLevelAndNestedDashScopeErrors() throws Exception {
        var parsed = object().put("status","completed");
        parsed.putArray("output").addObject().put("type","message").put("role","assistant")
                .put("status","completed").putArray("content").addObject().put("type","output_text")
                .put("text","第 1/11 页 体检报告");
        var extracted = object().put("status","completed");
        extracted.putArray("output").addObject().put("type","message").put("role","assistant")
                .put("status","completed").putArray("content").addObject().put("type","output_text")
                .put("text","{\"title\":\"健康体检报告\",\"type\":\"检查\",\"date\":\"2023-07-17\",\"org\":\"示例医院\",\"dept\":\"\",\"examName\":\"\",\"visitKind\":\"体检\"}");
        var queue = new ArrayDeque<>(List.of(
                httpResponse(400,"{\"request_id\":\"r1\",\"code\":\"InvalidParameter\",\"message\":\"<400> InternalError.Algo.InvalidParameter: VLOCR input PDF page count (11) exceeds limit (10)\"}"),
                httpResponse(200,parsed.toString()),
                httpResponse(200,extracted.toString()),
                httpResponse(400,"{\"error\":{\"message\":\"PDF page count (12) exceeds limit (10)\"}}"),
                httpResponse(400,"{\"message\":\"PDF page count (51) exceeds limit (10)\"}"),
                httpResponse(400,"not-json")
        ));
        var service = new Qwen(json,stubHttp(queue),config);
        var result = service.recognize(new Originals.Original("pdf","%PDF-1.4\n%%EOF".getBytes()));
        assertThat(result.text()).isEqualTo("第 1/11 页 体检报告");
        assertThat(result.fields()).isEqualTo(object().put("title","健康体检报告").put("type","检查")
                .put("date","2023-07-17").put("org","示例医院").put("visitKind","体检"));

        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        assertThat(service.request("responses",object(),deadline,true)).isNull();
        assertThatThrownBy(() -> service.request("responses",object(),deadline,true))
                .isInstanceOf(Failure.class).hasMessageContaining("50 页");
        assertThatThrownBy(() -> service.request("responses",object(),deadline,true))
                .isInstanceOf(Failure.class).satisfies(e -> assertThat(((Failure) e).status).isEqualTo(422));
    }

    @Test void suggestionsAcceptOnlyWhitelistedVisitKind() {
        assertThat(suggestions(object().put("title","健康体检报告").put("visitKind","体检")))
                .isEqualTo(object().put("title","健康体检报告").put("visitKind","体检"));
        assertThat(suggestions(object().put("title","出院小结").put("visitKind","住院")))
                .isEqualTo(object().put("title","出院小结").put("visitKind","住院"));
        assertThat(suggestions(object().put("title","急诊记录").put("visitKind","急诊")))
                .isEqualTo(object().put("title","急诊记录"));
    }
}

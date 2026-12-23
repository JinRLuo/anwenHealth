package cn.anwen.health;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.net.URI;
import java.net.http.*;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import static cn.anwen.health.Fields.*;
import static java.nio.charset.StandardCharsets.UTF_8;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

@SpringBootTest(webEnvironment=SpringBootTest.WebEnvironment.RANDOM_PORT,properties={
        "spring.datasource.url=jdbc:mysql://127.0.0.1:23306/anwen_test?allowPublicKeyRetrieval=true&useSSL=false",
        "spring.datasource.username=anwen_test","spring.datasource.password=anwen_local_test",
        "spring.data.redis.host=127.0.0.1","spring.data.redis.port=26379",
        "spring.data.redis.password=anwen_local_test","spring.data.redis.username=",
        "anwen.upload-port=28788","anwen.app-id=wx-test","anwen.secret=test","anwen.storage=disk",
        "anwen.directory=target/objects","anwen.jobs=true","anwen.migrate=","anwen.ocr-key=test",
        "anwen.archive-key=1111111111111111111111111111111111111111111111111111111111111111",
        "anwen.offer-id=test","anwen.pay-key=test","anwen.push-token=test","anwen.push-key=","anwen.pay-env=0"
})
@EnabledIfEnvironmentVariable(named="ANWEN_INTEGRATION",matches="true")
class IntegrationTest {
    @LocalServerPort int api;
    @Autowired JdbcTemplate db;
    @Autowired SqliteImport importer;
    @Autowired Vault vault;
    @Autowired Archives archives;
    @Autowired Originals files;
    @Autowired Accounts accounts;
    @Autowired Sessions sessions;
    @Autowired Payments payments;
    @Autowired OcrQueue queue;
    @Autowired ObjectMapper json;
    @MockitoBean WeChat wechat;
    @MockitoBean Qwen qwen;
    HttpClient http = HttpClient.newHttpClient();

    @BeforeEach
    void resetTestDatabase() throws Exception {
        try (var connection = db.getDataSource().getConnection()) {
            assertThat(connection.getMetaData().getURL()).startsWith("jdbc:mysql://127.0.0.1:23306/anwen_test?");
            assertThat(connection.getCatalog()).isEqualTo("anwen_test");
            assertThat(connection.getMetaData().getUserName()).startsWith("anwen_test@");
        }
        for (String table : List.of("ocr_tasks","originals","documents","visits","orders","referrals","accounts"))
            db.update("DELETE FROM "+table);
        db.update("UPDATE archive_config SET imported=NULL WHERE id=1");
        when(wechat.exchange(anyString())).thenAnswer(call -> object().put("openid",(String)call.getArgument(0)).put("session_key","sk"));
        when(qwen.recognize(any())).thenReturn(new Qwen.Result("测试全文",object().put("title","建议标题")));
    }

    @Test void importNodeSnapshot(@TempDir Path dir) throws Exception {
        Path snapshot = dir.resolve("archive.sqlite");
        var proc = new ProcessBuilder("node","src/test/legacy.cjs",snapshot.toString(),"target/objects").inheritIO().start();
        assertThat(proc.waitFor()).isZero();
        importer.copy(snapshot);
        var owner = vault.fingerprint("owner:legacy");
        var state = archives.snapshot(owner);
        assertThat(state.path("revision").asLong()).isEqualTo(3);
        assertThat(state.at("/docs/0/visitId").asText()).isEqualTo("v2");
        assertThat(state.at("/account/invites/pending").asInt()).isEqualTo(1);
        assertThat(files.read(owner,"d3").bytes()).isEqualTo("%PDF-test legacy".getBytes(UTF_8));
        assertThatThrownBy(()->importer.copy(snapshot)).isInstanceOf(IllegalStateException.class);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM orders",Integer.class)).isEqualTo(1);
    }

    HttpResponse<byte[]> request(int port,String path,String method,String auth,String data,int status) throws Exception {
        var b=HttpRequest.newBuilder(URI.create("http://127.0.0.1:"+port+"/v1/"+path));
        if (auth!=null) b.header("Authorization","Bearer "+auth);
        b.header("Content-Type",port==28788 ? "multipart/form-data; boundary=xxx" : "application/json");
        b.method(method,data==null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(data));
        var response=http.send(b.build(),HttpResponse.BodyHandlers.ofByteArray());
        assertThat(response.statusCode()).as("%s %s",path,
                new String(response.body(),0,Math.min(180,response.body().length),UTF_8)).isEqualTo(status);
        return response;
    }
    JsonNode post(String path,String token,JsonNode body,int status) throws Exception {
        return json.readTree(request(api,path,"POST",token,body.toString(),status).body());
    }
    ObjectNode command(long revision,String action,JsonNode input) {
        return object().put("revision",revision).put("action",action).set("input",input);
    }
    String token(String code) throws Exception {
        return str(post("login",null,object().put("code",code),200),"token");
    }
    JsonNode attach(String token,boolean auto) throws Exception {
        String data="--xxx\r\nContent-Disposition: form-data; name=\"file\"; filename=\"test.pdf\"\r\n"
                +"Content-Type: application/pdf\r\n\r\n%PDF-fake\n%%EOF\r\n--xxx--\r\n";
        var uploaded=json.readTree(request(28788,"upload","POST",token,data,201).body());
        var input=object().put("ticket",str(uploaded,"ticket")).put("source","相册");
        if (auto) input.put("autoOcr","qwen");
        return post("archive",token,command(1,"importFile",input),200);
    }

    @Test void dualPortsRedisIsolationAndVersion() throws Exception {
        request(api,"archive","GET",null,null,401);
        request(28788,"archive","GET",null,null,404);
        request(api,"upload","POST",null,"",404);
        request(28788,"upload","POST",null,"",401);
        String a=token("one"), b=token("two");
        var doc=attach(a,false).at("/result/doc");
        assertThat(str(doc,"id")).isEqualTo("d2");
        request(api,"original/d2","GET",b,null,404);
        assertThat(attach(b,false).at("/result/doc/id").asText()).isEqualTo("d2");
        request(api,"original/d2","GET",a,null,200);
        post("ocr/d2",a,object(),400);
        assertThat(post("ocr/d2?provider=qwen",a,object(),200).path("text").asText()).isEqualTo("测试全文");
        var fields=object().put("id","d2").put("visitMode","auto").put("type","检查").put("status","ok")
                .put("org","测试医院").put("dept","示例科").put("date","2026-01-02").put("title","示例")
                .put("recognizedText","不可保存").put("ext","jpg");
        var archived=post("archive",a,command(2,"saveDoc",fields),200);
        assertThat(archived.at("/result/visitId").asText()).isEqualTo("v3");
        assertThat(archived.at("/result/ext").asText()).isEqualTo("pdf");
        assertThat(archived.at("/result/recognizedText").isMissingNode()).isTrue();
        var refresh=HttpRequest.newBuilder(URI.create("http://127.0.0.1:"+api+"/v1/archive"))
                .header("Authorization","Bearer "+a).header("X-Anwen-Revision","3").build();
        var shortResponse=json.readTree(http.send(refresh,HttpResponse.BodyHandlers.ofByteArray()).body());
        assertThat(shortResponse.path("unchanged").asBoolean()).isTrue();
        assertThat(shortResponse.has("docs")).isFalse();
        assertThat(shortResponse.path("storageBytes").asLong()).isPositive();
        post("archive",a,command(2,"saveDoc",fields),409);
        var id=doc.get("id");
        post("archive",a,command(3,"removeDoc",id),200);
        request(api,"original/d2","GET",a,null,404);
        post("archive",a,command(4,"restoreDoc",id),200);
        post("archive",a,command(5,"removeDoc",id),200);
        post("archive",a,command(6,"purgeDoc",id),200);
        files.collect();
        assertThat(accounts.usage(sessions.authorize("Bearer "+a).owner())).isZero();
        request(api,"original/d2","GET",b,null,200);
    }

    @Test void uploadSizeLimitCountsTheFileOnly() throws Exception {
        String a=token("max-size");
        String owner=sessions.authorize("Bearer "+a).owner();
        String prefix="--xxx\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.pdf\"\r\n"
                +"Content-Type: application/pdf\r\n\r\n";
        String suffix="\r\n--xxx--\r\n";
        String pdf="%PDF-"+"0".repeat(Originals.MAX-5);
        request(28788,"upload","POST",a,prefix+pdf+"1"+suffix,413);
        assertThat(accounts.usage(owner)).isZero();
        request(28788,"upload","POST",a,prefix+pdf+suffix,201);
        assertThat(accounts.usage(owner)).isEqualTo(Originals.MAX);
    }

    @Test void queueProtectsEditsAndIgnoresUnrelatedUsers() throws Exception {
        String a=token("alice"),b=token("bob");
        var result=attach(a,true);
        String task=result.at("/result/ocrTask").asText();
        assertThat(task).hasSize(64);
        String path="ocr/d2?task="+task;
        request(api,path,"GET",b,null,404);
        queue.dispatch();
        String owner=sessions.authorize("Bearer "+a).owner();
        for(int i=0;i<100 && !str(queue.status(owner,"d2",task),"phase").equals("done");i++) Thread.sleep(50);
        assertThat(archives.snapshot(owner).at("/docs/0/title").asText()).isEqualTo("建议标题");
        post("archive",a,command(2,"saveDoc",object().put("id","d2").put("title","手填")),200);
        assertThat(archives.snapshot(owner).at("/docs/0/title").asText()).isEqualTo("手填");
        var bytes=db.queryForObject("SELECT suggestions FROM ocr_tasks",byte[].class);
        assertThat(new String(bytes,UTF_8)).doesNotContain("测试全文","建议标题");
    }

    @Test void referralAndPaymentAreIdempotent() throws Exception {
        String inviter=sessions.authorize("Bearer "+token("first")).owner();
        var code=accounts.info(inviter).path("inviteCode").asText();
        var user=post("login",null,object().put("code","friend").put("invite",code),200);
        String token=str(user,"token");
        var identity=sessions.authorize("Bearer "+token);
        attach(token,false);
        assertThat(accounts.info(inviter).path("quota").asLong()).isEqualTo(700*Accounts.MB);
        var order=post("membership/order",token,object(),200);
        var message=object().put("OpenId","friend").put("Env",0).put("OutTradeNo",str(order,"order"));
        message.putObject("GoodsInfo").put("ProductId","anwen_vip_year_first").put("OrigPrice",3000);
        payments.fulfill(message);
        long until=accounts.info(identity.owner()).path("memberUntil").asLong();
        payments.fulfill(message);
        assertThat(accounts.info(identity.owner()).path("memberUntil").asLong()).isEqualTo(until);
        assertThat(until).isGreaterThan(System.currentTimeMillis());
        assertThat(accounts.info(identity.owner()).at("/offer/price").asInt()).isEqualTo(4800);
    }

    @Test void onlyOneWriterCanCommitTheSameRevision() throws Exception {
        String a=token("concurrent");
        String owner=sessions.authorize("Bearer "+a).owner();
        var input=object().put("kind","体检").put("start","2026-01-01").put("org","示例中心");
        try (var pool=Executors.newVirtualThreadPerTaskExecutor()) {
            var attempts=new ArrayList<Future<Integer>>();
            for (int i=0;i<8;i++) attempts.add(pool.submit(()-> {
                try { archives.change(owner,command(1,"saveVisit",input)); return 200; }
                catch (Failure failure) { return failure.status; }
            }));
            List<Integer> codes=new ArrayList<>();
            for (var result:attempts) codes.add(result.get(10,TimeUnit.SECONDS));
            assertThat(codes).containsExactlyInAnyOrder(200,409,409,409,409,409,409,409);
        }
        assertThat(archives.snapshot(owner).path("visits").size()).isEqualTo(1);
    }

    @Test void hundredAccountsCanReadAndWriteInIsolation() throws Exception {
        try (var pool=Executors.newFixedThreadPool(5)) {
            var requests=new ArrayList<Future<String>>();
            for (int i=0;i<100;i++) {
                String id="user-"+i;
                requests.add(pool.submit(()-> {
                    String auth=token(id);
                    var visit=object().put("kind","体检").put("org",id).put("start","2026-01-01");
                    post("archive",auth,command(1,"saveVisit",visit),200);
                    var state=json.readTree(request(api,"archive","GET",auth,null,200).body());
                    assertThat(state.at("/visits/0/org").asText()).isEqualTo(id);
                    return sessions.authorize("Bearer "+auth).owner();
                }));
            }
            Set<String> owners=new HashSet<>();
            for (var result:requests) owners.add(result.get(30,TimeUnit.SECONDS));
            assertThat(owners).hasSize(100);
        }
    }

    @Test void shortBurstOfLoginsWaitsForWechatSlots() throws Exception {
        when(wechat.exchange(anyString())).thenAnswer(call -> {
            Thread.sleep(400);
            return object().put("openid",(String)call.getArgument(0)).put("session_key","sk");
        });
        var start=new CountDownLatch(1);
        try (var pool=Executors.newVirtualThreadPerTaskExecutor()) {
            List<Future<String>> pending=new ArrayList<>();
            for (int i=0;i<100;i++) {
                String code="burst-"+i;
                pending.add(pool.submit(()-> { start.await(); return token(code); }));
            }
            start.countDown();
            Set<String> tokens=new HashSet<>();
            for (var result:pending) tokens.add(result.get(20,TimeUnit.SECONDS));
            assertThat(tokens).hasSize(100);
        }
    }

    @Test void leaseRecoveryAndCancellation() throws Exception {
        String a=token("recover");
        String owner=sessions.authorize("Bearer "+a).owner();
        attach(a,false);
        db.update("INSERT INTO ocr_tasks(id,owner,doc,phase,attempts,created,due,auto_fill,doc_version) " +
                "VALUES(?,?,'d2','running',1,1,1,0,0)","a".repeat(64),owner);
        queue.dispatch();
        for (int i=0;i<100 && !str(queue.status(owner,"d2","a".repeat(64)),"phase").equals("done");i++)
            Thread.sleep(50);
        assertThat(queue.status(owner,"d2","a".repeat(64)).path("phase").asText()).isEqualTo("done");
        assertThat(db.queryForObject("SELECT attempts FROM ocr_tasks",Integer.class)).isEqualTo(2);
        db.update("UPDATE ocr_tasks SET phase='queued', due=?",System.currentTimeMillis()+60000);
        assertThat(queue.enqueue(owner,"d2",false)).isEqualTo("a".repeat(64));
        request(api,"ocr/d2?task="+"a".repeat(64),"DELETE",a,null,200);
        request(api,"ocr/d2?task="+"a".repeat(64),"GET",a,null,404);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM ocr_tasks",Integer.class)).isZero();
    }

    @Test void failedMigrationRollsBackAllRows(@TempDir Path dir) throws Exception {
        Path snapshot=dir.resolve("inconsistent.sqlite");
        var proc = new ProcessBuilder("node","src/test/legacy.cjs",snapshot.toString(),"target/objects").inheritIO().start();
        assertThat(proc.waitFor()).isZero();
        try(var conn=java.sql.DriverManager.getConnection("jdbc:sqlite:"+snapshot);var stmt=conn.createStatement()) {
            stmt.execute("UPDATE originals SET size=999");
        }
        assertThatThrownBy(()->importer.copy(snapshot)).hasMessageContaining("元数据");
        assertThat(db.queryForObject("SELECT COUNT(*) FROM accounts",Integer.class)).isZero();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM originals",Integer.class)).isZero();
        assertThat(db.queryForObject("SELECT imported FROM archive_config",Long.class)).isNull();
    }

    @Test void legacyUploadMigrationAndDuplicateFiles() throws Exception {
        String a=token("migrate");
        String owner=sessions.authorize("Bearer "+a).owner();
        var data="%PDF-migration".getBytes(UTF_8);
        var file=files.stage(owner,data);
        var migration=object();
        migration.putArray("visits").addObject().put("id","v999").put("kind","住院")
                .put("org","医院").put("dept","内科").put("start","2026-01-01");
        migration.putArray("docs").addObject().put("visitId","v999").put("ticket",file.ticket())
                .put("source","微信聊天").put("size",data.length).put("ext","pdf").put("type","其他")
                .put("status","trash").put("previousStatus","todo");
        var result=post("archive",a,command(1,"migrate",migration),200);
        assertThat(result.at("/state/docs/0/visitId").asText()).isEqualTo("v2");
        assertThat(result.at("/state/docs/0/status").asText()).isEqualTo("trash");
        var upload=files.stage(owner,data);
        var dup=post("archive",a,command(result.at("/state/revision").asLong(),"importFile",
                object().put("source","微信聊天").put("ticket",upload.ticket()).put("autoOcr","qwen")),200);
        assertThat(dup.at("/result/duplicate").asBoolean()).isTrue();
        assertThat(dup.at("/result/ocrTask").isMissingNode()).isTrue();
        files.collect();
        assertThat(accounts.usage(owner)).isEqualTo(data.length);
    }
}

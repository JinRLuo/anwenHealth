package cn.anwen.health;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.net.*;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;
import static java.nio.charset.StandardCharsets.UTF_8;
import static cn.anwen.health.Fields.*;
import static cn.anwen.health.Failure.*;

@Service
class Sessions {
    static final String PREFIX = "anwen:health:v1:";
    private final Accounts accounts;
    private final Vault vault;
    private final StringRedisTemplate redis;
    private final WeChat wechat;
    private final OcrQueue queue;

    Sessions(Accounts accounts, Vault vault, StringRedisTemplate redis, WeChat wechat, OcrQueue queue) {
        this.accounts=accounts;
        this.vault=vault;
        this.redis=redis;
        this.wechat=wechat;
        this.queue=queue;
    }
    record Identity(String owner, String sessionKey) {
        public String toString() { return "Identity[redacted]"; }
    }

    ObjectNode login(ObjectNode body) {
        String code = str(body,"code"), invite = str(body,"invite");
        require(!code.isBlank() && code.length() <= 256 && invite.length() <= 16);
        var response = wechat.exchange(code);
        String owner = vault.fingerprint("owner:" + str(response,"openid"));
        accounts.enroll(owner,invite.strip().toUpperCase(Locale.ROOT));
        return issue(owner,str(response,"session_key"));
    }

    ObjectNode issue(String owner, String key) {
        String token = Vault.token();
        String name = PREFIX + "session:" + vault.fingerprint("session:" + token);
        byte[] bytes = vault.pack(name, object().put("owner",owner).put("key",key));
        redis.opsForValue().set(name, Base64.getEncoder().encodeToString(bytes), Duration.ofHours(2));
        return object().put("token",token).put("account",owner).put("asyncOcr",queue.enabled())
                .put("conditionalArchive",true);
    }

    Identity authorize(String header) {
        check(header != null && header.matches("Bearer [0-9a-f]{64}"),401,"请重新登录。");
        String name = PREFIX + "session:" + vault.fingerprint("session:" + header.substring(7));
        String value = redis.opsForValue().get(name);
        check(value != null,401,"请重新登录。");
        var session = vault.unpack(name,Base64.getDecoder().decode(value));
        return new Identity(str(session,"owner"),str(session,"key"));
    }
}

@Service
class WeChat {
    private final HttpClient http;
    private final ObjectMapper json;
    private final Settings config;

    WeChat(HttpClient http, ObjectMapper json, Settings config) {
        this.http=http;
        this.json=json;
        this.config=config;
    }

    ObjectNode exchange(String code) {
        String url = "https://api.weixin.qq.com/sns/jscode2session?appid=" + URLEncoder.encode(config.appId(),UTF_8)
                + "&secret=" + URLEncoder.encode(config.secret(),UTF_8) + "&js_code=" + URLEncoder.encode(code,UTF_8)
                + "&grant_type=authorization_code";
        try {
            var request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(8)).GET().build();
            var res = http.send(request,HttpResponse.BodyHandlers.ofByteArray());
            var value = json.readTree(res.body());
            check(res.statusCode()==200 && value.path("errcode").asInt()==0 && !str(value,"openid").isBlank(),
                    401,"微信登录未成功，请重试。");
            return (ObjectNode)value;
        } catch (java.io.IOException | InterruptedException e) {
            if (e instanceof InterruptedException) Thread.currentThread().interrupt();
            throw new Failure(503,"微信登录暂不可用。");
        }
    }
}

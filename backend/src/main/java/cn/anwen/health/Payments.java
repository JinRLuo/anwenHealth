package cn.anwen.health;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.ByteBuffer;
import java.security.*;
import java.util.*;
import javax.crypto.*;
import javax.crypto.spec.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import static java.nio.charset.StandardCharsets.UTF_8;
import static cn.anwen.health.Fields.*;
import static cn.anwen.health.Failure.*;

@Service
class Payments {
    private final Settings config;
    private final Accounts accounts;
    private final Vault vault;
    private final JdbcTemplate db;
    private final ObjectMapper json;

    Payments(Settings config, Accounts accounts, Vault vault, JdbcTemplate db, ObjectMapper json) {
        this.config=config;
        this.accounts=accounts;
        this.vault=vault;
        this.db=db;
        this.json=json;
    }

    @Transactional
    public ObjectNode create(Sessions.Identity session) {
        check(config.paymentEnabled(),503,"会员购买暂未开放。");
        check(!session.sessionKey().isEmpty(),401,"请重新登录后再购买。");
        String owner = session.owner();
        accounts.lock(owner);
        var offer = accounts.info(owner).path("offer");
        String id = "AW" + Vault.token().substring(0,28), product = str(offer,"id");
        int price = offer.path("price").asInt();
        db.update("INSERT INTO orders(id,owner,product,price,env,created) VALUES(?,?,?,?,?,?)",
                id,owner,product,price,config.payEnv(),System.currentTimeMillis());
        String data = object().put("offerId",config.offerId()).put("buyQuantity",1).put("env",config.payEnv())
                .put("currencyType","CNY").put("productId",product).put("goodsPrice",price)
                .put("outTradeNo",id).put("attach","").toString();
        return object().put("order",id).put("mode","short_series_goods").put("signData",data)
                .put("paySig",Vault.hmac(config.payKey().getBytes(UTF_8),"requestVirtualPayment&",data.getBytes(UTF_8)))
                .put("signature",Vault.hmac(session.sessionKey().getBytes(UTF_8),"",data.getBytes(UTF_8)));
    }

    private void verify(Map<String,String> query, String encrypted) throws GeneralSecurityException {
        String time = query.getOrDefault("timestamp",""), nonce = query.getOrDefault("nonce","");
        check(!time.isEmpty() && !nonce.isEmpty(),403,"签名无效。");
        var parts = new ArrayList<>(List.of(config.pushToken(),time,nonce));
        if (encrypted != null) parts.add(encrypted);
        parts.sort(String::compareTo);
        String expected = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-1")
                .digest(String.join("",parts).getBytes(UTF_8)));
        String actual = query.getOrDefault(encrypted==null ? "signature" : "msg_signature","");
        check(MessageDigest.isEqual(expected.getBytes(UTF_8),actual.getBytes(UTF_8)),403,"签名无效。");
    }

    JsonNode read(Map<String,String> query, byte[] raw) {
        check(!config.pushToken().isBlank(),404,"接口不存在。");
        try {
            verify(query,null);
            if (raw == null) return object().put("echostr",query.getOrDefault("echostr",""));
            JsonNode value = json.readTree(raw);
            require(value.isObject());
            if (config.pushKey().isBlank() && !value.has("Encrypt")) return value;
            String encrypted = str(value,"Encrypt");
            check(!encrypted.isEmpty() && !config.pushKey().isBlank(),403,"缺少加密消息。");
            verify(query,encrypted);
            byte[] key = Base64.getDecoder().decode(config.pushKey());
            Cipher cipher = Cipher.getInstance("AES/CBC/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE,new SecretKeySpec(key,"AES"),new IvParameterSpec(key,0,16));
            byte[] plain = cipher.doFinal(Base64.getDecoder().decode(encrypted));
            require(plain.length >= 32);
            int pad = Byte.toUnsignedInt(plain[plain.length-1]);
            require(pad >= 1 && pad <= 32);
            for (int i=1; i<=pad; i++) require(plain[plain.length-i] == pad);
            int len = ByteBuffer.wrap(plain).getInt(16);
            require(len > 0 && len <= plain.length - pad - 20);
            check(config.appId().equals(new String(plain,20+len,plain.length-pad-20-len,UTF_8)),403,"消息来源不符。");
            return json.readTree(plain,20,len);
        } catch (GeneralSecurityException | java.io.IOException | IllegalArgumentException e) {
            throw new Failure(400,"消息格式错误。");
        }
    }

    @Transactional
    public void fulfill(JsonNode msg) {
        String id = str(msg,"OutTradeNo");
        String owner = vault.fingerprint("owner:" + str(msg,"OpenId"));
        var user = accounts.lock(owner);
        var orders = db.queryForList("SELECT * FROM orders WHERE id=? AND owner=? FOR UPDATE",id,owner);
        check(!orders.isEmpty(),409,"订单用户不符。");
        var order = orders.getFirst();
        var goods = msg.path("GoodsInfo");
        check(order.get("product").equals(str(goods,"ProductId")) &&
                Integer.toString(((Number)order.get("env")).intValue()).equals(msg.path("Env").asText()) &&
                (!goods.has("Quantity") || "1".equals(goods.path("Quantity").asText())) &&
                (!goods.has("OrigPrice") || order.get("price").toString().equals(goods.path("OrigPrice").asText())),
                409,"订单内容不符。");
        if (order.get("paid") != null) return;
        var info = msg.path("WeChatPayInfo");
        String trade = str(info,"TransactionId");
        if (trade.isEmpty()) trade = str(info,"MchOrderNo");
        long now = System.currentTimeMillis();
        Integer actual = goods.path("ActualPrice").isInt() ? goods.get("ActualPrice").intValue() : null;
        db.update("UPDATE orders SET paid=?,paid_price=?,trade=? WHERE id=?",now,actual,trade,id);
        db.update("UPDATE accounts SET member_until=? WHERE owner=?",Math.max(user.memberUntil,now) + 365L*86400000,owner);
    }
}

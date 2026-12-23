package cn.anwen.health;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.security.*;
import java.util.*;
import javax.crypto.*;
import javax.crypto.spec.*;
import org.springframework.stereotype.Component;
import static java.nio.charset.StandardCharsets.UTF_8;

@Component
final class Vault {
    private final byte[] key;
    private final ObjectMapper json;
    private static final SecureRandom RANDOM = new SecureRandom();

    Vault(Settings settings, ObjectMapper json) {
        this.key = HexFormat.of().parseHex(settings.archiveKey());
        this.json = json;
    }

    static String token() { return HexFormat.of().formatHex(RANDOM.generateSeed(32)); }

    static String hmac(byte[] key, String prefix, byte[] data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            mac.update(prefix.getBytes(UTF_8));
            return HexFormat.of().formatHex(mac.doFinal(data));
        } catch (GeneralSecurityException e) { throw new IllegalStateException(e); }
    }

    String fingerprint(String value) { return hmac(key, "", value.getBytes(UTF_8)); }
    String digest(String owner, byte[] original) { return hmac(key, owner + ":", original); }

    // Node vault wire format: nonce[12] || ciphertext || tag[16], UTF-8 AAD.
    byte[] seal(String context, byte[] bytes) {
        try {
            byte[] result = new byte[12 + bytes.length + 16];
            byte[] nonce = new byte[12];
            RANDOM.nextBytes(nonce);
            System.arraycopy(nonce, 0, result, 0, 12);
            cipher(Cipher.ENCRYPT_MODE, context, nonce).doFinal(bytes, 0, bytes.length, result, 12);
            return result;
        } catch (GeneralSecurityException e) { throw new IllegalStateException(e); }
    }

    byte[] open(String context, byte[] bytes) {
        try {
            return cipher(Cipher.DECRYPT_MODE, context, bytes).doFinal(bytes, 12, bytes.length - 12);
        } catch (GeneralSecurityException e) { throw new IllegalStateException("档案校验失败"); }
    }

    private Cipher cipher(int mode, String context, byte[] nonce) throws GeneralSecurityException {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce, 0, 12));
        c.updateAAD(context.getBytes(UTF_8));
        return c;
    }

    byte[] pack(String context, ObjectNode node) { return seal(context, node.toString().getBytes(UTF_8)); }
    ObjectNode unpack(String context, byte[] bytes) {
        try { return (ObjectNode) json.readTree(open(context, bytes)); }
        catch (java.io.IOException e) { throw new IllegalStateException("档案格式错误"); }
    }
}

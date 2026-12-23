package cn.anwen.health;

import com.fasterxml.jackson.databind.node.*;
import java.security.SecureRandom;
import java.util.*;
import org.springframework.boot.sql.init.dependency.DependsOnDatabaseInitialization;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import static cn.anwen.health.Failure.*;

@Service
@DependsOnDatabaseInitialization
class Accounts {
    static final long MB = 1024L * 1024;
    private final AccountMapper mapper;
    private final JdbcTemplate db;
    private final Settings settings;
    private final SecureRandom random = new SecureRandom();

    Accounts(AccountMapper mapper, JdbcTemplate db, Settings settings, Vault vault) {
        this.mapper = mapper;
        this.db = db;
        this.settings = settings;
        String identity = vault.fingerprint("config:" + settings.appId() + ":" + settings.storage());
        db.update("INSERT IGNORE INTO archive_config(id,identity_hash) VALUES(1,?)", identity);
        if (!identity.equals(db.queryForObject("SELECT identity_hash FROM archive_config WHERE id=1", String.class)))
            throw new IllegalStateException("档案密钥、存储或小程序配置不匹配");
    }

    private String code() {
        String alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        var code = new StringBuilder();
        for (int i = 0; i < 8; i++) code.append(alphabet.charAt(random.nextInt(32)));
        return code.toString();
    }

    @Transactional
    public void enroll(String owner, String invite) {
        int inserted = db.update("INSERT IGNORE INTO accounts(owner,code,created) VALUES(?,?,?)",
                owner, code(), System.currentTimeMillis());
        if (inserted == 0) {
            check(mapper.selectById(owner) != null, 503, "请重新登录。");
            return;
        }
        if (invite.matches("[A-HJ-NP-Z2-9]{8}"))
            db.update("INSERT INTO referrals(invitee,inviter,created) SELECT ?,owner,? FROM accounts WHERE code=? AND owner<>?",
                    owner, System.currentTimeMillis(), invite, owner);
    }

    Account lock(String owner) {
        var account = mapper.lock(owner);
        check(account != null, 401, "请重新登录。");
        return account;
    }

    void reward(String owner) {
        var list = db.queryForList("SELECT inviter FROM referrals WHERE invitee=? AND rewarded IS NULL", String.class, owner);
        if (list.isEmpty()) return;
        String inviter = list.getFirst();
        lock(inviter);
        int count = db.queryForObject("SELECT COUNT(*) FROM referrals WHERE inviter=? AND reward='space'", Integer.class, inviter);
        db.update("UPDATE referrals SET reward=?,rewarded=? WHERE invitee=? AND rewarded IS NULL",
                count < 10 ? "space" : "none", System.currentTimeMillis(), owner);
    }

    ObjectNode info(String owner) {
        var account = mapper.selectById(owner);
        check(account != null, 401, "请重新登录。");
        var invites = db.queryForObject("""
            SELECT COUNT(CASE WHEN reward='space' THEN 1 END) AS space, COUNT(rewarded) AS done,
            COUNT(*)-COUNT(rewarded) AS pending FROM referrals WHERE inviter=?
            """, (r, n) -> JsonNodeFactory.instance.objectNode().put("space", r.getInt(1))
                    .put("done", r.getInt(2)).put("pending", r.getInt(3)), owner);
        var referral = db.queryForList("SELECT rewarded IS NOT NULL FROM referrals WHERE invitee=?", Integer.class, owner);
        boolean invited = referral.contains(1);
        boolean member = account.memberUntil > System.currentTimeMillis();
        long quota = member ? 20480 : 500 + 200 * (Math.min(10, invites.path("space").asInt()) + (invited ? 1 : 0));
        boolean paid = db.queryForObject("SELECT EXISTS(SELECT 1 FROM orders WHERE owner=? AND paid IS NOT NULL)",
                Boolean.class, owner);
        var result = JsonNodeFactory.instance.objectNode().put("member", member).put("quota", quota * MB)
                .put("memberUntil", account.memberUntil).put("inviteCode", account.code)
                .put("invited", invited).put("invitePending", referral.contains(0)).put("purchasable", settings.paymentEnabled());
        result.set("invites", invites);
        result.putObject("offer").put("id", paid ? "anwen_vip_year" : "anwen_vip_year_first")
                .put("price", paid ? 4800 : 3000).put("label", paid ? "续费" : "首年");
        return result;
    }

    long usage(String owner) {
        return db.queryForObject("SELECT IFNULL(SUM(size),0) FROM originals WHERE owner=?", Long.class, owner);
    }
}

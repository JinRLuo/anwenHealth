package cn.anwen.health;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.file.*;
import java.sql.*;
import java.util.*;
import org.slf4j.*;
import org.springframework.boot.*;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;
import static cn.anwen.health.Fields.*;

@Component
class SqliteImport implements ApplicationRunner {
    private static final Logger log = LoggerFactory.getLogger(SqliteImport.class);
    private final Settings config;
    private final Vault vault;
    private final Accounts accounts;
    private final ArchiveRows rows;

    SqliteImport(Settings config, Vault vault, Accounts accounts, ArchiveRows rows) {
        this.config=config;
        this.vault=vault;
        this.accounts=accounts;
        this.rows=rows;
    }

    @Override
    @Transactional(rollbackFor=Exception.class)
    public void run(ApplicationArguments args) throws Exception {
        if (config.migrate().isBlank()) return;
        if (System.getenv("SQLITE_IMPORT")==null || config.jobs())
            throw new IllegalStateException("请使用独立的离线导入进程");
        copy(Path.of(config.migrate()));
    }

    // Invoke on a consistent offline snapshot. No OSS, Redis or WeChat calls.
    @Transactional(rollbackFor=Exception.class)
    public void copy(Path file) throws Exception {
        if (!Files.isRegularFile(file)) throw new IllegalArgumentException("缺少 SQLite 快照");
        var db = rows.db;
        if (db.queryForObject("SELECT imported FROM archive_config WHERE id=1 FOR UPDATE",Long.class)!=null ||
                db.queryForObject("SELECT COUNT(*) FROM accounts",Long.class)!=0)
            throw new IllegalStateException("目标库必须为空，禁止覆盖或重复导入");
        int documents = 0;
        int archives = 0;
        try (var source=DriverManager.getConnection("jdbc:sqlite:"+file.toUri()+"?mode=ro")) {
            source.setAutoCommit(false);
            try (var statement = source.createStatement(); var rs = statement.executeQuery("SELECT identity FROM config WHERE id=1")) {
                String expected = vault.fingerprint("config:"+config.appId()+":"+config.storage());
                if (!rs.next() || !expected.equals(rs.getString(1))) throw new IllegalStateException("源库密钥、AppID 或存储类型不匹配");
            }
            copyRows(source,"accounts","owner,code,created,member_until");
            copyRows(source,"referrals","invitee,inviter,created,rewarded,reward");
            copyRows(source,"orders","id,owner,product,price,env,created,paid,paid_price,trade");
            try (var statement = source.createStatement(); var rs = statement.executeQuery("SELECT owner,payload FROM archives")) {
                while (rs.next()) {
                    String owner=rs.getString(1);
                    var snapshot=vault.unpack("archive:"+owner,rs.getBytes(2));
                    if (db.queryForObject("SELECT COUNT(*) FROM accounts WHERE owner=?",Integer.class,owner)==0)
                        accounts.enroll(owner,"");
                    var state = new ArchiveRows.State(owner,0);
                    importList(snapshot.path("visits"),state,true);
                    state.revision=0;
                    importList(snapshot.path("docs"),state,false);
                    state.revision=snapshot.path("revision").asLong();
                    if (state.revision < 1 || !snapshot.path("visits").equals(state.json().path("visits"))
                            || !snapshot.path("docs").equals(state.json().path("docs")))
                        throw new IllegalStateException("源库档案格式错误");
                    db.update("UPDATE accounts SET revision=? WHERE owner=?",state.revision,owner);
                    if (!state.json().equals(rows.read(owner,state.revision).json()))
                        throw new IllegalStateException("档案回读校验失败");
                    archives++;
                    documents+=state.docs.size();
                }
            }
            copyRows(source,"originals","id,owner,doc,digest,ext,size,expires,ready");
            try (var stmt = source.createStatement(); var rs = stmt.executeQuery(
                    "SELECT owner,doc,ext,size FROM originals WHERE doc IS NOT NULL")) {
                while (rs.next()) {
                    String owner = rs.getString(1), id = rs.getString(2);
                    byte[] payload = db.queryForObject("SELECT payload FROM documents WHERE owner=? AND id=?",
                            byte[].class, owner, id);
                    var item = vault.unpack(owner + ":" + id, payload);
                    if (!str(item,"ext").equals(rs.getString(3)) || item.path("size").asLong() != rs.getLong(4))
                        throw new IllegalStateException("原件元数据不匹配");
                }
            }
            source.rollback();
        }
        if (db.queryForObject("SELECT COUNT(*) FROM originals WHERE doc IS NOT NULL AND ready=1 AND expires IS NULL",Long.class)
                !=documents) throw new IllegalStateException("原件映射缺失");
        db.update("UPDATE archive_config SET imported=? WHERE id=1",System.currentTimeMillis());
        log.info("已校验 {} 份账号档案、{} 条资料映射。原件内容需另行抽验。",archives,documents);
    }

    private void importList(JsonNode list, ArchiveRows.State state, boolean visits) {
        if (!list.isArray()) throw new IllegalStateException("无效的档案列表");
        for (int i=list.size()-1; i>=0; i--) {
            var item=(ObjectNode)list.get(i);
            String id=str(item,"id");
            if (!id.matches((visits?"v":"d")+"[1-9][0-9]*")) throw new IllegalStateException("无效的记录编号");
            state.revision++;
            if (visits) rows.saveVisit(state,item);
            else rows.saveDoc(state,item);
        }
    }

    private void copyRows(Connection source,String table,String columns) throws SQLException {
        int count=columns.split(",").length;
        String insert="INSERT INTO "+table+"("+columns+") VALUES("+String.join(",",Collections.nCopies(count,"?"))+")";
        try (var statement=source.createStatement(); var rs=statement.executeQuery("SELECT "+columns+" FROM "+table)) {
            while (rs.next()) {
                Object[] values=new Object[count];
                for (int i=0; i<count; i++) values[i]=rs.getObject(i+1);
                rows.db.update(insert,values);
            }
        }
    }
}

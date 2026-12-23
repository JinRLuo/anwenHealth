package cn.anwen.health;

import com.aliyun.credentials.Client;
import com.aliyun.credentials.models.Config;
import com.aliyun.oss.*;
import com.aliyun.oss.common.auth.*;
import com.aliyun.oss.common.comm.SignVersion;
import com.aliyun.oss.model.ObjectMetadata;
import jakarta.annotation.PreDestroy;
import java.io.*;
import java.nio.file.*;
import org.springframework.stereotype.Component;

@Component
class ObjectsStore {
    private static final String BUCKET = "anwen-health";
    private static final String PREFIX = "originals/v1/";
    private final Settings config;
    private final Path directory;
    private OSS instance;

    ObjectsStore(Settings config) {
        this.config = config;
        directory = config.storage().equals("disk") ? Path.of(config.directory()) : null;
    }

    private synchronized OSS oss() {
        if (instance != null) return instance;
        Config role = new Config().setType("ecs_ram_role").setDisableIMDSv1(true).setEnableIMDSv2(true);
        if (!config.ossRole().isBlank()) role.setRoleName(config.ossRole());
        var client = new Client(role);
        CredentialsProvider provider = new CredentialsProvider() {
            public void setCredentials(Credentials credentials) { throw new UnsupportedOperationException(); }
            public Credentials getCredentials() {
                var c = client.getCredential();
                if (c.getSecurityToken() == null || c.getSecurityToken().isBlank())
                    throw new IllegalStateException("缺少实例角色临时凭证");
                return new DefaultCredentials(c.getAccessKeyId(), c.getAccessKeySecret(), c.getSecurityToken());
            }
        };
        var options = new ClientBuilderConfiguration();
        options.setSignatureVersion(SignVersion.V4);
        options.setMaxConnections(8);
        options.setConnectionTimeout(5000);
        options.setSocketTimeout(30000);
        options.setMaxErrorRetry(1);
        instance = OSSClientBuilder.create().clientConfiguration(options).credentialsProvider(provider)
                .region("cn-guangzhou").endpoint("https://oss-cn-guangzhou-internal.aliyuncs.com").build();
        return instance;
    }

    void put(String id, byte[] bytes) throws IOException {
        if (directory != null) {
            Files.createDirectories(directory);
            Files.write(directory.resolve(id), bytes, StandardOpenOption.CREATE_NEW, StandardOpenOption.SYNC);
            return;
        }
        var metadata = new ObjectMetadata();
        metadata.setContentLength(bytes.length);
        metadata.setContentType("application/octet-stream");
        metadata.setHeader("x-oss-forbid-overwrite","true");
        oss().putObject(BUCKET, PREFIX + id, new ByteArrayInputStream(bytes), metadata);
    }

    byte[] get(String id, int expected) throws IOException {
        if (!id.matches("[a-f0-9]{64}")) throw new IOException("无效原件标识");
        try (InputStream stream = directory != null ? Files.newInputStream(directory.resolve(id))
                : oss().getObject(BUCKET,PREFIX + id).getObjectContent()) {
            byte[] data = stream.readNBytes(expected + 1);
            if (data.length != expected) throw new IOException("原件大小不符");
            return data;
        }
    }

    void delete(String id) throws IOException {
        if (!id.matches("[a-f0-9]{64}")) throw new IOException("无效原件标识");
        if (directory != null) Files.deleteIfExists(directory.resolve(id));
        else oss().deleteObject(BUCKET, PREFIX + id);
    }

    @PreDestroy
    void close() { if (instance != null) instance.shutdown(); }
}

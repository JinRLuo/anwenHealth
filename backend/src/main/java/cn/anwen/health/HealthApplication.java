package cn.anwen.health;

import java.net.http.HttpClient;
import java.time.Duration;
import org.apache.catalina.connector.Connector;
import org.springframework.boot.*;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.*;
import org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@EnableScheduling
@EnableConfigurationProperties(Settings.class)
public class HealthApplication {
    public static void main(String[] args) {
        var app = new SpringApplication(HealthApplication.class);
        boolean offline = !System.getenv().getOrDefault("SQLITE_IMPORT", "").isBlank()
                || !System.getenv().getOrDefault("ANWEN_CHECK","").isBlank();
        if (offline) app.setWebApplicationType(WebApplicationType.NONE);
        var context = app.run(args);
        if (offline) context.close();
    }

    @Bean
    WebServerFactoryCustomizer<TomcatServletWebServerFactory> uploads(Settings config) {
        return factory -> {
            var upload = new Connector("org.apache.coyote.http11.Http11NioProtocol");
            upload.setPort(config.uploadPort());
            upload.setProperty("address", "127.0.0.1");
            upload.setProperty("maxThreads", "8");
            upload.setProperty("minSpareThreads", "1");
            upload.setProperty("connectionTimeout", "120000");
            upload.setProperty("maxPartCount", "1");
            upload.setMaxPostSize(10304 * 1024);
            factory.addAdditionalTomcatConnectors(upload);
        };
    }

    @Bean
    HttpClient client() {
        return HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    }
}

@ConfigurationProperties("anwen")
record Settings(int uploadPort, String appId, String secret, String archiveKey, String storage,
        String directory, String ossRole, String ocrKey, String offerId, String payKey,
        int payEnv, String pushToken, String pushKey, int workers, boolean jobs, String migrate) {
    Settings {
        if (appId.isBlank() || secret.isBlank() || !archiveKey.matches("[0-9a-fA-F]{64}") ||
            !storage.matches("oss|disk") || workers < 1 || workers > 4 || uploadPort < 1 ||
            payEnv < 0 || payEnv > 1 || (!pushKey.isEmpty() && !pushKey.matches("[a-zA-Z0-9+/]{43}")) ||
            (jobs && !migrate.isBlank())) throw new IllegalArgumentException("请检查服务配置");
    }
    boolean paymentEnabled() {
        return !offerId.isBlank() && !payKey.isBlank() && !pushToken.isBlank();
    }
    public String toString() { return "Settings[redacted]"; }
}

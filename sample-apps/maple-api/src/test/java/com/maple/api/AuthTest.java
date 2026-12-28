package com.maple.api;

import static org.assertj.core.api.Assertions.assertThat;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Map;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;

@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {"maple.role=auth", "spring.application.name=auth-api", "maple.jwt-secret=test-secret", "management.tracing.sampling.probability=0"})
class AuthTest {
    @Autowired TestRestTemplate http;

    @SuppressWarnings("unchecked")
    @Test
    void anyValidUsernameGetsATokenSignedWithTheSharedSecret() throws Exception {
        Map<String, String> body = http.postForObject("/api/login", Map.of("username", "Jane.Doe"), Map.class);
        assertThat(body).containsEntry("username", "Jane.Doe");
        String[] parts = body.get("token").split("\\.");
        assertThat(parts).hasSize(3);

        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec("test-secret".getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        String expected = Base64.getUrlEncoder().withoutPadding().encodeToString(mac.doFinal((parts[0] + "." + parts[1]).getBytes(StandardCharsets.UTF_8)));
        assertThat(parts[2]).isEqualTo(expected);

        String claims = new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8);
        assertThat(claims).contains("\"sub\":\"Jane.Doe\"").contains("\"preferred_username\":\"Jane.Doe\"").contains("\"exp\":");
    }

    @Test
    void invalidUsernamesAreRejected() {
        for (String name : new String[] {"", "   ", "bad name!", "a\"b", "x".repeat(65)}) {
            assertThat(http.postForEntity("/api/login", Map.of("username", name), String.class).getStatusCode().value()).as(name).isEqualTo(400);
        }
        assertThat(http.postForEntity("/api/login", null, String.class).getStatusCode().value()).isEqualTo(400);
    }

    @SuppressWarnings("unchecked")
    @Test
    void journeyLoginMakesOnlyAdminAnAdmin() {
        for (String name : new String[] {"admin", "jane"}) {
            Map<String, String> body = http.postForObject("/api/journey/login", Map.of("username", name), Map.class);
            String claims = new String(Base64.getUrlDecoder().decode(body.get("token").split("\\.")[1]), StandardCharsets.UTF_8);
            assertThat(claims.contains("\"journey_admin\":true")).as(name).isEqualTo(name.equals("admin"));
        }
        assertThat(http.postForEntity("/api/journey/login", Map.of("username", "bad name!"), String.class).getStatusCode().value()).isEqualTo(400);
    }
}

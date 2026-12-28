package com.maple.api;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import java.util.Map;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/**
 * Demo sign-in (role {@code auth}): any username, no password. It issues a one-hour HS256 token that the local Journey
 * ingest accepts. DEMO ONLY. A real app signs in through the organisation's SSO and hands the browser that provider's
 * OAuth token.
 */
@RestController
@ConditionalOnProperty(name = "maple.role", havingValue = "auth")
class AuthController {
    record LoginRequest(String username) {}

    /** The user who may change Journey's settings (the demo sign-in below gives that name the {@code journey_admin} claim). */
    private static final String JOURNEY_ADMIN = "admin";
    private static final Pattern USERNAME = Pattern.compile("^[\\w.@-]{1,64}$");
    private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();

    private final MapleProperties props;

    AuthController(MapleProperties props) {
        this.props = props;
    }

    @PostMapping("/api/login")
    ResponseEntity<Map<String, Object>> login(@RequestBody(required = false) LoginRequest body) {
        String username = body == null || body.username() == null ? "" : body.username().trim();
        if (!USERNAME.matcher(username).matches()) {
            return ResponseEntity.badRequest().body(Map.of("error", "Enter a username (letters, digits, . _ - @)."));
        }
        return ResponseEntity.ok(Map.of("username", username, "token", sign(username, false, 3600)));
    }

    /**
     * The same demo sign-in for the Journey UI: eight hours, and the user named {@code admin} may change Journey's settings
     * ({@code journey_admin}). DEMO ONLY, like the login above: a real Journey signs in through the organisation's SSO.
     */
    @PostMapping("/api/journey/login")
    ResponseEntity<Map<String, Object>> journeyLogin(@RequestBody(required = false) LoginRequest body) {
        String username = body == null || body.username() == null ? "" : body.username().trim();
        if (!USERNAME.matcher(username).matches()) {
            return ResponseEntity.badRequest().body(Map.of("error", "Enter a username (letters, digits, . _ - @)."));
        }
        return ResponseEntity.ok(Map.of("username", username, "token", sign(username, username.equals(JOURNEY_ADMIN), 8 * 3600)));
    }

    private String sign(String username, boolean journeyAdmin, long seconds) {
        String head = B64.encodeToString("{\"alg\":\"HS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8));
        String claims = "{\"sub\":\"%s\",\"preferred_username\":\"%s\",\"exp\":%d%s}"
                .formatted(username, username, Instant.now().getEpochSecond() + seconds, journeyAdmin ? ",\"journey_admin\":true" : ""); // username is validated: no quotes
        String payload = B64.encodeToString(claims.getBytes(StandardCharsets.UTF_8));
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(props.jwtSecret().getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return head + "." + payload + "." + B64.encodeToString(mac.doFinal((head + "." + payload).getBytes(StandardCharsets.UTF_8)));
        } catch (java.security.GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }
}

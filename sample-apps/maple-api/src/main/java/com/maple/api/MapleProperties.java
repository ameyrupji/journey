package com.maple.api;

import java.time.Duration;
import org.springframework.boot.context.properties.ConfigurationProperties;

/** Settings under {@code maple.*} (see application.yml). */
@ConfigurationProperties(prefix = "maple")
public record MapleProperties(String role, String jwtSecret, double failureRate, Duration exportDelay) {
    public MapleProperties {
        if (exportDelay == null) exportDelay = Duration.ofMillis(500);
    }
}

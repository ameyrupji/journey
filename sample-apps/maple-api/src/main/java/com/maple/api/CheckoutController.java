package com.maple.api;

import jakarta.servlet.http.HttpServletRequest;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Checkout micro app backend (role {@code checkout}). */
@RestController
@ConditionalOnProperty(name = "maple.role", havingValue = "checkout")
class CheckoutController {
    private final Telemetry telemetry;
    private final MapleProperties props;

    CheckoutController(Telemetry telemetry, MapleProperties props) {
        this.telemetry = telemetry;
        this.props = props;
    }

    private static long between(int lo, int hi) {
        return ThreadLocalRandom.current().nextInt(lo, hi + 1);
    }

    @PostMapping("/api/cart")
    Map<String, Object> cart(HttpServletRequest request) {
        telemetry.run(request, "cart.save", () -> telemetry.simulate(request, "db.write cart", between(10, 40), "db.system", "postgresql"));
        return Map.of("ok", true);
    }

    /** {@code ?fail=1} forces the payment provider to be unavailable; otherwise it fails at random (maple.failure-rate). */
    @PostMapping("/api/checkout")
    ResponseEntity<Map<String, Object>> checkout(HttpServletRequest request, @RequestParam(name = "fail", defaultValue = "0") String fail) {
        // Nested like real work: the reservation reads the stock table; authorizing calls the payment provider.
        telemetry.run(request, "inventory.reserve", () -> telemetry.simulate(request, "db.query stock", between(40, 110), "db.system", "postgresql"));
        telemetry.run(request, "payments.authorize", () -> telemetry.call(request, "demo-pay", between(120, 330)), "payment.provider", "demo-pay");
        boolean down = "1".equals(fail) || ThreadLocalRandom.current().nextDouble() < props.failureRate();
        if (down) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(Map.of("error", "payment provider unavailable"));
        }
        return ResponseEntity.ok(Map.of("orderId", "ord_" + UUID.randomUUID().toString().substring(0, 6)));
    }
}

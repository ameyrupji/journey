package com.maple.api;

import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/** Catalog micro app backend (role {@code catalog}). */
@RestController
@ConditionalOnProperty(name = "maple.role", havingValue = "catalog")
class CatalogController {
    record Product(String id, String name, double price) {}

    private static final List<Product> PRODUCTS = List.of(
            new Product("p1", "Maple syrup", 12.5),
            new Product("p2", "Oat crackers", 4.25),
            new Product("p3", "Cold brew", 6),
            new Product("p4", "Sourdough loaf", 7.75));

    private final Telemetry telemetry;

    CatalogController(Telemetry telemetry) {
        this.telemetry = telemetry;
    }

    private static long between(int lo, int hi) {
        return ThreadLocalRandom.current().nextInt(lo, hi + 1);
    }

    @GetMapping("/api/products")
    List<Product> products(HttpServletRequest request) {
        telemetry.run(request, "products.list", () -> {
            telemetry.simulate(request, "cache.lookup", between(2, 8), "cache.hit", "false");
            telemetry.simulate(request, "db.query products", between(15, 60), "db.system", "postgresql");
        });
        return PRODUCTS;
    }

    @GetMapping("/api/recommendations")
    List<Product> recommendations(HttpServletRequest request) {
        telemetry.run(request, "recommendations.build", () -> {
            telemetry.simulate(request, "cache.lookup", between(5, 20), "cache.hit", "false");
            telemetry.run(request, "ranker.score", () -> telemetry.simulate(request, "db.query purchase history", between(40, 120), "db.system", "postgresql"));
        });
        return PRODUCTS.subList(0, 2);
    }
}

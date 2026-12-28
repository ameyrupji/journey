package com.maple.api;

import static org.assertj.core.api.Assertions.assertThat;

import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import java.io.IOException;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.actuate.observability.AutoConfigureObservability;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;

/** Runs the checkout role and checks what it would send to Journey ingest. */
@AutoConfigureObservability // Spring Boot switches tracing export off in tests unless asked
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "maple.role=checkout",
            "spring.application.name=checkout-api",
            "maple.failure-rate=0",
            "maple.export-delay=50ms"
        })
class TracingTest {
    static final String SESSION = "sess-12345678";
    static final String TRACE = "0af7651916cd43dd8448eb211c80319c";
    static final String CLIENT_SPAN = "b7ad6b7169203331";

    @TestConfiguration(proxyBeanMethods = false)
    static class Exporter {
        @Bean
        InMemorySpanExporter inMemorySpanExporter() {
            return InMemorySpanExporter.create();
        }
    }

    @Autowired TestRestTemplate http;
    @Autowired InMemorySpanExporter exporter;
    @Autowired SdkTracerProvider tracer;

    @BeforeEach
    void clear() {
        tracer.forceFlush().join(5, TimeUnit.SECONDS); // let spans from the previous test land first
        exporter.reset();
    }

    @LocalServerPort int port;

    /**
     * A plain JDK client: Spring's own test client is instrumented and would replace the traceparent header with a
     * trace of its own, which is not what a browser does.
     */
    private ResponseEntity<String> post(String path, HttpHeaders headers) {
        try {
            var builder = java.net.http.HttpRequest.newBuilder(java.net.URI.create("http://127.0.0.1:" + port + path))
                    .POST(java.net.http.HttpRequest.BodyPublishers.ofString("{}"));
            headers.forEach((k, v) -> v.forEach(x -> builder.header(k, x)));
            var res = java.net.http.HttpClient.newHttpClient().send(builder.build(), java.net.http.HttpResponse.BodyHandlers.ofString());
            return ResponseEntity.status(res.statusCode()).body(res.body());
        } catch (IOException | InterruptedException e) {
            throw new IllegalStateException(e);
        }
    }

    private HttpHeaders browserHeaders() {
        HttpHeaders h = new HttpHeaders();
        h.set("Content-Type", "application/json");
        h.set("X-Journey-Session", SESSION);
        h.set("baggage", "journey.session_id=" + SESSION);
        h.set("traceparent", "00-" + TRACE + "-" + CLIENT_SPAN + "-01");
        return h;
    }

    /**
     * A server span ends just after its response is written, so a flush straight after the call can miss it on a busy machine. Flush until the
     * number of finished spans has stopped growing for a moment (and there is at least one server span), then return them.
     */
    private List<SpanData> spans() {
        long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        long changedAt = System.nanoTime();
        int last = -1;
        List<SpanData> done;
        do {
            tracer.forceFlush().join(5, TimeUnit.SECONDS);
            done = exporter.getFinishedSpanItems();
            if (done.size() != last) {
                last = done.size();
                changedAt = System.nanoTime();
            } else if (done.stream().anyMatch(s -> s.getKind() == SpanKind.SERVER) && System.nanoTime() - changedAt > TimeUnit.MILLISECONDS.toNanos(500)) {
                break;
            }
            try {
                Thread.sleep(50);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
        } while (System.nanoTime() < until);
        return done;
    }

    private static String attr(SpanData s, String key) {
        return s.getAttributes().get(AttributeKey.stringKey(key));
    }

    @Test
    void serverSpanJoinsTheBrowsersTraceAndCarriesTheSession() {
        assertThat(post("/api/checkout", browserHeaders()).getStatusCode().value()).isEqualTo(200);
        List<SpanData> spans = spans();

        SpanData server = spans.stream().filter(s -> s.getKind() == SpanKind.SERVER).findFirst().orElseThrow();
        assertThat(server.getName()).isEqualTo("POST /api/checkout");
        assertThat(server.getTraceId()).as(server.toString()).isEqualTo(TRACE);
        assertThat(server.getParentSpanId()).isEqualTo(CLIENT_SPAN);
        assertThat(attr(server, "journey.session_id")).isEqualTo(SESSION);
        assertThat(attr(server, "http.status_code")).isEqualTo("200");
        assertThat(attr(server, "http.route")).isEqualTo("/api/checkout");
        assertThat(server.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);
        assertThat(server.getResource().getAttribute(AttributeKey.stringKey("service.name"))).isEqualTo("checkout-api");
        // Where it ran: release, environment, container and host travel with the spans as resource attributes.
        assertThat(server.getResource().getAttribute(AttributeKey.stringKey("service.version"))).isNotBlank();
        assertThat(server.getResource().getAttribute(AttributeKey.stringKey("container.name"))).startsWith("maple-");
        assertThat(server.getResource().getAttribute(AttributeKey.stringKey("deployment.environment.name"))).isNotBlank();
        assertThat(server.getResource().getAttribute(AttributeKey.stringKey("host.name"))).isNotBlank();
        assertThat(server.getResource().getAttribute(AttributeKey.stringKey("process.runtime.version"))).isNotBlank();

        // The work behind the request is traced too, nested like the real calls: every span is in the browser's trace and carries the session.
        List<SpanData> children = spans.stream().filter(s -> s.getKind() != SpanKind.SERVER).toList();
        assertThat(children).extracting(SpanData::getName).contains("inventory.reserve", "db.query stock", "payments.authorize", "POST demo-pay");
        assertThat(children).allSatisfy(c -> {
            assertThat(c.getTraceId()).isEqualTo(TRACE);
            assertThat(attr(c, "journey.session_id")).isEqualTo(SESSION);
        });
        SpanData inventory = named(children, "inventory.reserve");
        SpanData payments = named(children, "payments.authorize");
        assertThat(inventory.getParentSpanId()).isEqualTo(server.getSpanId());
        assertThat(payments.getParentSpanId()).isEqualTo(server.getSpanId());
        assertThat(named(children, "db.query stock").getParentSpanId()).as("the stock query sits under the reservation").isEqualTo(inventory.getSpanId());
        SpanData provider = named(children, "POST demo-pay");
        assertThat(provider.getParentSpanId()).as("the provider call sits under the authorization").isEqualTo(payments.getSpanId());
        assertThat(provider.getKind()).isEqualTo(SpanKind.CLIENT);
        assertThat(attr(provider, "peer.service")).isEqualTo("demo-pay");
    }

    private static SpanData named(List<SpanData> spans, String name) {
        return spans.stream().filter(s -> s.getName().equals(name)).findFirst().orElseThrow();
    }

    @Test
    void aFailedRequestIsAnErrorSpan() {
        assertThat(post("/api/checkout?fail=1", browserHeaders()).getStatusCode().value()).isEqualTo(503);
        SpanData server = spans().stream().filter(s -> s.getKind() == SpanKind.SERVER).findFirst().orElseThrow();
        assertThat(attr(server, "http.status_code")).isEqualTo("503");
        assertThat(server.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        // The query string must never end up on the span (it can carry identifiers).
        assertThat(server.getAttributes().asMap().values().toString()).doesNotContain("fail=1");
    }

    @Test
    void sessionIdFromBaggageAloneIsEnough() {
        HttpHeaders h = browserHeaders();
        h.remove("X-Journey-Session");
        post("/api/cart", h);
        assertThat(spans()).filteredOn(s -> s.getKind() == SpanKind.SERVER).allSatisfy(s -> assertThat(attr(s, "journey.session_id")).isEqualTo(SESSION));
    }

    @Test
    void callsWithoutASessionAreTracedButNotTaggedAndInvalidIdsAreIgnored() {
        HttpHeaders none = new HttpHeaders();
        none.set("Content-Type", "application/json");
        post("/api/cart", none);
        HttpHeaders bad = browserHeaders();
        bad.set("X-Journey-Session", "x; DROP TABLE");
        bad.remove("baggage");
        post("/api/cart", bad);
        assertThat(spans()).filteredOn(s -> s.getKind() == SpanKind.SERVER && "/api/cart".equals(attr(s, "http.route"))).hasSize(2).allSatisfy(s -> assertThat(attr(s, "journey.session_id")).isNull());
    }

    @Test
    void thisRoleDoesNotServeOtherRolesEndpoints() {
        assertThat(http.getForEntity("/api/products", String.class).getStatusCode().value()).isEqualTo(404);
        assertThat(post("/api/login", new HttpHeaders()).getStatusCode().value()).isEqualTo(404);
    }
}

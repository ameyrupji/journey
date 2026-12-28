package com.maple.api;

import static org.assertj.core.api.Assertions.assertThat;

import com.sun.net.httpserver.HttpServer;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPInputStream;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.actuate.observability.AutoConfigureObservability;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/**
 * The production wiring end to end, with a fake Journey ingest: finished spans are sent as gzipped OTLP/HTTP protobuf,
 * authenticated with the micro app's key, which is the format and headers the Go ingest service expects.
 */
@AutoConfigureObservability // Spring Boot switches tracing export off in tests unless asked
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {"maple.role=catalog", "spring.application.name=catalog-api", "maple.export-delay=50ms", "management.otlp.tracing.headers.X-Journey-Key=key-test"})
class ExportTest {
    record Received(String path, String key, String contentType, String encoding, byte[] body) {}

    static final List<Received> RECEIVED = new CopyOnWriteArrayList<>();
    static HttpServer ingest;

    @DynamicPropertySource
    static void fakeIngest(DynamicPropertyRegistry registry) throws IOException {
        ingest = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        ingest.createContext("/", exchange -> {
            byte[] body = exchange.getRequestBody().readAllBytes();
            var h = exchange.getRequestHeaders();
            RECEIVED.add(new Received(exchange.getRequestURI().getPath(), h.getFirst("X-Journey-Key"), h.getFirst("Content-Type"), h.getFirst("Content-Encoding"), body));
            exchange.sendResponseHeaders(200, -1);
            exchange.close();
        });
        ingest.start();
        registry.add("management.otlp.tracing.endpoint", () -> "http://127.0.0.1:" + ingest.getAddress().getPort() + "/v1/otlp/v1/traces");
    }

    @AfterAll
    static void stop() {
        ingest.stop(0);
    }

    /** The decompressed request body as ISO-8859-1 text (lossless for bytes). */
    static String wire(Received r) {
        try {
            return new String(new GZIPInputStream(new ByteArrayInputStream(r.body())).readAllBytes(), java.nio.charset.StandardCharsets.ISO_8859_1);
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    @LocalServerPort int port;
    @Autowired SdkTracerProvider tracer;

    @Test
    void spansReachIngestAsGzippedProtobufWithTheAppKey() throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/products"))
                .header("X-Journey-Session", "sess-12345678")
                .header("traceparent", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")
                .build();
        assertThat(HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofString()).statusCode()).isEqualTo(200);
        // The server span ends just after the response is written, so it can arrive in a later batch than its child
        // spans: keep flushing until the batch that holds it has been exported.
        org.awaitility.Awaitility.await().atMost(java.time.Duration.ofSeconds(10)).untilAsserted(() -> {
            tracer.forceFlush().join(5, TimeUnit.SECONDS);
            assertThat(RECEIVED).anySatisfy(r -> assertThat(wire(r)).contains("GET /api/products"));
        });

        // Every request is gzipped OTLP/HTTP protobuf with the micro app's key, which is what Journey ingest expects.
        assertThat(RECEIVED).allSatisfy(r -> {
            assertThat(r.path()).isEqualTo("/v1/otlp/v1/traces");
            assertThat(r.key()).isEqualTo("key-test");
            assertThat(r.contentType()).isEqualTo("application/x-protobuf");
            assertThat(r.encoding()).isEqualTo("gzip");
        });

        // The payload is a real OTLP export carrying the service, the span, the session and the browser's trace id.
        // (The generated protobuf classes are internal to the exporter, so check the wire bytes: strings are plain UTF-8
        // in protobuf and ids are raw bytes.)
        Received server = RECEIVED.stream().filter(r -> wire(r).contains("GET /api/products")).findFirst().orElseThrow();
        String wire = wire(server);
        assertThat(wire).contains("catalog-api").contains("journey.session_id").contains("sess-12345678");
        byte[] traceId = java.util.HexFormat.of().parseHex("0af7651916cd43dd8448eb211c80319c");
        assertThat(wire).contains(new String(traceId, java.nio.charset.StandardCharsets.ISO_8859_1));
    }
}

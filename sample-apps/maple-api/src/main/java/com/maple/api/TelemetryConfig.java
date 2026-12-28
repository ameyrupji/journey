package com.maple.api;

import io.opentelemetry.api.trace.propagation.W3CTraceContextPropagator;
import io.opentelemetry.api.baggage.propagation.W3CBaggagePropagator;
import io.opentelemetry.context.propagation.TextMapPropagator;
import io.opentelemetry.sdk.trace.export.BatchSpanProcessor;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import java.util.List;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * Sends finished spans to Journey ingest a little more often than the OpenTelemetry default (5 s), so a session shows
 * its backend calls within a second or so. Spring Boot's own exporter (OTLP/HTTP, see application.yml) does the sending.
 */
@Configuration(proxyBeanMethods = false)
class TelemetryConfig {

    /**
     * Continue the trace the browser started: the SDK sends a W3C {@code traceparent} (and {@code baggage}) with each
     * call to your own backends, and the server span must become a child of the browser's request span so the two can
     * be paired in the Journey API waterfall. Spring Boot's default here ended up as a no-op propagator, so the W3C
     * propagators are registered explicitly.
     */
    @Bean
    TextMapPropagator journeyPropagator() {
        return TextMapPropagator.composite(W3CTraceContextPropagator.getInstance(), W3CBaggagePropagator.getInstance());
    }

    @Bean
    BatchSpanProcessor journeySpanProcessor(ObjectProvider<SpanExporter> exporters, MapleProperties props) {
        List<SpanExporter> all = exporters.orderedStream().toList();
        return BatchSpanProcessor.builder(SpanExporter.composite(all)).setScheduleDelay(props.exportDelay()).build();
    }
}

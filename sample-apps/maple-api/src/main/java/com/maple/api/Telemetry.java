package com.maple.api;

import io.micrometer.tracing.Span;
import io.micrometer.tracing.Tracer;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.stereotype.Component;

/** Helpers for the request handlers: child spans for the work behind a request (database, payments, ...). */
@Component
public class Telemetry {
    private final Tracer tracer;

    Telemetry(Tracer tracer) {
        this.tracer = tracer;
    }

    /** Runs {@code work} inside a child span of the current request's span, tagged with the Journey session. */
    public <T> T span(HttpServletRequest request, String name, String... tags) {
        return span(request, name, () -> null, tags);
    }

    public <T> T span(HttpServletRequest request, String name, java.util.function.Supplier<T> work, String... tags) {
        return span(request, name, false, work, tags);
    }

    private <T> T span(HttpServletRequest request, String name, boolean client, java.util.function.Supplier<T> work, String... tags) {
        // The builder is used (not nextSpan) because only it can set the span kind; the parent is the span current on this thread.
        Span.Builder builder = tracer.spanBuilder().name(name);
        Span current = tracer.currentSpan();
        if (current != null) builder.setParent(current.context());
        if (client) builder.kind(Span.Kind.CLIENT);
        Span span = builder.start();
        String session = SessionFilter.sessionOf(request);
        if (session != null) span.tag(SessionFilter.SESSION_ATTRIBUTE, session);
        for (int i = 0; i + 1 < tags.length; i += 2) span.tag(tags[i], tags[i + 1]);
        try (Tracer.SpanInScope ignored = tracer.withSpan(span)) {
            return work.get();
        } catch (RuntimeException e) {
            span.error(e);
            throw e;
        } finally {
            span.end();
        }
    }

    /** Like {@link #span(HttpServletRequest, String, java.util.function.Supplier, String...)} for work that returns nothing. */
    public void run(HttpServletRequest request, String name, Runnable work, String... tags) {
        span(request, name, () -> {
            work.run();
            return null;
        }, tags);
    }

    /** A call to another system (a payment provider, a downstream API): a CLIENT span, so it shows as an outgoing call under its parent. */
    public void call(HttpServletRequest request, String peer, long millis, String... tags) {
        String[] all = java.util.Arrays.copyOf(tags, tags.length + 2);
        all[tags.length] = "peer.service";
        all[tags.length + 1] = peer;
        span(request, "POST " + peer, true, () -> {
            sleep(millis);
            return null;
        }, all);
    }

    /** A child span that just takes {@code millis} (stands in for a real database call or downstream request). */
    public void simulate(HttpServletRequest request, String name, long millis, String... tags) {
        span(request, name, () -> {
            sleep(millis);
            return null;
        }, tags);
    }

    private static void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
